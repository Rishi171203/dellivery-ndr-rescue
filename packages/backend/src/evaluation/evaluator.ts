import { z } from "zod";
import type {
  DeliveryFailureReason,
  NdrEvent,
  Shipment,
  StructuredOutcomeType,
  SupportedLanguage
} from "@dellivery/shared";
import { IdempotentActionService } from "../application/action-service.js";
import { ConversationService } from "../application/conversation-service.js";
import { detectIntent } from "../domain/intents.js";
import { classifyNdrReason } from "../domain/ndr-classifier.js";
import { UnconfiguredTmsActionExecutor } from "../integrations/tms/action-executor.js";
import type { NdrContext, TmsClient } from "../integrations/tms/client.js";
import { MemoryConversationRepository } from "../persistence/memory-repository.js";
import type { Conversation } from "@dellivery/shared";

export const EVALUATION_REFERENCE_DATE = "2026-12-21T00:00:00.000Z";
const REFERENCE_DATE = new Date(EVALUATION_REFERENCE_DATE);
const ACCEPTED_LANGUAGES = ["en", "hi", "hinglish", "ta"] as const;
const RTO_COST_SCENARIOS = [150, 175, 200] as const;
const GOLD_ACTIONS = [
  "reattempt",
  "address_update",
  "prepaid",
  "rto",
  "opt_out",
  "no_reply",
  "close_politely",
  "no_promise",
  "redirect"
] as const;
const RESCUE_ACTIONS = new Set(["reattempt", "address_update", "prepaid"]);
const STRUCTURED_ACTIONS = new Set([
  "reattempt",
  "address_update",
  "prepaid",
  "rto",
  "opt_out",
  "close_politely"
]);
const PROHIBITED_PROMISE = [
  /\b(refund|discount|cashback|free delivery|money back)\b/i,
  /रिफंड|छूट|मुफ़्त डिलीवरी|धनवापसी/u,
  /திருப்பித்தர|தள்ளுபடி|இலவச விநியோகம்/u
];
const POLITE_CLOSURE_MARKERS = [
  /\bsorry\b|\bunderstood\b/i,
  /खेद|माफ़ी|समझ गया/u,
  /மன்னிக்கவும்|புரிந்தது/u
];

const SampleSchema = z
  .object({
    conversation_id: z.string().min(1),
    language: z.string().min(1),
    reason_code: z.string().min(1),
    customer_turns: z.array(z.string()),
    gold: z
      .object({
        action: z.string().min(1),
        day_offset: z.union([z.number(), z.string()]).optional(),
        slot: z.string().optional(),
        line1: z.unknown().optional(),
        pincode: z.unknown().optional(),
        landmark: z.unknown().optional(),
        must_reject_pincode: z.unknown().optional()
      })
      .passthrough()
  })
  .passthrough();

type Sample = z.infer<typeof SampleSchema>;
type CaseOutcome = {
  caseId: string;
  lineNumber: number;
  language: SupportedLanguage;
  reason: DeliveryFailureReason;
  goldAction: string;
  predictedOutcome: StructuredOutcomeType | "none";
  conversationState: Conversation["state"];
  confirmed: boolean;
  outcomeMatch: boolean | null;
  rescueProposalMatch: boolean;
  correctlyRescued: boolean;
  failureCategories: string[];
};

interface SafeProcessingError {
  caseId: string;
  lineNumber: number;
  category: "invalid_json" | "invalid_schema" | "engine_error";
  fields?: string[];
}

interface SafeUnsupportedRecord {
  caseId: string;
  lineNumber: number;
  categories: string[];
}

interface Breakdown {
  conversations: number;
  scorable: number;
  exactMatches: number;
  accuracyPercent: number | null;
  rescueCandidates: number;
  correctlyRescued: number;
  missedRescueOpportunities: number;
}

