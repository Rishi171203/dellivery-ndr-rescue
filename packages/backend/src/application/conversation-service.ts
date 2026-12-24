
import { createHash, randomUUID } from "node:crypto";
import type {
  BrandConfiguration,
  Conversation,
  ConversationMessage,
  CreateEvaluationConversationResponse,
  EvaluationMessagesResponse,
  HumanTakeover,
  ShipmentTimelineEvent,
  StructuredOutcome
} from "@dellivery/shared";
import {
  addressValidationReply,
  createInitialConversation,
  createNoReplyReminder,
  finalizeAction,
  processCustomerMessage
} from "../conversation/engine.js";
import type { EngineResult } from "../conversation/engine.js";
import type {
  NdrContext,
  OpsNdrContextClient,
  TmsClient
} from "../integrations/tms/client.js";
import {
  TmsCredentialMismatchError,
  TmsIntegrationNotConfiguredError
} from "../integrations/tms/client.js";
import type { ConversationRepository } from "../persistence/repository.js";
import {
  ConcurrentConversationUpdateError,
  ConversationNotFoundError
} from "../persistence/repository.js";
import { transitionConversation } from "../domain/transitions.js";
import type { AddressValidator } from "../domain/validation.js";
import { IdempotentActionService } from "./action-service.js";
import {
  BrandConfigurationService,
  isBrandRecoveryActionAllowed
} from "./brand-config-service.js";
import { TmsRequestError } from "../integrations/tms/request-policy.js";
import { detectIntent } from "../domain/intents.js";

export class ConversationOwnershipConflictError extends Error {
  constructor() {
    super("Conversation is owned by another operator");
    this.name = "ConversationOwnershipConflictError";
  }
}

export class TmsLookupFailedError extends Error {
  constructor() {
    super("TMS shipment lookup failed");
    this.name = "TmsLookupFailedError";
  }
}

export class ShipmentNotFoundError extends Error {
  constructor() {
    super("Shipment not found");
    this.name = "ShipmentNotFoundError";
  }
}

export class ConversationService {
  private readonly brandConfigurations: BrandConfigurationService;

  constructor(
    private readonly repository: ConversationRepository,
    private readonly tmsClient: TmsClient,
    private readonly now: () => Date = () => new Date(),
    private readonly options: {
      actions?: IdempotentActionService;
      addressValidator?: AddressValidator;
      brandConfigurations?: BrandConfigurationService;
      opsNdrContextClient?: OpsNdrContextClient;
      optOutRecorder?: {
        recordOptOut(customerKey: string): Promise<void>;
        isOptedOut?(customerKey: string): boolean;
      };
    } = {}
  ) {
    this.brandConfigurations =
      options.brandConfigurations ?? new BrandConfigurationService(repository);
  }

  // Existing evaluator entry point. Its credential contract is unchanged.
  async create(
    awb: string,
    tmsApiKey: string
  ): Promise<CreateEvaluationConversationResponse> {
    let context: NdrContext;

    try {
      context = await this.tmsClient.getNdrContext(awb, tmsApiKey);
    } catch (error) {
      if (error instanceof TmsIntegrationNotConfiguredError) throw error;
      if (error instanceof TmsCredentialMismatchError) throw error;
      if (error instanceof TmsRequestError && error.statusCode === 404) {
        throw new ShipmentNotFoundError();
      }
      throw new TmsLookupFailedError();
    }

    return this.createFromContext(awb, context);
  }

  // Operator entry point. The configured server-side client supplies TMS context.
  async createFromOps(
    awb: string
  ): Promise<CreateEvaluationConversationResponse> {
    const client = this.options.opsNdrContextClient;

    if (!client) {
      throw new TmsIntegrationNotConfiguredError();
    }

    let context: NdrContext;

    try {
      context = await client.getOpsNdrContext(awb);
    } catch (error) {
      if (error instanceof TmsIntegrationNotConfiguredError) throw error;

      if (error instanceof TmsRequestError && error.statusCode === 404) {
        throw new ShipmentNotFoundError();
      }

      throw new TmsLookupFailedError();
    }

    return this.createFromContext(awb, context);
  }

