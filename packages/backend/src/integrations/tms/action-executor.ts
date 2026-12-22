import type { StructuredOutcome } from "@dellivery/shared";

export interface ActionExecutionRequest {
  awb: string;
  conversationId: string;
  outcome: StructuredOutcome;
  idempotencyKey: string;
}

export interface ActionExecutionResult {
  status: "succeeded" | "failed" | "unknown";
  detail?: string;
  mode?: "simulator" | "tms";
}

export interface TmsActionExecutor {
  execute(request: ActionExecutionRequest): Promise<ActionExecutionResult>;
  reconcile(idempotencyKey: string): Promise<ActionExecutionResult>;
}

export class UnconfiguredTmsActionExecutor implements TmsActionExecutor {
  async execute(): Promise<ActionExecutionResult> {
    return { status: "unknown", detail: "TMS write contract is not configured" };
  }

  async reconcile(): Promise<ActionExecutionResult> {
    return { status: "unknown", detail: "TMS reconciliation contract is not configured" };
  }
}
