import { randomUUID } from "node:crypto";
import type {
  BrandConfiguration,
  Conversation,
  HumanTakeover,
  OutreachJob,
  ShipmentTimelineEvent
} from "@dellivery/shared";
import {
  ConcurrentConversationUpdateError,
  type ActionOperation,
  type ActionOperationRepository,
  type ConversationRepository,
  type EnqueueOutreachJob,
  type OutreachJobRepository,
  type OutreachJobUpdate
} from "./repository.js";

export class MemoryConversationRepository
  implements ConversationRepository, ActionOperationRepository, OutreachJobRepository
{
  private readonly conversations = new Map<string, Conversation>();
  private readonly optedOutCustomers = new Set<string>();
  private readonly takeovers = new Map<string, HumanTakeover>();
  private readonly operations = new Map<string, ActionOperation>();
  private readonly timeline = new Map<string, ShipmentTimelineEvent[]>();
  private readonly brandConfigurations = new Map<string, BrandConfiguration>();
  private readonly outreachJobs = new Map<string, OutreachJob>();
  private outreachFeedCursor: string | undefined;

  async create(
    conversation: Conversation,
    timelineEvents: ShipmentTimelineEvent[] = []
  ): Promise<{ conversation: Conversation; created: boolean }> {
    const existing = this.conversations.get(conversation.id);
    if (existing) return { conversation: structuredClone(existing), created: false };
    this.conversations.set(conversation.id, structuredClone(conversation));
    this.appendTimelineEvents(timelineEvents);
    return { conversation: structuredClone(conversation), created: true };
  }

  async get(id: string): Promise<Conversation | undefined> {
    const conversation = this.conversations.get(id);
    return conversation ? structuredClone(conversation) : undefined;
  }

  async list(): Promise<Conversation[]> {
    return [...this.conversations.values()].map((item) => structuredClone(item));
  }

  async save(
    conversation: Conversation,
    expectedVersion: number,
    timelineEvents: ShipmentTimelineEvent[] = []
  ): Promise<void> {
    const current = this.conversations.get(conversation.id);
    if (!current || current.version !== expectedVersion) {
      throw new ConcurrentConversationUpdateError();
    }
    this.conversations.set(conversation.id, {
      ...structuredClone(conversation),
      version: expectedVersion + 1
    });
    this.appendTimelineEvents(timelineEvents);
  }

  async takeOver(
    conversation: Conversation,
    takeover: HumanTakeover,
    expectedVersion: number,
    timelineEvents: ShipmentTimelineEvent[] = []
  ): Promise<void> {
    const current = this.conversations.get(conversation.id);
    if (!current || current.version !== expectedVersion) {
      throw new ConcurrentConversationUpdateError();
    }
    this.conversations.set(conversation.id, {
      ...structuredClone(conversation),
      version: expectedVersion + 1
    });
    this.takeovers.set(conversation.id, structuredClone(takeover));
    this.appendTimelineEvents(timelineEvents);
  }

  async getTakeover(conversationId: string): Promise<HumanTakeover | undefined> {
    const takeover = this.takeovers.get(conversationId);
    return takeover ? structuredClone(takeover) : undefined;
  }

  async isOptedOut(customerKey: string): Promise<boolean> {
    return this.optedOutCustomers.has(customerKey);
  }

  async recordOptOut(
    customerKey: string,
    _conversationId: string,
    _at: string
  ): Promise<void> {
    this.optedOutCustomers.add(customerKey);
  }

  async appendTimelineEvent(event: ShipmentTimelineEvent): Promise<void> {
    this.appendTimelineEvents([event]);
  }

  async getTimeline(awb: string): Promise<ShipmentTimelineEvent[]> {
    return structuredClone(this.timeline.get(awb) ?? []);
  }

  async getBrandConfiguration(
    brand: string
  ): Promise<BrandConfiguration | undefined> {
    const configuration = this.brandConfigurations.get(this.brandKey(brand));
    return configuration ? structuredClone(configuration) : undefined;
  }

  async listBrandConfigurations(): Promise<BrandConfiguration[]> {
    return [...this.brandConfigurations.values()]
      .sort((left, right) => left.brand.localeCompare(right.brand))
      .map((configuration) => structuredClone(configuration));
  }

  async saveBrandConfiguration(
    configuration: BrandConfiguration
  ): Promise<void> {
    this.brandConfigurations.set(
      this.brandKey(configuration.brand),
      structuredClone(configuration)
    );
  }

  async enqueueOutreachJob(input: EnqueueOutreachJob, at: string): Promise<OutreachJob> {
    for (const existing of this.outreachJobs.values()) {
      if (existing.idempotencyKey === input.idempotencyKey) {
        return structuredClone(existing);
      }
    }
    const job: OutreachJob = {
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      type: input.type,
      status: input.initialStatus ?? "pending",
      awb: input.awb,
      ndrEventId: input.ndrEventId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      scheduledAt: input.scheduledAt,
      ...(input.targetBy ? { targetBy: input.targetBy } : {}),
      attemptCount: 0,
      ...(input.lastError ? { lastError: input.lastError } : {}),
      createdAt: at,
      updatedAt: at
    };
    this.outreachJobs.set(job.id, job);
    return structuredClone(job);
  }

  async getOutreachJob(id: string): Promise<OutreachJob | undefined> {
    const job = this.outreachJobs.get(id);
    return job ? structuredClone(job) : undefined;
  }

  async getOutreachJobByKey(
    idempotencyKey: string
  ): Promise<OutreachJob | undefined> {
    const job = [...this.outreachJobs.values()].find(
      (item) => item.idempotencyKey === idempotencyKey
    );
    return job ? structuredClone(job) : undefined;
  }

  async listOutreachJobs(limit = 100): Promise<OutreachJob[]> {
    return [...this.outreachJobs.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, Math.max(1, limit))
      .map((job) => structuredClone(job));
  }

  async claimDueOutreachJobs(
    now: string,
    leaseMilliseconds: number,
    limit: number
  ): Promise<OutreachJob[]> {
    const nowTime = Date.parse(now);
    const eligible = [...this.outreachJobs.values()]
      .filter((job) =>
        job.status === "pending"
          ? Date.parse(job.nextAttemptAt ?? job.scheduledAt) <= nowTime
          : job.status === "processing" &&
            Date.parse(job.leaseUntil ?? "") <= nowTime
      )
      .sort((left, right) =>
        (left.nextAttemptAt ?? left.scheduledAt).localeCompare(
          right.nextAttemptAt ?? right.scheduledAt
        )
      )
      .slice(0, Math.max(0, limit));
    const leaseUntil = new Date(nowTime + leaseMilliseconds).toISOString();
    return eligible.map((job) => {
      const claimed: OutreachJob = {
        ...job,
        status: "processing",
        attemptCount: job.attemptCount + 1,
        lastAttemptAt: now,
        leaseUntil,
        updatedAt: now
      };
      this.outreachJobs.set(job.id, claimed);
      return structuredClone(claimed);
    });
  }

  async updateOutreachJob(
    id: string,
    update: OutreachJobUpdate
  ): Promise<OutreachJob> {
    const current = this.outreachJobs.get(id);
    if (!current || current.status !== "processing") {
      throw new Error("Outreach job is not being processed");
    }
    const updated: OutreachJob = {
      ...current,
      status: update.status,
      updatedAt: update.at
    };
    delete updated.leaseUntil;
    delete updated.nextAttemptAt;
    delete updated.lastError;
    delete updated.sentAt;
    if (update.conversationId) updated.conversationId = update.conversationId;
    if (update.sentAt) updated.sentAt = update.sentAt;
    if (update.nextAttemptAt) updated.nextAttemptAt = update.nextAttemptAt;
    if (update.lastError) updated.lastError = update.lastError;
    this.outreachJobs.set(id, updated);
    return structuredClone(updated);
  }

  async cancelPendingOutreachJob(id: string, at: string): Promise<boolean> {
    const current = this.outreachJobs.get(id);
    if (!current || current.status !== "pending") return false;
    this.outreachJobs.set(id, {
      ...current,
      status: "cancelled",
      lastError: "operator_cancelled",
      updatedAt: at
    });
    return true;
  }

  async retryExhaustedOutreachJob(id: string, at: string): Promise<boolean> {
    const current = this.outreachJobs.get(id);
    if (
      !current ||
      current.status !== "failed" ||
      current.lastError !== "retry_exhausted"
    ) {
      return false;
    }
    const retried: OutreachJob = {
      ...current,
      status: "pending",
      nextAttemptAt: at,
      updatedAt: at
    };
    delete retried.lastError;
    delete retried.leaseUntil;
    this.outreachJobs.set(id, retried);
    return true;
  }

  async getOutreachFeedCursor(): Promise<string | undefined> {
    return this.outreachFeedCursor;
  }

  async setOutreachFeedCursor(
    cursor: string | undefined,
    _at: string
  ): Promise<void> {
    this.outreachFeedCursor = cursor;
  }

  async claimOperation(
    operation: Omit<ActionOperation, "status" | "detail">
  ): Promise<boolean> {
    if (this.operations.has(operation.idempotencyKey)) return false;
    this.operations.set(operation.idempotencyKey, {
      ...operation,
      status: "pending"
    });
    return true;
  }

  async getOperation(idempotencyKey: string): Promise<ActionOperation | undefined> {
    const operation = this.operations.get(idempotencyKey);
    return operation ? structuredClone(operation) : undefined;
  }

  async listOperations(): Promise<ActionOperation[]> {
    return [...this.operations.values()].reverse().map((item) => structuredClone(item));
  }

  async finishOperation(
    idempotencyKey: string,
    result: Pick<ActionOperation, "status"> & {
      detail?: string;
      mode?: ActionOperation["mode"];
    },
    timelineEvent?: ShipmentTimelineEvent
  ): Promise<void> {
    const operation = this.operations.get(idempotencyKey);
    if (!operation) throw new Error("Action operation was not claimed");
    this.operations.delete(idempotencyKey);
    this.operations.set(idempotencyKey, {
      ...operation,
      status: result.status,
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.mode ? { mode: result.mode } : {})
    });
    if (timelineEvent) this.appendTimelineEvents([timelineEvent]);
  }

  private appendTimelineEvents(events: readonly ShipmentTimelineEvent[]): void {
    for (const event of events) {
      const current = this.timeline.get(event.awb) ?? [];
      this.timeline.set(event.awb, [...current, structuredClone(event)]);
    }
  }

  private brandKey(brand: string): string {
    return brand.trim().toLocaleLowerCase();
  }
}
