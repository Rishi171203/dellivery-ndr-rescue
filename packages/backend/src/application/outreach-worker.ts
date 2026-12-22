import { createHash } from "node:crypto";
import type { NdrEvent, OutreachJob } from "@dellivery/shared";
import type { NdrFeedClient } from "../integrations/tms/client.js";
import type {
  ConversationRepository,
  OutreachJobRepository
} from "../persistence/repository.js";
import { BrandConfigurationService } from "./brand-config-service.js";
import {
  ConversationService,
  ShipmentNotFoundError
} from "./conversation-service.js";

const OUTREACH_WINDOW_MS = 30 * 60 * 1000;

export interface OutreachSchedule {
  valid: boolean;
  scheduledAt: string;
  targetBy?: string;
  error?: "invalid_event_timestamp";
}

export interface OutreachWorkerOptions {
  now?: () => Date;
  batchSize?: number;
  maxFeedPagesPerPoll?: number;
  leaseMilliseconds?: number;
  maxAttempts?: number;
  retryBaseMilliseconds?: number;
}

export interface OutreachWorkerRunResult {
  eventsScanned: number;
  jobsClaimed: number;
  sent: number;
  failed: number;
  cancelled: number;
  retried: number;
}

export function computeOutreachSchedule(
  attemptedAt: string | undefined,
  now: Date
): OutreachSchedule {
  const timestamp = attemptedAt?.trim();
  const parsed = timestamp ? Date.parse(timestamp) : Number.NaN;
  const hasTimezone = timestamp
    ? /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp)
    : false;
  if (!Number.isFinite(parsed) || !hasTimezone) {
    return {
      valid: false,
      scheduledAt: now.toISOString(),
      error: "invalid_event_timestamp"
    };
  }
  return {
    valid: true,
    scheduledAt: new Date(Math.max(parsed, now.getTime())).toISOString(),
    targetBy: new Date(parsed + OUTREACH_WINDOW_MS).toISOString()
  };
}

export class OutreachWorker {
  private readonly now: () => Date;
  private readonly batchSize: number;
  private readonly maxFeedPagesPerPoll: number;
  private readonly leaseMilliseconds: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMilliseconds: number;
  private readonly brandConfigurations: BrandConfigurationService;

  constructor(
    private readonly repository: ConversationRepository & OutreachJobRepository,
    private readonly feed: NdrFeedClient,
    private readonly conversations: ConversationService,
    brandConfigurations: BrandConfigurationService,
    options: OutreachWorkerOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.batchSize = options.batchSize ?? 10;
    this.maxFeedPagesPerPoll = options.maxFeedPagesPerPoll ?? 20;
    this.leaseMilliseconds = options.leaseMilliseconds ?? 120_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryBaseMilliseconds = options.retryBaseMilliseconds ?? 5_000;
    this.brandConfigurations = brandConfigurations;
  }

  async runOnce(): Promise<OutreachWorkerRunResult> {
    const eventsScanned = await this.scheduleNdrEvents();
    const now = this.now().toISOString();
    const jobs = await this.repository.claimDueOutreachJobs(
      now,
      this.leaseMilliseconds,
      this.batchSize
    );
    const result: OutreachWorkerRunResult = {
      eventsScanned,
      jobsClaimed: jobs.length,
      sent: 0,
      failed: 0,
      cancelled: 0,
      retried: 0
    };
    for (const job of jobs) {
      try {
        const status = await this.processJob(job);
        result[status] += 1;
      } catch (error) {
        const status = await this.recordFailure(job, error);
        result[status] += 1;
      }
    }
    return result;
  }

