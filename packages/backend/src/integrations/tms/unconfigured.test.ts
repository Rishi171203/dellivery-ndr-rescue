import { describe, expect, it } from "vitest";
import {
  type TmsActionExecutor,
  UnconfiguredTmsActionExecutor
} from "./action-executor.js";
import {
  TmsIntegrationNotConfiguredError,
  type TmsClient,
  UnconfiguredTmsClient
} from "./client.js";

describe("unconfigured TMS adapters", () => {
  it("fails shipment lookup instead of returning fabricated shipment data", async () => {
    const adapter: TmsClient = new UnconfiguredTmsClient();
    await expect(
      adapter.getNdrContext("TEST-AWB", "unused")
    ).rejects.toBeInstanceOf(TmsIntegrationNotConfiguredError);
  });

  it("keeps writes and reconciliation unknown until a real adapter is configured", async () => {
    const adapter: TmsActionExecutor = new UnconfiguredTmsActionExecutor();
    const request = {
      awb: "TEST-AWB",
      conversationId: "conversation-id",
      outcome: {
        type: "reattempt_scheduled" as const,
        confirmed: false,
        scheduledDate: "2026-12-23",
        slot: "morning" as const
      },
      idempotencyKey: "stable-key"
    };

    await expect(adapter.execute(request)).resolves.toMatchObject({
      status: "unknown"
    });
    await expect(adapter.reconcile(request.idempotencyKey)).resolves.toMatchObject({
      status: "unknown"
    });
  });
});