  // Shared creation logic ensures both entry points follow identical safety rules.
  private async createFromContext(
    awb: string,
    context: NdrContext
  ): Promise<CreateEvaluationConversationResponse> {
    if (
      context.shipment.awb !== awb ||
      context.ndrEvent.awb !== awb ||
      !context.customerKey
    ) {
      throw new TmsLookupFailedError();
    }

    const brandConfiguration = await this.brandConfigurations.getOrCreate(
      context.shipment.brand
    );
    const id = stableNdrConversationId(
      awb,
      context.ndrEvent.id,
      context.tenantScopeId
    );
    const existing = await this.repository.get(id);
    if (existing) return { conversation_id: id, messages: [] };

    const optedOut =
      (await this.repository.isOptedOut(context.customerKey)) ||
      (this.options.optOutRecorder?.isOptedOut?.(context.customerKey) ?? false);

    const requestedLanguage =
      context.shipment.customer.preferredLanguage ?? "unknown";

    const languageSupported =
      requestedLanguage === "unknown"
        ? brandConfiguration.supportedLanguages.includes("en")
        : brandConfiguration.supportedLanguages.includes(requestedLanguage);

    const startContext =
      requestedLanguage === "unknown" && languageSupported
        ? {
            ...context,
            shipment: {
              ...context.shipment,
              customer: {
                ...context.shipment.customer,
                preferredLanguage: "en" as const
              }
            }
          }
        : context;

    let conversation = createInitialConversation(
      startContext,
      id,
      this.now(),
      optedOut
    );

    let handoffReason: string | undefined;

    if (
      !optedOut &&
      (!languageSupported ||
        brandConfiguration.escalationRules.ndrReasons.includes(
          context.ndrEvent.reason
        ))
    ) {
      handoffReason = languageSupported
        ? "brand_policy_escalation"
        : "unsupported_brand_language";

      const handoffContext = languageSupported
        ? conversation
        : {
            ...conversation,
            messages: conversation.messages.filter(
              (message) => message.role !== "assistant"
            )
          };

      conversation = this.handoff(
        handoffContext,
        handoffReason,
        languageSupported
          ? handoffText(conversation.language)
          : undefined,
        this.now()
      );
    } else {
      conversation = decorateConversation(
        conversation,
        brandConfiguration,
        conversation.messages.map((item) => item.id)
      );
    }

    const persisted = await this.repository.create(conversation, [
      timelineEvent(
        conversation.awb,
        optedOut
          ? "conversation_created_opted_out"
          : handoffReason
            ? "brand_policy_human_review"
            : "conversation_started",
        this.now()
      )
    ]);

    return {
      conversation_id: persisted.conversation.id,
      messages: persisted.created ? persisted.conversation.messages.map(toResponseMessage) : []
    };
  }