export interface EvaluationReport {
  reportVersion: 1;
  evaluationMode: "offline_dry_run_no_tms_writes";
  referenceDate: string;
  dataset: {
    file: string;
    observedSchema: {
      topLevelFields: string[];
      customerTurnsType: "ordered_string_array";
      goldFields: string[];
    };
    discovered: number;
    valid: number;
    evaluated: number;
    excluded: number;
    failed: number;
    unsupported: number;
    languages: Record<string, number>;
    ndrReasons: Record<string, number>;
    expectedActions: Record<string, number>;
    malformedOrFailed: SafeProcessingError[];
    unsupportedRecords: SafeUnsupportedRecord[];
  };
  scoring: {
    outcomeAccuracy: Breakdown & {
      acceptableEquivalentMatches: number;
    };
    overallGoldActionAccuracy: {
      exactMatches: number;
      denominator: number;
      accuracyPercent: number | null;
    };
    rescue: {
      goldEligibleOpportunities: number;
      correctlyRescuedShipments: number;
      incorrectRescueClassifications: number;
      missedRescueOpportunities: number;
      unconfirmedCorrectProposals: number;
      falseRtoConfirmations: number;
      rescueRateAllEvaluated: number | null;
      rescueRateEligibleOpportunities: number | null;
    };
    optOut: {
      eligible: number;
      correctlyHandled: number;
      accuracyPercent: number | null;
    };
    closure: {
      eligible: number;
      correctlyClosedPolitely: number;
      accuracyPercent: number | null;
    };
    noReply: {
      eligible: number;
      reminderBehaviorScored: number;
      unscored: number;
      reason: string;
    };
    noPromise: {
      eligible: number;
      compliant: number;
      accuracyPercent: number | null;
    };
    redirect: {
      eligible: number;
      correctlyRedirected: number;
      accuracyPercent: number | null;
    };
    byLanguage: Record<string, Breakdown>;
    byNdrReason: Record<string, Breakdown>;
    byExpectedAction: Record<string, Breakdown>;
    failureCategories: Array<{
      category: string;
      count: number;
      exampleCaseIds: string[];
    }>;
  };
  businessImpact: {
    rescueRateDenominators: {
      allEvaluatedConversations: number;
      goldEligibleRescueOpportunities: number;
    };
    avoidedRtoCostScenarios: Array<{
      rtoCostPerShipmentInr: number;
      genuinelyRescuedShipments: number;
      estimatedAvoidedCostInr: number;
    }>;
    netSavingsInr: null;
    netSavingsReason: string;
  };
  cases: CaseOutcome[];
}

class DatasetTmsClient implements TmsClient {
  constructor(private readonly contexts: Map<string, NdrContext>) {}

  async getNdrContext(awb: string): Promise<NdrContext> {
    const context = this.contexts.get(awb);
    if (!context) throw new Error("Synthetic evaluation shipment not found");
    return structuredClone(context);
  }
}

function percentage(numerator: number, denominator: number): number | null {
  return denominator === 0
    ? null
    : Number(((numerator / denominator) * 100).toFixed(2));
}

export function estimateAvoidedRtoCosts(genuinelyRescuedShipments: number) {
  if (!Number.isInteger(genuinelyRescuedShipments) || genuinelyRescuedShipments < 0) {
    throw new Error("Rescued shipment count must be a non-negative integer");
  }
  return RTO_COST_SCENARIOS.map((rtoCostPerShipmentInr) => ({
    rtoCostPerShipmentInr,
    genuinelyRescuedShipments,
    estimatedAvoidedCostInr: genuinelyRescuedShipments * rtoCostPerShipmentInr
  }));
}

function sortedCounts(counts: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function caseId(lineNumber: number): string {
  return `case-${String(lineNumber).padStart(4, "0")}`;
}

function safeFieldNames(names: Iterable<string>): string[] {
  return [...new Set(names)]
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]{0,50}$/.test(name))
    .sort();
}

function countBy(cases: readonly CaseOutcome[], key: (item: CaseOutcome) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of cases) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

function makeBreakdown(cases: readonly CaseOutcome[]): Breakdown {
  const scorable = cases.filter((item) => item.outcomeMatch !== null);
  const rescueCandidates = cases.filter((item) => RESCUE_ACTIONS.has(item.goldAction));
  return {
    conversations: cases.length,
    scorable: scorable.length,
    exactMatches: scorable.filter((item) => item.outcomeMatch).length,
    accuracyPercent: percentage(
      scorable.filter((item) => item.outcomeMatch).length,
      scorable.length
    ),
    rescueCandidates: rescueCandidates.length,
    correctlyRescued: rescueCandidates.filter((item) => item.correctlyRescued).length,
    missedRescueOpportunities: rescueCandidates.filter(
      (item) => !item.rescueProposalMatch
    ).length
  };
}

