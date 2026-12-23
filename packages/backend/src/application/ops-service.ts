
import type {
  OpsConversation,
  OpsMetrics,
  OpsShipment,
  ShipmentTimelineEvent
} from "@dellivery/shared";
import type { OpsShipmentFeedClient } from "../integrations/tms/client.js";
import type { NdrTmsSimulator } from "../integrations/tms/simulator.js";
import type {
  ActionOperationRepository,
  ConversationRepository,
  OutreachJobRepository
} from "../persistence/repository.js";
import { ShipmentNotFoundError, type ConversationService } from "./conversation-service.js";

export interface ShipmentSearch {
  search?: string;
  status?: OpsShipment["status"];
  reason?: OpsShipment["reason"];
  language?: OpsShipment["language"];
  page?: number;
  pageSize?: number;
}

export class OpsFeedLoadingError extends Error {
  constructor() {
    super("Shipment feed is loading");
  }
}

function safeFeedErrorDetails(error: unknown): {
  errorType: string;
  errorCode?: string | number;
  httpStatus?: number;
} {
  if (typeof error !== "object" || error === null) {
    return { errorType: "UnknownError" };
  }

  const candidate = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };

  const details: {
    errorType: string;
    errorCode?: string | number;
    httpStatus?: number;
  } = {
    errorType:
      typeof candidate.name === "string"
        ? candidate.name.slice(0, 60)
        : "UnknownError"
  };

  if (
    typeof candidate.code === "string" &&
    /^[A-Z0-9_-]{1,40}$/i.test(candidate.code)
  ) {
    details.errorCode = candidate.code;
  }

  const status = candidate.statusCode ?? candidate.status;

  if (
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
  ) {
    details.httpStatus = status;
  }

  return details;
}

export class ShipmentNotOpenError extends Error {}

export class OpsService {
  constructor(
    private readonly conversations: ConversationService,
    private readonly repository: ConversationRepository &
      ActionOperationRepository &
      OutreachJobRepository,
    private readonly simulator?: NdrTmsSimulator,
    private readonly feed?: OpsShipmentFeedClient
  ) {}

  private cachedFeed?: {
    expires: number;
    shipments: OpsShipment[];
  };

  private loadingFeed?: Promise<OpsShipment[]>;
  private refreshAfter = 0;

  private async sourceShipments(): Promise<OpsShipment[]> {
    if (this.simulator) return this.simulator.listShipments();
    if (!this.feed) return [];

    if (this.cachedFeed) {
      if (this.cachedFeed.expires <= Date.now() && !this.loadingFeed && Date.now() >= this.refreshAfter) {
        void this.startFeedLoad().catch(() => undefined);
      }
      return this.cachedFeed.shipments;
    }

    if (this.loadingFeed) {
      return this.waitForFeed(this.loadingFeed);
    }

    if (Date.now() < this.refreshAfter) {
      throw new OpsFeedLoadingError();
    }

    return this.waitForFeed(this.startFeedLoad());
  }

  private startFeedLoad(): Promise<OpsShipment[]> {
    if (this.loadingFeed) return this.loadingFeed;
    const feed = this.feed!;

    const load = async (): Promise<OpsShipment[]> => {
      const startedAt = Date.now();
      const byAwb = new Map<string, OpsShipment>();
      const cursors = new Set<string>();
      const fingerprints = new Map<string, string>();

      let total: number | undefined;
      let cursor: string | undefined;
      let currentPage = 0;
      let loadedRecords = 0;

      const signal = AbortSignal.timeout(300_000);

      try {
        for (let page = 0; page < 1000; page += 1) {
          currentPage = page + 1;

          const key = cursor ?? "initial";

          if (cursors.has(key)) {
            throw new Error("Repeated NDR feed cursor");
          }

          cursors.add(key);
          signal.throwIfAborted();

          const result = await feed.listOpsShipments(cursor, signal);

          if (result.total !== undefined) {
            if (total !== undefined && total !== result.total) {
              throw new Error("Inconsistent NDR total");
            }

            total = result.total;
          }

          for (const entry of result.fingerprints ?? []) {
            const previous = fingerprints.get(entry.id);

            if (
              previous !== undefined &&
              previous !== entry.digest
            ) {
              throw new Error("Conflicting NDR records");
            }

            fingerprints.set(entry.id, entry.digest);
          }

          for (const shipment of result.items) {
            loadedRecords += 1;

            const awb = shipment.awb.toLowerCase();
            const previous = byAwb.get(awb);

            if (
              !previous ||
              shipment.attemptedAt > previous.attemptedAt ||
              (
                shipment.attemptedAt === previous.attemptedAt &&
                shipment.attemptNumber > previous.attemptNumber
              )
            ) {
              byAwb.set(awb, shipment);
            }
          }

          if (!result.nextCursor) {
            const shipments = [...byAwb.values()];

            this.cachedFeed = {
              expires: Date.now() + 300_000,
              shipments
            };

            return shipments;
          }

          cursor = result.nextCursor;
        }

        throw new Error("NDR feed exceeded page limit");
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "ops_tms_feed_load_failed",
            ...safeFeedErrorDetails(error),
            page: currentPage,
            loadedRecords,
            uniqueShipments: byAwb.size,
            expectedTotal: total ?? null,
            durationMs: Date.now() - startedAt
          })
        );