  async sendMessage(
    conversationId: string,
    text: string,
    sourceMessageId?: string
  ): Promise<EvaluationMessagesResponse> {
    const current = await this.repository.get(conversationId);
    if (!current) throw new ConversationNotFoundError();

    if (
      current.state === "opted_out" ||
      (await this.repository.isOptedOut(current.customerKey))
    ) {
      return { messages: [] };
    }

    if (sourceMessageId) {
      const priorIndex = current.messages.findIndex(
        (message) =>
          message.role === "customer" &&
          message.sourceMessageId === sourceMessageId
      );
      if (priorIndex >= 0) {
        return {
          messages: messagesForDuplicate(current.messages, priorIndex)
        };
      }
    }

    const brandConfiguration = await this.brandConfigurations.getOrCreate(
      current.brand
    );
    const inboundIntent = detectIntent(text, current.language, this.now(), {
      additionalOptOutPhrases: brandConfiguration.optOutPolicy.additionalPhrases
    });
    const automatedMessageCount = current.messages.filter(
      (item) => item.role === "assistant"
    ).length;

    if (
      inboundIntent.type !== "stop" &&
      (current.state === "active" || current.state === "awaiting_customer") &&
      automatedMessageCount >=
        brandConfiguration.outreachLimits.maxAutomatedMessagesPerConversation
    ) {
      const customerMessage: ConversationMessage = {
        id: randomUUID(),
        ...(sourceMessageId ? { sourceMessageId } : {}),
        role: "customer",
        text,
        createdAt: this.now().toISOString()
      };

      const withCustomerMessage = {
        ...current,
        messages: [...current.messages, customerMessage],
        updatedAt: this.now().toISOString()
      };

      const handedOff = this.handoff(
        withCustomerMessage,
        "brand_outreach_limit",
        undefined,
        this.now()
      );

      await this.repository.save(handedOff, current.version, [
        timelineEvent(current.awb, "brand_outreach_limit_human_review", this.now())
      ]);

      return { messages: [] };
    }

    let result = processCustomerMessage(
      current,
      text,
      this.now(),
      sourceMessageId,
      {
        additionalOptOutPhrases: brandConfiguration.optOutPolicy.additionalPhrases
      }
    );

    result = decorateEngineResult(result, brandConfiguration);

    if (result.pendingAction) {
      result = await this.executePendingAction(
        result.conversation,
        result.pendingAction
      );
    }

    if (result.conversation.state === "opted_out") {
      await this.repository.recordOptOut(
        current.customerKey,
        current.id,
        this.now().toISOString()
      );
      await this.options.optOutRecorder?.recordOptOut(current.customerKey);
    }

    const events = [
      timelineEvent(
        current.awb,
        result.conversation.state === "opted_out"
          ? "customer_opted_out"
          : "customer_message_received",
        this.now()
      ),
      ...(result.conversation.state === "human_takeover" &&
      current.state !== "human_takeover"
        ? [timelineEvent(current.awb, "human_takeover_required", this.now())]
        : [])
    ];

    await this.repository.save(result.conversation, current.version, events);

    return {
      messages: result.assistantMessages.map(toResponseMessage)
    };
  }

  async sendReminder(
    conversationId: string,
    operatorId?: string,
    sourceMessageId?: string
  ): Promise<EvaluationMessagesResponse> {
    const current = operatorId
      ? await this.requireOperatorOwner(conversationId, operatorId)
      : await this.repository.get(conversationId);

    if (!current) throw new ConversationNotFoundError();

    if (
      current.state === "opted_out" ||
      current.state === "human_takeover" ||
      current.state === "closed" ||
      current.state === "resolved" ||
      (await this.repository.isOptedOut(current.customerKey))
    ) {
      return { messages: [] };
    }

    if (
      sourceMessageId &&
      current.messages.some((message) => message.sourceMessageId === sourceMessageId)
    ) {
      return { messages: [] };
    }

    const brandConfiguration = await this.brandConfigurations.getOrCreate(
      current.brand
    );

    if (
      !brandConfiguration.reminderPolicy.enabled ||
      current.language === "unknown" ||
      !brandConfiguration.supportedLanguages.includes(current.language) ||
      current.reminderCount >= brandConfiguration.reminderPolicy.maxReminders ||
      current.messages.filter((item) => item.role === "assistant").length >=
        brandConfiguration.outreachLimits.maxAutomatedMessagesPerConversation
    ) {
      return { messages: [] };
    }

    let result = createNoReplyReminder(
      current,
      this.now(),
      brandConfiguration.reminderPolicy.maxReminders
    );

    if (result.conversation === current) return { messages: [] };

    if (sourceMessageId) {
      const generated = result.assistantMessages.at(-1);
      if (!generated) return { messages: [] };

      const marked = { ...generated, sourceMessageId };

      result = {
        ...result,
        assistantMessages: [marked],
        conversation: {
          ...result.conversation,
          messages: result.conversation.messages.map((message) =>
            message.id === generated.id ? marked : message
          )
        }
      };
    }

    result = decorateEngineResult(result, brandConfiguration);

    const handoff = result.conversation.state === "human_takeover";

    await this.repository.save(result.conversation, current.version, [
      timelineEvent(
        current.awb,
        handoff ? "no_reply_human_takeover" : "no_reply_reminder_sent",
        this.now()
      )
    ]);

    return { messages: result.assistantMessages.map(toResponseMessage) };
  }

  async getConversation(id: string): Promise<Conversation | undefined> {
    return this.repository.get(id);
  }

