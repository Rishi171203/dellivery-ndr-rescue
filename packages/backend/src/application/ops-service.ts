import type {
  OpsConversation,
  OpsMetrics,
  OpsShipment,
  ShipmentTimelineEvent
} from "@dellivery/shared";
import type { NdrTmsSimulator } from "../integrations/tms/simulator.js";
import type {
  ActionOperationRepository,
  ConversationRepository,
  OutreachJobRepository
} from "../persistence/repository.js";
import type { ConversationService } from "./conversation-service.js";

export interface ShipmentSearch {
  search?: string;
  status?: OpsShipment["status"];
  reason?: OpsShipment["reason"];
  language?: OpsShipment["language"];
  page?: number;
  pageSize?: number;
}

export class OpsService {
  constructor(
    private readonly conversations: ConversationService,
    private readonly repository: ConversationRepository &
      ActionOperationRepository &
      OutreachJobRepository,
    private readonly simulator?: NdrTmsSimulator
  ) {}

  async listShipments(filters: ShipmentSearch = {}): Promise<{
    shipments: OpsShipment[];
    total: number;
  }> {
    const conversations = await this.repository.list();
    const byAwb = new Map<string, (typeof conversations)[number]>();
    for (const conversation of conversations) {
      const current = byAwb.get(conversation.awb);
      if (!current || current.updatedAt < conversation.updatedAt) {
        byAwb.set(conversation.awb, conversation);
      }
    }
    const operations = await this.repository.listOperations();
    const latestOperation = new Map<string, (typeof operations)[number]>();
    for (const operation of operations) {
      if (!latestOperation.has(operation.awb)) latestOperation.set(operation.awb, operation);
    }

    const all = (this.simulator?.listShipments() ?? []).map((shipment) => {
      const conversation = byAwb.get(shipment.awb);
      const operation = latestOperation.get(shipment.awb);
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
              ...(conversation.outcome ? { outcome: conversation.outcome } : {})
            }
          : {}),
        ...(operation
          ? {
              actionStatus: operation.status,
              ...(operation.mode ? { actionMode: operation.mode } : {})
            }
          : {})
      };
    });

    const term = filters.search?.trim().toLowerCase();
    const matched = all.filter((shipment) => {
      if (term && !shipment.awb.toLowerCase().includes(term)) return false;
      if (filters.status && shipment.status !== filters.status) return false;
      if (filters.reason && shipment.reason !== filters.reason) return false;
      if (filters.language && shipment.language !== filters.language) return false;
      return true;
    });
    const page = Math.max(1, filters.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 50));
    const start = (page - 1) * pageSize;
    return { shipments: matched.slice(start, start + pageSize), total: matched.length };
  }

  async shipment(awb: string): Promise<OpsShipment | undefined> {
    const result = await this.listShipments({ search: awb, pageSize: 100 });
    return result.shipments.find(
      (item) => item.awb.toLowerCase() === awb.toLowerCase()
    );
  }

  async metrics(): Promise<OpsMetrics> {
    const [shipments, conversations, operations] = await Promise.all([
      this.simulator?.listShipments() ?? [],
      this.repository.list(),
      this.repository.listOperations()
    ]);
    return {
      totalShipments: shipments.length,
      openNdr: shipments.filter((shipment) => shipment.status === "ndr_open").length,
      activeConversations: conversations.filter(
        (conversation) =>
          conversation.state === "active" ||
          conversation.state === "awaiting_customer"
      ).length,
      humanTakeovers: conversations.filter(
        (conversation) => conversation.state === "human_takeover"
      ).length,
      confirmedActions: operations.filter((operation) => operation.status === "succeeded")
        .length,
      pendingActions: operations.filter((operation) => operation.status === "pending")
        .length,
      failedOrUnknownActions: operations.filter(
        (operation) =>
          operation.status === "failed" || operation.status === "unknown"
      ).length,
      simulator: Boolean(this.simulator)
    };
  }

  async conversation(id: string): Promise<OpsConversation | undefined> {
    const conversation = await this.conversations.getConversation(id);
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
      ...(conversation.outcome ? { outcome: conversation.outcome } : {}),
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
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, Math.max(1, Math.min(500, limit)))
      .map((conversation) => ({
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

  async timeline(awb: string): Promise<ShipmentTimelineEvent[]> {
    return this.repository.getTimeline(awb);
  }

  async outreachJobs(limit = 100) {
    return this.repository.listOutreachJobs(limit);
  }

  async cancelOutreachJob(id: string, at: string): Promise<boolean> {
    return this.repository.cancelPendingOutreachJob(id, at);
  }

  async retryOutreachJob(id: string, at: string): Promise<boolean> {
    return this.repository.retryExhaustedOutreachJob(id, at);
  }
}