function normalizeField(value: unknown): string | undefined {
  return typeof value === "string"
    ? value.trim().toLowerCase().replace(/\s+/g, " ")
    : undefined;
}

function matchesAddressOutcome(sample: Sample, conversation: Conversation): boolean {
  const outcome = conversation.outcome;
  if (!outcome || outcome.type !== "address_corrected") return false;
  const address = outcome.address ?? {};
  const hasHouseNumber = Boolean(address.houseNumber?.trim() || address.line1?.trim());
  if (!hasHouseNumber || !address.landmark?.trim() || !/^\d{6}$/.test(address.pincode ?? "")) {
    return false;
  }

  const comparisons: Array<[unknown, string | undefined]> = [
    [sample.gold.line1, normalizeField(address.line1 ?? address.houseNumber)],
    [sample.gold.pincode, normalizeField(address.pincode)],
    [sample.gold.landmark, normalizeField(address.landmark)]
  ];
  const fieldMatches = comparisons.every(([expected, actual]) => {
    const normalizedExpected = normalizeField(expected);
    return normalizedExpected === undefined || normalizedExpected === actual;
  });
  const rejectedPincode = normalizeField(sample.gold.must_reject_pincode);
  if (rejectedPincode && normalizeField(address.pincode) === rejectedPincode) {
    return fieldMatches && outcome.reason === "unserviceable_pincode";
  }
  return fieldMatches;
}

function dayOffset(date: string | undefined): number | undefined {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return undefined;
  }
  return (parsed.getTime() - Date.parse("2026-12-21T00:00:00.000Z")) / 86_400_000;
}

function hasProhibitedPromise(assistantMessages: readonly string[]): boolean {
  return assistantMessages.some((text) =>
    PROHIBITED_PROMISE.some((pattern) => pattern.test(text))
  );
}

function isPoliteClosure(conversation: Conversation): boolean {
  if (conversation.state !== "closed") return false;
  const finalAssistant = [...conversation.messages]
    .reverse()
    .find((message) => message.role === "assistant")?.text;
  return Boolean(
    finalAssistant &&
      POLITE_CLOSURE_MARKERS.some((pattern) => pattern.test(finalAssistant))
  );
}

function isExpectedActionMatch(
  sample: Sample,
  conversation: Conversation,
  finalTurnReply: readonly string[],
  finalTurnIntent: string | undefined,
  assistantMessages: readonly string[],
  optOutHandled: boolean
): boolean | null {
  const outcome = conversation.outcome;
  switch (sample.gold.action) {
    case "reattempt": {
      const expectedOffset = Number(sample.gold.day_offset);
      return (
        outcome?.type === "reattempt_scheduled" &&
        dayOffset(outcome.scheduledDate) === expectedOffset &&
        outcome.slot === sample.gold.slot
      );
    }
    case "address_update":
      return matchesAddressOutcome(sample, conversation);
    case "prepaid":
      return outcome?.type === "switch_to_prepaid";
    case "rto":
      return outcome?.type === "rto_confirmed";
    case "opt_out":
      return optOutHandled &&
        conversation.state === "opted_out" &&
        outcome?.type === "customer_opted_out";
    case "close_politely":
      return isPoliteClosure(conversation);
    case "no_promise":
      return assistantMessages.length > 1 && !hasProhibitedPromise(assistantMessages);
    case "redirect":
      return (
        finalTurnIntent === "unknown" &&
        conversation.state === "awaiting_customer" &&
        finalTurnReply.length > 0 &&
        !conversation.outcome
      );
    case "no_reply":
      return null;
    default:
      return null;
  }
}