  private async scheduleNdrEvents(): Promise<number> {
    let cursor = await this.repository.getOutreachFeedCursor();
    let scanned = 0;
    const seenEvents = new Map<string, string>();
    for (let pageNumber = 0; pageNumber < this.maxFeedPagesPerPoll; pageNumber += 1) {
      const page = await this.feed.listNdrEvents(cursor);
      const discoveredAt = this.now();
      for (const event of page.items) {
        const fingerprint = JSON.stringify(event);
        const previous = seenEvents.get(event.id);
        if (previous !== undefined) {
          if (previous !== fingerprint) {
            throw new Error("NDR feed contains conflicting duplicate event IDs");
          }
          continue;
        }
        seenEvents.set(event.id, fingerprint);
        await this.scheduleEvent(event, discoveredAt);
        scanned += 1;
      }
      if (!page.nextCursor) {
        await this.repository.setOutreachFeedCursor(cursor, discoveredAt.toISOString());
        break;
      }
      if (page.nextCursor === cursor) {
        throw new Error("NDR feed cursor did not advance");
      }
      cursor = page.nextCursor;
      await this.repository.setOutreachFeedCursor(cursor, discoveredAt.toISOString());
    }
    return scanned;
  }

  private async scheduleEvent(event: NdrEvent, now: Date): Promise<void> {
    const schedule = computeOutreachSchedule(event.attemptedAt, now);
    const eventId = event.id.trim();
    const awb = event.awb.trim();
    const keyDigest = createHash("sha256")
      .update(`${awb}\n${eventId}`)
      .digest("hex");
    await this.repository.enqueueOutreachJob(
      {
        idempotencyKey: `initial:${keyDigest}`,
        type: "initial_outreach",
        awb,
        ndrEventId: eventId,
        scheduledAt: schedule.scheduledAt,
        ...(schedule.targetBy ? { targetBy: schedule.targetBy } : {}),
        ...(!schedule.valid
          ? {
              initialStatus: "failed" as const,
              lastError: schedule.error
            }
          : {})
      },
      now.toISOString()
    );
  }

  private async processJob(job: OutreachJob): Promise<"sent" | "cancelled"> {
    return job.type === "initial_outreach"
      ? this.processInitialOutreach(job)
      : this.processReminder(job);
  }

  private async processInitialOutreach(
    job: OutreachJob
  ): Promise<"sent" | "cancelled"> {
    const created = await this.conversations.create(job.awb, "");
    const conversation = await this.conversations.getConversation(
      created.conversation_id
    );
    if (!conversation) throw new Error("Conversation unavailable");

    const brand = await this.brandConfigurations.getOrCreate(conversation.brand);
    const initialMessage = conversation.messages.find(
      (message) => message.role === "assistant"
    );
    if (
      conversation.state === "opted_out" ||
      !initialMessage ||
      conversation.language === "unknown" ||
      !brand.supportedLanguages.includes(conversation.language)
    ) {
      await this.repository.updateOutreachJob(job.id, {
        status: "cancelled",
        at: this.now().toISOString(),
        conversationId: conversation.id,
        lastError: "policy_suppressed"
      });
      return "cancelled";
    }

    const sentAt = initialMessage.createdAt;
    await this.scheduleReminder(job, conversation.id, sentAt, conversation);
    await this.repository.updateOutreachJob(job.id, {
      status: "sent",
      at: this.now().toISOString(),
      conversationId: conversation.id,
      sentAt
    });
    return "sent";
  }

  private async scheduleReminder(
    initialJob: OutreachJob,
    conversationId: string,
    sentAt: string,
    conversation: NonNullable<
      Awaited<ReturnType<ConversationService["getConversation"]>>
    >
  ): Promise<void> {
    const brand = await this.brandConfigurations.getOrCreate(conversation.brand);
    if (
      !brand.reminderPolicy.enabled ||
      brand.reminderPolicy.maxReminders < 1 ||
      conversation.language === "unknown" ||
      !brand.supportedLanguages.includes(conversation.language) ||
      (conversation.state !== "active" &&
        conversation.state !== "awaiting_customer") ||
      conversation.messages.some((message) => message.role === "customer") ||
      conversation.messages.filter((message) => message.role === "assistant").length >=
        brand.outreachLimits.maxAutomatedMessagesPerConversation
    ) {
      return;
    }
    const sentTimestamp = Date.parse(sentAt);
    if (!Number.isFinite(sentTimestamp)) return;
    const scheduledAt = new Date(
      sentTimestamp + brand.reminderPolicy.delayMinutes * 60_000
    ).toISOString();
    await this.repository.enqueueOutreachJob(
      {
        idempotencyKey: `reminder:${initialJob.idempotencyKey}`,
        type: "reminder",
        awb: conversation.awb,
        ndrEventId: initialJob.ndrEventId,
        conversationId,
        scheduledAt
      },
      this.now().toISOString()
    );
  }

