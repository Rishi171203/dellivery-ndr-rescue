import { randomUUID } from "node:crypto";
import type { StructuredOutcome } from "@dellivery/shared";
import type {
  ActionOperationRepository
} from "../persistence/repository.js";
import type {
  ActionExecutionResult,
  TmsActionExecutor
} from "../integrations/tms/action-executor.js";
import { createIdempotencyKey } from "../safety/idempotency.js";

export interface RequestedShipmentAction {
  awb: string;
  conversationId: string;
  outcome: StructuredOutcome;
}

export class IdempotentActionService {
  constructor(
    private readonly operations: ActionOperationRepository,
    private readonly tms: TmsActionExecutor
  ) {}

  async execute(request: RequestedShipmentAction): Promise<ActionExecutionResult> {
    const idempotencyKey = this.keyFor(request);
    const claimed = await this.operations.claimOperation({
      idempotencyKey,
      awb: request.awb,
      action: request.outcome.type
    });
    if (!claimed) {
      const previous = await this.operations.getOperation(idempotencyKey);
      if (!previous) throw new Error("Claimed action operation is unavailable");
      return {
        status: previous.status === "pending" ? "unknown" : previous.status,
        ...(previous.detail ? { detail: previous.detail } : {}),
        ...(previous.mode ? { mode: previous.mode } : {})
      };
    }

    try {
      const result = await this.tms.execute({
        ...request,
        idempotencyKey
      });
      await this.operations.finishOperation(idempotencyKey, {
        status: result.status,
        ...(result.detail ? { detail: result.detail } : {}),
        ...(result.mode ? { mode: result.mode } : {})
      }, this.timelineEvent(request.awb, request.outcome.type, result.status));
      return result;
    } catch (error) {
      await this.operations.finishOperation(idempotencyKey, {
        status: "unknown",
        detail: "TMS write outcome is unknown"
      }, this.timelineEvent(request.awb, request.outcome.type, "unknown"));
      throw error;
    }
  }

  async reconcile(idempotencyKey: string): Promise<ActionExecutionResult> {
    const operation = await this.operations.getOperation(idempotencyKey);
    if (!operation) return { status: "unknown", detail: "Operation was not recorded" };
    if (operation.status === "succeeded" || operation.status === "failed") {
      return {
        status: operation.status,
        ...(operation.detail ? { detail: operation.detail } : {})
      };
    }
    const result = await this.tms.reconcile(idempotencyKey);
    await this.operations.finishOperation(idempotencyKey, {
      status: result.status,
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.mode ? { mode: result.mode } : {})
    }, this.timelineEvent(operation.awb, operation.action, result.status));
    return result;
  }

  keyFor(request: RequestedShipmentAction): string {
    return createIdempotencyKey({
      awb: request.awb,
      action: request.outcome.type,
      target: {
        ...(request.outcome.scheduledDate
          ? { scheduledDate: request.outcome.scheduledDate }
          : {}),
        ...(request.outcome.slot ? { slot: request.outcome.slot } : {}),
        ...(request.outcome.address
          ? Object.fromEntries(
              Object.entries(request.outcome.address).map(([key, value]) => [
                `address.${key}`,
                value ?? ""
              ])
            )
          : {})
      }
    });
  }

  private timelineEvent(
    awb: string,
    action: string,
    status: ActionExecutionResult["status"]
  ) {
    const outcome = status === "succeeded"
      ? "succeeded"
      : status === "failed"
        ? "failed"
        : "unknown";
    return {
      id: randomUUID(),
      awb,
      type: `shipment_action_${outcome}`,
      occurredAt: new Date().toISOString(),
      summary: `Shipment action ${action} ${outcome}`
    };
  }
}