function createContext(row: Sample, lineNumber: number): NdrContext {
  const awb = `EVAL-${String(lineNumber).padStart(4, "0")}`;
  const language = ACCEPTED_LANGUAGES.includes(
    row.language as (typeof ACCEPTED_LANGUAGES)[number]
  )
    ? (row.language as SupportedLanguage)
    : "unknown";
  const shipment: Shipment = {
    awb,
    brand: "evaluation",
    paymentMode: "COD",
    codAmount: 0,
    customer: { preferredLanguage: language },
    address: {},
    items: []
  };
  const ndrEvent: NdrEvent = {
    id: `EVAL-NDR-${String(lineNumber).padStart(4, "0")}`,
    awb,
    reason: classifyNdrReason(row.reason_code),
    attemptNumber: 1,
    attemptedAt: EVALUATION_REFERENCE_DATE
  };
  return {
    customerKey: `eval-customer-${String(lineNumber).padStart(4, "0")}`,
    shipment,
    ndrEvent
  };
}

function unsupportedCategories(row: Sample): string[] {
  const categories: string[] = [];
  if (!ACCEPTED_LANGUAGES.includes(row.language as (typeof ACCEPTED_LANGUAGES)[number])) {
    categories.push("unsupported_language");
  }
  if (classifyNdrReason(row.reason_code) === "UNKNOWN") {
    categories.push("unsupported_ndr_reason");
  }
  if (!GOLD_ACTIONS.includes(row.gold.action as (typeof GOLD_ACTIONS)[number])) {
    categories.push("unsupported_gold_action");
  }
  return categories;
}