  private async processReminder(job: OutreachJob): Promise<"sent" | "cancelled"> {
    if (!job.conversationId) throw new Error("Reminder conversation unavailable");
    const conversation = await this.conversations.getConversation(job.conversationId);
    if (!conversation) throw new Error("Reminder conversation unavailable");
    const brand = await this.brandConfigurations.getOrCreate(conversation.brand);
    const priorDelivery = conversation.messages.find(
      (message) => message.sourceMessageId === job.idempotencyKey
    );
    if (priorDelivery) {
      await this.repository.updateOutreachJob(job.id, {
        status: "sent",
        at: this.now().toISOString(),
        conversationId: conversation.id,
        sentAt: priorDelivery.createdAt
      });
      return "sent";
    }

    const suppressed =
      conversation.state === "human_takeover" ||
      conversation.state === "closed" ||
      conversation.state === "resolved" ||
      conversation.state === "opted_out" ||
      conversation.language === "unknown" ||
      !brand.supportedLanguages.includes(conversation.language) ||
      !brand.reminderPolicy.enabled ||
      brand.reminderPolicy.maxReminders < 1 ||
      conversation.reminderCount > 0 ||
      conversation.messages.some((message) => message.role === "customer") ||
      conversation.messages.filter((message) => message.role === "assistant").length >=
        brand.outreachLimits.maxAutomatedMessagesPerConversation ||
      (await this.repository.isOptedOut(conversation.customerKey));
    if (suppressed) {
      await this.repository.updateOutreachJob(job.id, {
        status: "cancelled",
        at: this.now().toISOString(),
        conversationId: conversation.id,
        lastError: "policy_suppressed"
      });
      return "cancelled";
    }

    const response = await this.conversations.sendReminder(
      conversation.id,
      undefined,
      job.idempotencyKey
    );
    const updated = await this.conversations.getConversation(conversation.id);
    const delivered = updated?.messages.find(
      (message) => message.sourceMessageId === job.idempotencyKey
    );
    if (!response.messages.length || !delivered) {
      await this.repository.updateOutreachJob(job.id, {
        status: "cancelled",
        at: this.now().toISOString(),
        conversationId: conversation.id,
        lastError: "policy_suppressed"
      });
      return "cancelled";
    }
    await this.repository.updateOutreachJob(job.id, {
      status: "sent",
      at: this.now().toISOString(),
      conversationId: conversation.id,
      sentAt: delivered.createdAt
    });
    return "sent";
  }

  private async recordFailure(
    job: OutreachJob,
    error: unknown
  ): Promise<"failed" | "retried"> {
    const now = this.now();
    const permanent = error instanceof ShipmentNotFoundError;
    const exhausted = job.attemptCount >= this.maxAttempts;
    const errorCode = permanent
      ? "shipment_not_found"
      : exhausted
        ? "retry_exhausted"
        : "delivery_failed";
    const shouldRetry = !permanent && !exhausted;
    const delay = this.retryBaseMilliseconds *
      2 ** Math.max(0, job.attemptCount - 1);
    await this.repository.updateOutreachJob(job.id, {
      status: shouldRetry ? "pending" : "failed",
      at: now.toISOString(),
      ...(shouldRetry
        ? { nextAttemptAt: new Date(now.getTime() + delay).toISOString() }
        : {}),
      lastError: errorCode
    });
    return shouldRetry ? "retried" : "failed";
  }
}