  async listConversations(): Promise<Conversation[]> {
    return this.repository.list();
  }

  async takeOverConversation(
    conversationId: string,
    operatorId: string
  ): Promise<HumanTakeover> {
    const normalizedOperatorId = operatorId.trim();
    if (!normalizedOperatorId) throw new Error("Operator id is required");

    const current = await this.repository.get(conversationId);
    if (!current) throw new ConversationNotFoundError();

    if (current.state === "human_takeover") {
      const currentTakeover = await this.repository.getTakeover(conversationId);
      if (currentTakeover) {
        if (currentTakeover.operatorId === normalizedOperatorId) return currentTakeover;
        throw new ConversationOwnershipConflictError();
      }
    }

    const now = this.now().toISOString();

    const takeover: HumanTakeover = {
      conversationId,
      operatorId: normalizedOperatorId,
      takenAt: now,
      active: true
    };

    const updated = {
      ...(current.state === "human_takeover"
        ? { ...current, updatedAt: now }
        : transitionConversation(current, "human_takeover", new Date(now))),
      ownerOperatorId: normalizedOperatorId
    };

    await this.repository.takeOver(updated, takeover, current.version, [
      timelineEvent(current.awb, "operator_takeover", this.now())
    ]);

    return takeover;
  }

  async resumeConversation(
    conversationId: string,
    operatorId: string
  ): Promise<Conversation> {
    const current = await this.requireOperatorOwner(conversationId, operatorId);

    if (current.state !== "human_takeover") {
      throw new Error("Conversation is not under human takeover");
    }

    const now = this.now().toISOString();
    const withoutOwner = { ...current };
    delete withoutOwner.ownerOperatorId;

    const resumed = transitionConversation(
      { ...withoutOwner, updatedAt: now },
      "active",
      new Date(now)
    );

    const takeover = await this.repository.getTakeover(conversationId);

    if (takeover) {
      await this.repository.takeOver(
        resumed,
        { ...takeover, active: false },
        current.version,
        [timelineEvent(current.awb, "operator_resumed_automation", new Date(now))]
      );
    } else {
      await this.repository.save(resumed, current.version, [
        timelineEvent(current.awb, "operator_resumed_automation", new Date(now))
      ]);
    }

    return (await this.repository.get(conversationId)) ?? resumed;
  }

  async closeConversation(
    conversationId: string,
    operatorId: string
  ): Promise<Conversation> {
    const current = await this.requireOperatorOwner(conversationId, operatorId);

    if (current.state === "closed") return current;

    const now = this.now();
    const closed = transitionConversation(current, "closed", now);
    const takeover = await this.repository.getTakeover(conversationId);

    if (takeover) {
      await this.repository.takeOver(
        closed,
        { ...takeover, active: false },
        current.version,
        [timelineEvent(current.awb, "operator_closed_conversation", now)]
      );
    } else {
      await this.repository.save(closed, current.version, [
        timelineEvent(current.awb, "operator_closed_conversation", now)
      ]);
    }

    return (await this.repository.get(conversationId)) ?? closed;
  }

  async sendOperatorMessage(
    conversationId: string,
    operatorId: string,
    text: string
  ): Promise<Conversation> {
    const current = await this.requireOperatorOwner(conversationId, operatorId);

    if (current.state !== "human_takeover") {
      throw new Error("Operator messages require an active takeover");
    }

    const now = this.now();

    const operatorMessage: ConversationMessage = {
      id: randomUUID(),
      role: "operator",
      text,
      createdAt: now.toISOString()
    };

    const updated = {
      ...current,
      messages: [...current.messages, operatorMessage],
      updatedAt: now.toISOString()
    };

    await this.repository.save(updated, current.version, [
      timelineEvent(current.awb, "operator_message_sent", now)
    ]);

    return (await this.repository.get(conversationId)) ?? updated;
  }