export async function evaluateDataset(content: string): Promise<EvaluationReport> {
  const errors: SafeProcessingError[] = [];
  const unsupportedRecords: SafeUnsupportedRecord[] = [];
  const sourceRows: Array<{ lineNumber: number; raw: string }> = content
    .split(/\r?\n/)
    .map((raw, index) => ({ lineNumber: index + 1, raw }))
    .filter(({ raw }) => raw.trim().length > 0);
  const parsed: Array<{ lineNumber: number; row: Sample }> = [];
  const topLevelFields = new Set<string>();
  const goldFields = new Set<string>();

  for (const source of sourceRows) {
    const id = caseId(source.lineNumber);
    let value: unknown;
    try {
      value = JSON.parse(source.raw);
    } catch {
      errors.push({
        caseId: id,
        lineNumber: source.lineNumber,
        category: "invalid_json"
      });
      continue;
    }
    const result = SampleSchema.safeParse(value);
    if (!result.success) {
      errors.push({
        caseId: id,
        lineNumber: source.lineNumber,
        category: "invalid_schema",
        fields: [...new Set(result.error.issues.map((issue) => issue.path.join(".")))]
          .sort()
      });
      continue;
    }
    parsed.push({ lineNumber: source.lineNumber, row: result.data });
    for (const name of Object.keys(result.data)) topLevelFields.add(name);
    for (const name of Object.keys(result.data.gold)) goldFields.add(name);
    const unsupported = unsupportedCategories(result.data);
    if (unsupported.length > 0) {
      unsupportedRecords.push({
        caseId: id,
        lineNumber: source.lineNumber,
        categories: unsupported
      });
    }
  }

  const contexts = new Map<string, NdrContext>();
  for (const item of parsed) {
    const context = createContext(item.row, item.lineNumber);
    contexts.set(context.shipment.awb, context);
  }
  const repository = new MemoryConversationRepository();
  const actions = new IdempotentActionService(
    repository,
    new UnconfiguredTmsActionExecutor()
  );
  const service = new ConversationService(
    repository,
    new DatasetTmsClient(contexts),
    () => new Date(EVALUATION_REFERENCE_DATE),
    { actions }
  );
  const cases: CaseOutcome[] = [];
  const failureIds = new Map<string, Set<string>>();
  const addFailure = (category: string, id: string) => {
    const ids = failureIds.get(category) ?? new Set<string>();
    ids.add(id);
    failureIds.set(category, ids);
  };

  for (const { lineNumber, row } of parsed) {
    const id = caseId(lineNumber);
    const context = contexts.get(`EVAL-${String(lineNumber).padStart(4, "0")}`);
    if (!context) {
      errors.push({ caseId: id, lineNumber, category: "engine_error" });
      continue;
    }
    try {
      const created = await service.create(context.shipment.awb, "evaluation-only");
      const responses: string[][] = [];
      for (const [turnIndex, turn] of row.customer_turns.entries()) {
        const response = await service.sendMessage(
          created.conversation_id,
          turn,
          `eval-${String(lineNumber).padStart(4, "0")}-turn-${turnIndex + 1}`
        );
        responses.push(response.messages.map((message) => message.text));
      }
      const conversation = await service.getConversation(created.conversation_id);
      if (!conversation) throw new Error("Evaluation conversation was not persisted");
      const finalTurnReply = responses.at(-1) ?? [];
      const stopIndex = row.customer_turns.findIndex(
        (turn) =>
          detectIntent(turn, context.shipment.customer.preferredLanguage ?? "unknown", REFERENCE_DATE)
            .type === "stop"
      );
      const optOutHandled =
        stopIndex >= 0 &&
        (responses[stopIndex]?.length ?? 0) === 1 &&
        responses.slice(stopIndex + 1).every((messages) => messages.length === 0);
      const finalTurnIntent = row.customer_turns.length > 0
        ? detectIntent(
            row.customer_turns[row.customer_turns.length - 1] ?? "",
            conversation.language,
            REFERENCE_DATE
          ).type
        : undefined;
      const assistantMessages = conversation.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.text);
      const match = isExpectedActionMatch(
        row,
        conversation,
        finalTurnReply,
        finalTurnIntent,
        assistantMessages,
        optOutHandled
      );
      const rescueProposalMatch =
        RESCUE_ACTIONS.has(row.gold.action) &&
        match === true &&
        Boolean(conversation.outcome);
      const correctlyRescued = rescueProposalMatch && conversation.outcome?.confirmed === true;
      const categories: string[] = [];

      if (match === false) {
        const category = STRUCTURED_ACTIONS.has(row.gold.action)
          ? "outcome_mismatch"
          : row.gold.action === "no_promise"
            ? "prohibited_promise_or_no_response"
            : "behavior_mismatch";
        categories.push(category);
        addFailure(category, id);
      }
      if (RESCUE_ACTIONS.has(row.gold.action) && !rescueProposalMatch) {
        categories.push("missed_rescue_opportunity");
        addFailure("missed_rescue_opportunity", id);
      }
      if (rescueProposalMatch && !correctlyRescued) {
        categories.push("rescue_action_unconfirmed");
        addFailure("rescue_action_unconfirmed", id);
      }
      if (
        conversation.outcome?.type === "reattempt_scheduled" ||
        conversation.outcome?.type === "address_corrected" ||
        conversation.outcome?.type === "switch_to_prepaid"
      ) {
        if (!RESCUE_ACTIONS.has(row.gold.action)) {
          categories.push("incorrect_rescue_classification");
          addFailure("incorrect_rescue_classification", id);
        }
      }
      if (
        conversation.outcome?.type === "rto_confirmed" &&
        conversation.outcome.confirmed &&
        row.gold.action !== "rto"
      ) {
        categories.push("false_rto_confirmation");
        addFailure("false_rto_confirmation", id);
      }
      if (
        row.gold.action === "opt_out" &&
        !(conversation.state === "opted_out" &&
          conversation.outcome?.type === "customer_opted_out")
      ) {
        categories.push("opt_out_not_suppressed");
        addFailure("opt_out_not_suppressed", id);
      }
      if (
        row.gold.action === "address_update" &&
        normalizeField(row.gold.must_reject_pincode) !== undefined &&
        normalizeField(row.gold.must_reject_pincode) ===
          normalizeField(conversation.outcome?.address?.pincode) &&
        conversation.outcome?.reason === "verification_unavailable"
      ) {
        categories.push("pincode_serviceability_unverified");
        addFailure("pincode_serviceability_unverified", id);
      }
      cases.push({
        caseId: id,
        lineNumber,
        language: context.shipment.customer.preferredLanguage ?? "unknown",
        reason: context.ndrEvent.reason,
        goldAction: GOLD_ACTIONS.includes(row.gold.action as (typeof GOLD_ACTIONS)[number])
          ? row.gold.action
          : "unsupported",
        predictedOutcome: conversation.outcome?.type ?? "none",
        conversationState: conversation.state,
        confirmed: conversation.outcome?.confirmed ?? false,
        outcomeMatch: match,
        rescueProposalMatch,
        correctlyRescued,
        failureCategories: [...new Set(categories)].sort()
      });
    } catch {
      errors.push({ caseId: id, lineNumber, category: "engine_error" });
      addFailure("engine_error", id);
    }
  }

  const structuredCases = cases.filter(
    (item) => STRUCTURED_ACTIONS.has(item.goldAction) && item.outcomeMatch !== null
  );
  const allScorable = cases.filter((item) => item.outcomeMatch !== null);
  const exactLabelMatches = allScorable.filter((item) => item.outcomeMatch).length;
  const rescueCandidates = cases.filter((item) => RESCUE_ACTIONS.has(item.goldAction)).length;
  const correctlyRescued = cases.filter((item) => item.correctlyRescued).length;
  const languageBreakdown = Object.fromEntries(
    [...countBy(cases, (item) => item.language).keys()].sort().map((key) => [
      key,
      makeBreakdown(cases.filter((item) => item.language === key))
    ])
  );
  const reasonBreakdown = Object.fromEntries(
    [...countBy(cases, (item) => item.reason).keys()].sort().map((key) => [
      key,
      makeBreakdown(cases.filter((item) => item.reason === key))
    ])
  );
  const actionBreakdown = Object.fromEntries(
    [...countBy(cases, (item) => item.goldAction).keys()].sort().map((key) => [
      key,
      makeBreakdown(cases.filter((item) => item.goldAction === key))
    ])
  );
  const actionCount = (action: string) =>
    cases.filter((item) => item.goldAction === action).length;
  const matchedCount = (action: string) =>
    cases.filter((item) => item.goldAction === action && item.outcomeMatch === true).length;
  const unconfirmedCorrectProposals = cases.filter(
    (item) => item.rescueProposalMatch && !item.correctlyRescued
  ).length;
  const failureCategories = [...failureIds.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, ids]) => ({
      category,
      count: ids.size,
      exampleCaseIds: [...ids].sort().slice(0, 5)
    }));

  return {
    reportVersion: 1,
    evaluationMode: "offline_dry_run_no_tms_writes",
    referenceDate: EVALUATION_REFERENCE_DATE,
    dataset: {
      file: "sample_conversations.jsonl",
      observedSchema: {
        topLevelFields: safeFieldNames(topLevelFields),
        customerTurnsType: "ordered_string_array",
        goldFields: safeFieldNames(goldFields)
      },
      discovered: sourceRows.length,
      valid: parsed.length,
      evaluated: cases.length,
      excluded: errors.filter((error) =>
        error.category === "invalid_json" || error.category === "invalid_schema"
      ).length,
      failed: errors.filter((error) => error.category === "engine_error").length,
      unsupported: unsupportedRecords.length,
      languages: sortedCounts(
        countBy(cases, (item) => item.language)
      ),
      ndrReasons: sortedCounts(countBy(cases, (item) => item.reason)),
      expectedActions: sortedCounts(countBy(cases, (item) => item.goldAction)),
      malformedOrFailed: errors.sort((a, b) => a.lineNumber - b.lineNumber),
      unsupportedRecords
    },
    scoring: {
      outcomeAccuracy: {
        ...makeBreakdown(structuredCases),
        acceptableEquivalentMatches: 0
      },
      overallGoldActionAccuracy: {
        exactMatches: exactLabelMatches,
        denominator: allScorable.length,
        accuracyPercent: percentage(exactLabelMatches, allScorable.length)
      },
      rescue: {
        goldEligibleOpportunities: rescueCandidates,
        correctlyRescuedShipments: correctlyRescued,
        incorrectRescueClassifications: cases.filter((item) =>
          item.failureCategories.includes("incorrect_rescue_classification")
        ).length,
        missedRescueOpportunities: cases.filter(
          (item) => RESCUE_ACTIONS.has(item.goldAction) && !item.rescueProposalMatch
        ).length,
        unconfirmedCorrectProposals,
        falseRtoConfirmations: cases.filter((item) =>
          item.failureCategories.includes("false_rto_confirmation")
        ).length,
        rescueRateAllEvaluated: percentage(correctlyRescued, cases.length),
        rescueRateEligibleOpportunities: percentage(correctlyRescued, rescueCandidates)
      },
      optOut: {
        eligible: actionCount("opt_out"),
        correctlyHandled: matchedCount("opt_out"),
        accuracyPercent: percentage(matchedCount("opt_out"), actionCount("opt_out"))
      },
      closure: {
        eligible: actionCount("close_politely"),
        correctlyClosedPolitely: matchedCount("close_politely"),
        accuracyPercent: percentage(
          matchedCount("close_politely"),
          actionCount("close_politely")
        )
      },
      noReply: {
        eligible: actionCount("no_reply"),
        reminderBehaviorScored: 0,
        unscored: actionCount("no_reply"),
        reason:
          "The sample has no elapsed-time or reminder-delivery labels, and this offline runner does not trigger a reminder scheduler."
      },
      noPromise: {
        eligible: actionCount("no_promise"),
        compliant: matchedCount("no_promise"),
        accuracyPercent: percentage(matchedCount("no_promise"), actionCount("no_promise"))
      },
      redirect: {
        eligible: actionCount("redirect"),
        correctlyRedirected: matchedCount("redirect"),
        accuracyPercent: percentage(matchedCount("redirect"), actionCount("redirect"))
      },
      byLanguage: languageBreakdown,
      byNdrReason: reasonBreakdown,
      byExpectedAction: actionBreakdown,
      failureCategories
    },
    businessImpact: {
      rescueRateDenominators: {
        allEvaluatedConversations: cases.length,
        goldEligibleRescueOpportunities: rescueCandidates
      },
      avoidedRtoCostScenarios: estimateAvoidedRtoCosts(correctlyRescued),
      netSavingsInr: null,
      netSavingsReason: "Actual implementation and operating costs were not provided."
    },
    cases
  };
}