        throw error;
      }
    };

    this.loadingFeed = load();

    const pending = this.loadingFeed;

    void pending.then(
      () => {
        if (this.loadingFeed === pending) {
          delete this.loadingFeed;
        }
      },
      () => {
        this.refreshAfter = Date.now() + 30_000;
        if (this.loadingFeed === pending) {
          delete this.loadingFeed;
        }
      }
    );

    return pending;
  }

  private async waitForFeed(
    pending: Promise<OpsShipment[]>
  ): Promise<OpsShipment[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new OpsFeedLoadingError()),
            2_000
          );
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async listShipments(
    filters: ShipmentSearch = {}
  ): Promise<{ shipments: OpsShipment[]; total: number }> {
    const all = await this.mergedShipments();
    const term = filters.search?.trim().toLowerCase();

    const matched = all.filter(shipment =>
      (!term || shipment.awb.toLowerCase().includes(term)) &&
      (!filters.status || shipment.status === filters.status) &&
      (!filters.reason || shipment.reason === filters.reason) &&
      (!filters.language || shipment.language === filters.language)
    );

    const page = Math.max(1, filters.page ?? 1);
    const size = Math.min(
      100,
      Math.max(1, filters.pageSize ?? 50)
    );

    const start = (page - 1) * size;

    return {
      shipments: matched.slice(start, start + size),
      total: matched.length
    };
  }

  private async mergedShipments(): Promise<OpsShipment[]> {
    const conversations = await this.repository.list();

    const byAwb = new Map<
      string,
      (typeof conversations)[number]
    >();

    for (const conversation of conversations) {
      const key = conversation.awb.toLowerCase();
      const current = byAwb.get(key);

      if (
        !current ||
        current.updatedAt < conversation.updatedAt
      ) {
        byAwb.set(key, conversation);
      }
    }

    const operations = await this.repository.listOperations();

    const latestOperation = new Map<
      string,
      (typeof operations)[number]
    >();

    for (const operation of operations) {
      const key = operation.awb.toLowerCase();

      if (!latestOperation.has(key)) {
        latestOperation.set(key, operation);
      }
    }

    return (await this.sourceShipments()).map(shipment => {
      const conversation = byAwb.get(
        shipment.awb.toLowerCase()
      );

      const operation = latestOperation.get(
        shipment.awb.toLowerCase()
      );

      return {
        ...shipment,
        status:
          shipment.shipmentStatus !== "ndr_open"
            ? shipment.shipmentStatus
            : conversation?.state ?? shipment.status,
        ...(conversation
          ? {
              conversationId: conversation.id,
              conversationState: conversation.state,
              ...(conversation.outcome
                ? { outcome: conversation.outcome }
                : {})
            }
          : {}),
        ...(operation
          ? {
              actionStatus: operation.status,
              ...(operation.mode
                ? { actionMode: operation.mode }
                : {})
            }
          : {})
      };
    });
  }

  async startConversation(awb: string) {
  const shipment = await this.shipment(awb);

  if (!shipment) {
    throw new ShipmentNotFoundError();
  }

  if (shipment.shipmentStatus !== "ndr_open") {
    throw new ShipmentNotOpenError();
  }

  return this.conversations.createFromOps(shipment.awb);
}

  async shipment(
    awb: string
  ): Promise<OpsShipment | undefined> {
    return (await this.mergedShipments()).find(
      item => item.awb.toLowerCase() === awb.toLowerCase()
    );
  }

  async metrics(): Promise<OpsMetrics> {
    const [shipments, conversations, operations] =
      await Promise.all([
        this.mergedShipments(),
        this.repository.list(),
        this.repository.listOperations()
      ]);

    return {
      totalShipments: shipments.length,
      openNdr: shipments.filter(
        shipment => shipment.status === "ndr_open"
      ).length,
      activeConversations: conversations.filter(
        conversation =>
          conversation.state === "active" ||
          conversation.state === "awaiting_customer"
      ).length,
      humanTakeovers: conversations.filter(
        conversation =>
          conversation.state === "human_takeover"
      ).length,
      confirmedActions: operations.filter(
        operation => operation.status === "succeeded"
      ).length,
      pendingActions: operations.filter(
        operation => operation.status === "pending"
      ).length,
      failedOrUnknownActions: operations.filter(
        operation =>
          operation.status === "failed" ||
          operation.status === "unknown"
      ).length,
      simulator: Boolean(this.simulator)
    };
  }

  async conversation(
    id: string
  ): Promise<OpsConversation | undefined> {
    const conversation =
      await this.conversations.getConversation(id);

    if (!conversation) return undefined;

    const takeover = await this.repository.getTakeover(id);

    return {
      id: conversation.id,
      awb: conversation.awb,
      brand: conversation.brand,
      state: conversation.state,
      language: conversation.language,
      failureReason: conversation.failureReason,
      messages: conversation.messages,
      ...(conversation.outcome
        ? { outcome: conversation.outcome }
        : {}),
      reminderCount: conversation.reminderCount,
      ...(conversation.ownerOperatorId
        ? { ownerOperatorId: conversation.ownerOperatorId }
        : {}),
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      ...(takeover ? { takeover } : {})
    };
  }

  async listConversations(limit = 100) {
    const conversations = await this.repository.list();

    return conversations
      .sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt)
      )
      .slice(0, Math.max(1, Math.min(500, limit)))
      .map(conversation => ({
        id: conversation.id,
        awb: conversation.awb,
        brand: conversation.brand,
        state: conversation.state,
        language: conversation.language,
        failureReason: conversation.failureReason,
        messageCount: conversation.messages.length,
        updatedAt: conversation.updatedAt
      }));
  }

  async timeline(
    awb: string
  ): Promise<ShipmentTimelineEvent[]> {
    return this.repository.getTimeline(awb);
  }

  async outreachJobs(limit = 100) {
    return this.repository.listOutreachJobs(limit);
  }

  async cancelOutreachJob(
    id: string,
    at: string
  ): Promise<boolean> {
    return this.repository.cancelPendingOutreachJob(id, at);
  }

  async retryOutreachJob(
    id: string,
    at: string
  ): Promise<boolean> {
    return this.repository.retryExhaustedOutreachJob(id, at);
  }
}