  async reviewOutcome(
    conversationId: string,
    operatorId: string,
    decision: "approve" | "reject"
  ): Promise<Conversation> {
    const current = await this.requireOperatorOwner(conversationId, operatorId);

    if (!current.outcome || current.outcome.confirmed) {
      throw new Error("There is no pending outcome to review");
    }

    if (decision === "approve") {
      const result = await this.executePendingAction(current, current.outcome);

      await this.repository.save(result.conversation, current.version, [
        timelineEvent(current.awb, "operator_approved_outcome", this.now())
      ]);

      return (await this.repository.get(conversationId)) ?? result.conversation;
    }

    const now = this.now();

    const updated: Conversation = {
      ...current,
      state: "resolved",
      outcome: {
        ...current.outcome,
        confirmed: false,
        reason: "operator_rejected"
      },
      updatedAt: now.toISOString()
    };

    await this.repository.save(updated, current.version, [
      timelineEvent(current.awb, "operator_rejected_outcome", now)
    ]);

    return (await this.repository.get(conversationId)) ?? updated;
  }

  private async executePendingAction(
    conversation: Conversation,
    outcome: StructuredOutcome
  ) {
    const brandConfiguration = await this.brandConfigurations.getOrCreate(
      conversation.brand
    );

    const action = recoveryActionForOutcome(outcome);

    if (
      action &&
      !isBrandRecoveryActionAllowed(brandConfiguration, action)
    ) {
      const result = this.handoff(
        conversation,
        "brand_action_not_allowed",
        handoffText(conversation.language),
        this.now()
      );

      return decorateEngineResult(
        {
          conversation: result,
          assistantMessages: result.messages
            .filter((message) => message.role === "assistant")
            .slice(-1)
        },
        brandConfiguration
      );
    }

    if (outcome.type === "address_corrected") {
      if (!this.options.addressValidator) {
        return decorateEngineResult(
          addressValidationReply(
            conversation,
            "verification_unavailable",
            this.now()
          ),
          brandConfiguration
        );
      }

      try {
        const validation = await this.options.addressValidator.validate(
          outcome.address ?? {}
        );

        if (!validation.valid) {
          return decorateEngineResult(
            addressValidationReply(
              conversation,
              validation.reason ?? "invalid_pincode_format",
              this.now()
            ),
            brandConfiguration
          );
        }
      } catch {
        return decorateEngineResult(
          addressValidationReply(
            conversation,
            "verification_unavailable",
            this.now()
          ),
          brandConfiguration
        );
      }
    }

    if (!this.options.actions) {
      return decorateEngineResult(
        finalizeAction(conversation, "unknown", undefined, this.now()),
        brandConfiguration
      );
    }

    let actionResult;

    try {
      actionResult = await this.options.actions.execute({
        awb: conversation.awb,
        conversationId: conversation.id,
        outcome
      });
    } catch {
      actionResult = { status: "unknown" as const };
    }

    if (actionResult.status === "unknown") {
      try {
        actionResult = await this.options.actions.reconcile(
          this.options.actions.keyFor({
            awb: conversation.awb,
            conversationId: conversation.id,
            outcome
          })
        );
      } catch {
        actionResult = { status: "unknown" as const };
      }
    }

    return decorateEngineResult(
      finalizeAction(
        conversation,
        actionResult.status,
        actionResult.mode,
        this.now()
      ),
      brandConfiguration
    );
  }

  private handoff(
    conversation: Conversation,
    reason: string,
    response: string | undefined,
    now: Date
  ): Conversation {
    const transitioned =
      conversation.state === "human_takeover"
        ? { ...conversation, updatedAt: now.toISOString() }
        : transitionConversation(conversation, "human_takeover", now);

    const messages = response
      ? [
          ...conversation.messages.filter((message) => message.role !== "assistant"),
          {
            id: randomUUID(),
            role: "assistant" as const,
            text: response,
            createdAt: now.toISOString()
          }
        ]
      : conversation.messages;

    return {
      ...transitioned,
      outcome: {
        type: "human_intervention_required",
        confirmed: false,
        reason
      },
      messages
    };
  }

  private async requireOperatorOwner(
    conversationId: string,
    operatorId: string
  ): Promise<Conversation> {
    const normalizedOperatorId = operatorId.trim();
    if (!normalizedOperatorId) throw new Error("Operator id is required");

    const current = await this.repository.get(conversationId);
    if (!current) throw new ConversationNotFoundError();

    if (current.ownerOperatorId !== normalizedOperatorId) {
      throw new ConversationOwnershipConflictError();
    }

    return current;
  }
}

