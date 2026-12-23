import type {
  BrandConfiguration,
  Conversation,
  HumanTakeover,
  OutreachJob,
  OutreachJobStatus,
  OutreachJobType,
  ShipmentTimelineEvent
} from "@dellivery/shared";

export class ConversationNotFoundError extends Error {
  constructor() {
    super("Conversation not found");
    this.name = "ConversationNotFoundError";
  }
}

export class ConcurrentConversationUpdateError extends Error {
  constructor() {
    super("Conversation changed during this operation");
    this.name = "ConcurrentConversationUpdateError";
  }
}

export interface ConversationRepository {
  create(
    conversation: Conversation,
    timelineEvents?: ShipmentTimelineEvent[]
  ): Promise<{ conversation: Conversation; created: boolean }>;
  get(id: string): Promise<Conversation | undefined>;
  list(): Promise<Conversation[]>;
  save(
    conversation: Conversation,
    expectedVersion: number,
    timelineEvents?: ShipmentTimelineEvent[]
  ): Promise<void>;
  takeOver(
    conversation: Conversation,
    takeover: HumanTakeover,
    expectedVersion: number,
    timelineEvents?: ShipmentTimelineEvent[]
  ): Promise<void>;
  getTakeover(conversationId: string): Promise<HumanTakeover | undefined>;
  isOptedOut(customerKey: string): Promise<boolean>;
  recordOptOut(customerKey: string, conversationId: string, at: string): Promise<void>;
  appendTimelineEvent(event: ShipmentTimelineEvent): Promise<void>;
  getTimeline(awb: string): Promise<ShipmentTimelineEvent[]>;
  getBrandConfiguration(brand: string): Promise<BrandConfiguration | undefined>;
  listBrandConfigurations(): Promise<BrandConfiguration[]>;
  saveBrandConfiguration(configuration: BrandConfiguration): Promise<void>;
}

export type ActionOperationStatus = "pending" | "succeeded" | "failed" | "unknown";

export interface ActionOperation {
  idempotencyKey: string;
  awb: string;
  action: string;
  status: ActionOperationStatus;
  detail?: string;
  mode?: "simulator" | "tms";
}

export interface ActionOperationRepository {
  claimOperation(operation: Omit<ActionOperation, "status" | "detail">): Promise<boolean>;
  getOperation(idempotencyKey: string): Promise<ActionOperation | undefined>;
  listOperations(): Promise<ActionOperation[]>;
  finishOperation(
    idempotencyKey: string,
    result: Pick<ActionOperation, "status"> & {
      detail?: string;
      mode?: ActionOperation["mode"];
    },
    timelineEvent?: ShipmentTimelineEvent
  ): Promise<void>;
}

export interface EnqueueOutreachJob {
  idempotencyKey: string;
  type: OutreachJobType;
  awb: string;
  ndrEventId: string;
  conversationId?: string;
  scheduledAt: string;
  targetBy?: string;
  initialStatus?: "pending" | "failed";
  lastError?: string;
}

export interface OutreachJobUpdate {
  status: OutreachJobStatus;
  at: string;
  conversationId?: string;
  sentAt?: string;
  nextAttemptAt?: string;
  lastError?: string;
}

export interface OutreachJobRepository {
  enqueueOutreachJob(input: EnqueueOutreachJob, at: string): Promise<OutreachJob>;
  getOutreachJob(id: string): Promise<OutreachJob | undefined>;
  getOutreachJobByKey(idempotencyKey: string): Promise<OutreachJob | undefined>;
  listOutreachJobs(limit?: number): Promise<OutreachJob[]>;
  claimDueOutreachJobs(
    now: string,
    leaseMilliseconds: number,
    limit: number
  ): Promise<OutreachJob[]>;
  updateOutreachJob(id: string, update: OutreachJobUpdate): Promise<OutreachJob>;
  cancelPendingOutreachJob(id: string, at: string): Promise<boolean>;
  retryExhaustedOutreachJob(id: string, at: string): Promise<boolean>;
  getOutreachFeedCursor(): Promise<string | undefined>;
  setOutreachFeedCursor(cursor: string | undefined, at: string): Promise<void>;
}