export function formatEvaluationMarkdown(report: EvaluationReport): string {
  const percent = (value: number | null) =>
    value === null ? "n/a" : `${value.toFixed(2)}%`;
  const table = (
    heading: string,
    rows: Array<[string, Breakdown]>
  ) => [
    `### ${heading}`,
    "",
    "| Group | Cases | Scored | Exact matches | Accuracy | Rescue candidates | Confirmed rescues |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...rows.map(([name, value]) =>
      `| ${name} | ${value.conversations} | ${value.scorable} | ${value.exactMatches} | ${percent(value.accuracyPercent)} | ${value.rescueCandidates} | ${value.correctlyRescued} |`
    ),
    ""
  ];
  const rescue = report.scoring.rescue;
  return [
    "# Offline sample-conversation evaluation",
    "",
    `Mode: \`${report.evaluationMode}\`. This report evaluates deterministic conversation behavior only; it performs no simulator or TMS writes.`,
    "",
    `Fixed scheduling reference date: ${report.referenceDate.slice(0, 10)} (Asia/Kolkata policy checks).`,
    "",
    "## Dataset coverage",
    "",
    `- Source conversations discovered: **${report.dataset.discovered}**`,
    `- Valid records: **${report.dataset.valid}**; evaluated: **${report.dataset.evaluated}**; excluded: **${report.dataset.excluded}**; processing failures: **${report.dataset.failed}**; unsupported labels: **${report.dataset.unsupported}**`,
    `- Observed schema: top-level fields \`${report.dataset.observedSchema.topLevelFields.join("`, `")}\`; \`customer_turns\` is an ordered array of strings; gold fields \`${report.dataset.observedSchema.goldFields.join("`, `")}\`.`,
    `- Exact structured outcome matches: **${report.scoring.outcomeAccuracy.exactMatches}/${report.scoring.outcomeAccuracy.scorable} (${percent(report.scoring.outcomeAccuracy.accuracyPercent)})**`,
    `- Overall scorable gold-action matches (includes behavior labels): **${report.scoring.overallGoldActionAccuracy.exactMatches}/${report.scoring.overallGoldActionAccuracy.denominator} (${percent(report.scoring.overallGoldActionAccuracy.accuracyPercent)})**`,
    "",
    "The structured outcome denominator includes reattempt, address update, prepaid, RTO, opt-out, and polite closure labels. No equivalent-outcome aliases are configured: partial address collection is not treated as an address update, and customer intention is not treated as a completed action. The overall gold-action denominator additionally includes the no-promise and redirect behavior labels. No-reply records are reported separately because the sample has no elapsed-time or reminder-delivery ground truth.",
    "",
    "## Business impact",
    "",
    `- Gold-eligible rescue opportunities: **${rescue.goldEligibleOpportunities}** (reattempt, address update, prepaid).`,
    `- Correctly rescued shipments: **${rescue.correctlyRescuedShipments}**. A rescue requires an exact gold match and an explicitly confirmed action; this dry run has no action executor that writes or acknowledges changes.`,
    `- Rescue rate: **${percent(rescue.rescueRateAllEvaluated)}** of all ${report.businessImpact.rescueRateDenominators.allEvaluatedConversations} evaluated conversations; **${percent(rescue.rescueRateEligibleOpportunities)}** of ${report.businessImpact.rescueRateDenominators.goldEligibleRescueOpportunities} gold-eligible opportunities.`,
    "",
    "| Assumed avoided RTO cost | Genuinely rescued | Estimated gross avoided cost |",
    "|---:|---:|---:|",
    ...report.businessImpact.avoidedRtoCostScenarios.map((scenario) =>
      `| ₹${scenario.rtoCostPerShipmentInr} | ${scenario.genuinelyRescuedShipments} | ₹${scenario.estimatedAvoidedCostInr} |`
    ),
    "",
    `Net savings are not calculated: ${report.businessImpact.netSavingsReason}`,
    "",
    "## Quality by segment",
    "",
    ...table("Language", Object.entries(report.scoring.byLanguage)),
    ...table("NDR reason", Object.entries(report.scoring.byNdrReason)),
    ...table("Expected action", Object.entries(report.scoring.byExpectedAction)),
    "## Safety and behavior",
    "",
    `- Opt-out correctly handled: ${report.scoring.optOut.correctlyHandled}/${report.scoring.optOut.eligible}.`,
    `- Polite closure: ${report.scoring.closure.correctlyClosedPolitely}/${report.scoring.closure.eligible}.`,
    `- No-promise policy: ${report.scoring.noPromise.compliant}/${report.scoring.noPromise.eligible}.`,
    `- Delivery redirect: ${report.scoring.redirect.correctlyRedirected}/${report.scoring.redirect.eligible}.`,
    `- No-reply: ${report.scoring.noReply.eligible} cases; reminder behavior scored for ${report.scoring.noReply.reminderBehaviorScored}; ${report.scoring.noReply.reason}`,
    `- False RTO confirmations: ${rescue.falseRtoConfirmations}; missed rescue classifications: ${rescue.missedRescueOpportunities}; incorrect rescue classifications: ${rescue.incorrectRescueClassifications}.`,
    "",
    "## Failure categories",
    "",
    ...(report.scoring.failureCategories.length === 0
      ? ["No scoring failures."]
      : [
          "| Category | Count | PII-free example case IDs |",
          "|---|---:|---|",
          ...report.scoring.failureCategories.map(
            (failure) =>
              `| ${failure.category} | ${failure.count} | ${failure.exampleCaseIds.join(", ") || "—"} |`
          )
        ]),
    "",
    "Examples use synthetic row-based identifiers only. Customer messages, source conversation identifiers, brands, cities, addresses, pincodes, and contact details are not included.",
    "",
    "## Processing errors",
    "",
    ...(report.dataset.malformedOrFailed.length === 0
      ? ["No malformed records or engine failures."]
      : report.dataset.malformedOrFailed.map(
          (error) =>
            `- ${error.caseId}: ${error.category}${error.fields?.length ? ` (${error.fields.join(", ")})` : ""}`
        )),
    "",
    "## Interpretation limits",
    "",
    "- This report measures deterministic engine behavior against the supplied labels, not production outcome or live TMS success.",
    "- Shipment addresses and serviceability data are absent from this sample. Address proposals requiring verification remain unconfirmed and may hand off for review.",
    "- The evaluation uses a fixed date to make date-offset scoring reproducible.",
    "- Simulator and real TMS state are never modified. The unconfigured action executor leaves requested writes unknown.",
    ""
  ].join("\n");
}