function toResponseMessage(message: ConversationMessage): { text: string } {
  return { text: message.text };
}

function decorateConversation(
  conversation: Conversation,
  configuration: BrandConfiguration,
  messageIds: readonly string[]
): Conversation {
  const ids = new Set(messageIds);

  return {
    ...conversation,
    messages: conversation.messages.map((message) =>
      message.role === "assistant" && ids.has(message.id)
        ? { ...message, text: addBrandIdentity(message.text, configuration) }
        : message
    )
  };
}

function decorateEngineResult(
  result: EngineResult,
  configuration: BrandConfiguration
): EngineResult {
  const messages = result.assistantMessages.map((message) => ({
    ...message,
    text: addBrandIdentity(message.text, configuration)
  }));

  const byId = new Map(messages.map((message) => [message.id, message]));

  return {
    ...result,
    assistantMessages: messages,
    conversation: {
      ...result.conversation,
      messages: result.conversation.messages.map(
        (message) => byId.get(message.id) ?? message
      )
    }
  };
}

function addBrandIdentity(
  text: string,
  configuration: BrandConfiguration
): string {
  const signature =
    configuration.communicationTone === "warm"
      ? `— ${configuration.displayName}`
      : configuration.displayName;

  return text.endsWith(signature) ? text : `${text}\n${signature}`;
}

function recoveryActionForOutcome(
  outcome: StructuredOutcome
): "reattempt" | "address_update" | "prepaid" | "rto" | undefined {
  switch (outcome.type) {
    case "reattempt_scheduled":
      return "reattempt";
    case "address_corrected":
      return "address_update";
    case "switch_to_prepaid":
      return "prepaid";
    case "rto_confirmed":
      return "rto";
    default:
      return undefined;
  }
}

function handoffText(language: Conversation["language"]): string {
  switch (language) {
    case "hi":
      return "हमारी ऑपरेशन्स टीम इस अनुरोध की समीक्षा करेगी। अभी कोई बदलाव नहीं किया गया है.";
    case "hinglish":
      return "Operations team is request ko review karegi. Abhi koi change nahi kiya gaya hai.";
    case "ta":
      return "செயல்பாட்டுக் குழு இந்தக் கோரிக்கையை மதிப்பாய்வு செய்யும். இப்போது எந்த மாற்றமும் செய்யப்படவில்லை.";
    default:
      return "Our operations team will review this request. No change has been made.";
  }
}

function messagesForDuplicate(
  messages: readonly ConversationMessage[],
  sourceIndex: number
): Array<{ text: string }> {
  const replies: ConversationMessage[] = [];

  for (let index = sourceIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.role === "customer") break;
    if (message.role === "assistant") replies.push(message);
  }

  return replies.map(toResponseMessage);
}

function timelineEvent(
  awb: string,
  type: string,
  now: Date
): ShipmentTimelineEvent {
  return {
    id: randomUUID(),
    awb,
    type,
    occurredAt: now.toISOString(),
    summary: type.replaceAll("_", " ")
  };
}

export function stableNdrConversationId(
  awb: string,
  ndrEventId: string,
  tenantScopeId?: string
): string {
  const digest = createHash("sha256")
    .update(
      tenantScopeId
        ? `dellivery-ndr:${tenantScopeId}:${awb}:${ndrEventId}`
        : `dellivery-ndr:${awb}:${ndrEventId}`
    )
    .digest();

  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;

  const hex = digest.subarray(0, 16).toString("hex");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isTmsUnavailable(error: unknown): boolean {
  return error instanceof TmsIntegrationNotConfiguredError;
}

export function isTmsLookupFailure(error: unknown): boolean {
  return error instanceof TmsLookupFailedError;
}

export function isShipmentNotFound(error: unknown): boolean {
  return error instanceof ShipmentNotFoundError;
}

export function isConflict(error: unknown): boolean {
  return error instanceof ConcurrentConversationUpdateError;
}
