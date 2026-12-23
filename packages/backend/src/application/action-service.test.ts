import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  ActionExecutionRequest,
  ActionExecutionResult,
  TmsActionExecutor
} from "../integrations/tms/action-executor.js";
import { UnconfiguredTmsActionExecutor } from "../integrations/tms/action-executor.js";
import { MemoryConversationRepository } from "../persistence/memory-repository.js";
import { IdempotentActionService } from "./action-service.js";
import { NdrTmsSimulator } from "../integrations/tms/simulator.js";

class CountingExecutor implements TmsActionExecutor {
  calls = 0;
  reconciliations = 0;
  result: ActionExecutionResult = { status: "succeeded" };

  async execute(_request: ActionExecutionRequest): Promise<ActionExecutionResult> {
    this.calls += 1;
    return this.result;
  }

  async reconcile(): Promise<ActionExecutionResult> {
    this.reconciliations += 1;
    return { status: "succeeded", detail: "reconciled" };
  }
}

describe("IdempotentActionService", () => {
  it("claims a logical action once and never repeats a succeeded write", async () => {
    const executor = new CountingExecutor();
    const service = new IdempotentActionService(
      new MemoryConversationRepository(),
      executor
    );
    const request = {
      awb: "TEST-AWB",
      conversationId: "conversation-1",
      outcome: { type: "reattempt_scheduled" as const, confirmed: false }
    };

    expect(await service.execute(request)).toEqual({ status: "succeeded" });
    expect(await service.execute(request)).toEqual({ status: "succeeded" });
    expect(
      await service.execute({ ...request, conversationId: "a-duplicate-conversation" })
    ).toEqual({ status: "succeeded" });
    expect(executor.calls).toBe(1);
  });

  it("persists an unconfigured write as unknown without a success timeline event", async () => {
    const repository = new MemoryConversationRepository();
    const service = new IdempotentActionService(
      repository,
      new UnconfiguredTmsActionExecutor()
    );
    const request = {
      awb: "TEST-AWB",
      conversationId: "conversation-unknown",
      outcome: {
        type: "reattempt_scheduled" as const,
        confirmed: false,
        scheduledDate: "2026-12-23",
        slot: "morning" as const
      }
    };

    await expect(service.execute(request)).resolves.toMatchObject({
      status: "unknown"
    });
    const operation = await repository.getOperation(service.keyFor(request));
    expect(operation?.status).toBe("unknown");
    const timeline = await repository.getTimeline(request.awb);
    expect(timeline.map((event) => event.type)).toEqual([
      "shipment_action_unknown"
    ]);
  });

  it("reconciles a lost response after a simulator write without a duplicate schedule", async () => {
    const simulator = await NdrTmsSimulator.fromFile(
      fileURLToPath(new URL("../../../../fixtures/test/ndr-events.jsonl", import.meta.url)),
      {
        pageSize: 2,
        duplicateRequestRate: 1,
        loseNextWriteResponse: true
      }
    );
    const firstPage = await simulator.listNdrEvents();
    const awb = firstPage.items[0]?.awb;
    expect(awb).toBeDefined();
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());
    const today = new Date(
      `${parts.find((part) => part.type === "year")?.value}-${parts.find((part) => part.type === "month")?.value}-${parts.find((part) => part.type === "day")?.value}T00:00:00.000Z`
    );
    today.setUTCDate(today.getUTCDate() + 3);
    if (today.getUTCDay() === 0) today.setUTCDate(today.getUTCDate() + 1);
    const scheduledDate = today.toISOString().slice(0, 10);
    const repository = new MemoryConversationRepository();
    const service = new IdempotentActionService(repository, simulator);
    const request = {
      awb: awb ?? "",
      conversationId: "conversation-2",
      outcome: {
        type: "reattempt_scheduled" as const,
        confirmed: false,
        scheduledDate,
        slot: "morning" as const
      }
    };

    await expect(service.execute(request)).rejects.toThrow(
      "lost the write response after applying it"
    );
    expect(simulator.writesApplied).toBe(1);
    expect(simulator.writesReceived).toBe(2);
    expect(await service.execute(request)).toEqual({
      status: "unknown",
      detail: "TMS write outcome is unknown"
    });
    expect(await service.reconcile(service.keyFor(request))).toEqual({
      status: "succeeded",
      detail: "Simulator state updated",
      mode: "simulator"
    });
    expect(simulator.writesApplied).toBe(1);
    expect((await simulator.getNdrContext(awb ?? "", "")).shipment.awb).toBe(awb);
    expect(simulator.listShipments().find((item) => item.awb === awb)?.status)
      .toBe("reattempt_scheduled");
  });
});
