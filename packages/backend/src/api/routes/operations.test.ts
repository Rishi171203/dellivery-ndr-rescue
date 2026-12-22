import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { defaultBrandConfiguration } from "@dellivery/shared";
import { MemoryConversationRepository } from "../../persistence/memory-repository.js";
import { NdrTmsSimulator } from "../../integrations/tms/simulator.js";
import type { SimulatorFixtureRow } from "../../integrations/tms/simulator.js";

const operatorToken = "test-operator-token";
const fixture: SimulatorFixtureRow = {
  ndr_id: "ndr-1",
  awb: "SIM-001",
  brand: "Demo brand",
  reason_code: "CUSTOMER_NOT_REACHABLE",
  attempt_no: 1,
  attempted_at: "2026-03-16T00:00:00.000Z",
  payment_mode: "COD",
  cod_amount: 850,
  customer: { preferred_language: "en" },
  address: { line1: "Fixture address", city: "Bengaluru", pincode: "560001" },
  items: []
};

const apps: Awaited<ReturnType<typeof buildApp>>[] = [];

async function createApp(options: {
  repository?: MemoryConversationRepository;
  opsApiToken?: string;
  opsOperatorId?: string;
} = {}) {
  const simulator = new NdrTmsSimulator([fixture]);
  const app = await buildApp({
    repository: options.repository ?? new MemoryConversationRepository(),
    tmsClient: simulator,
    tmsActionExecutor: simulator,
    addressValidator: simulator,
    simulator,
    optOutRecorder: simulator,
    tmsMode: "simulator",
    opsApiToken: options.opsApiToken ?? operatorToken,
    opsOperatorId: options.opsOperatorId ?? "operator-1"
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("operations and customer demo routes", () => {
  it("authenticates ops requests and returns actual filtered simulator shipments", async () => {
    const app = await createApp();
    const unauthorized = await app.inject({
      method: "GET",
      url: "/api/ops/shipments"
    });
    expect(unauthorized.statusCode).toBe(401);

    const response = await app.inject({
      method: "GET",
      url: "/api/ops/shipments?search=SIM-001&reason=CUSTOMER_NOT_REACHABLE",
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      total: 1,
      shipments: [{ awb: "SIM-001", reason: "CUSTOMER_NOT_REACHABLE" }]
    });
  });

  it("deduplicates customer messages and exposes the confirmed action timeline", async () => {
    const app = await createApp();
    const start = await app.inject({
      method: "POST",
      url: "/api/customer/conversations",
      payload: { awb: fixture.awb }
    });
    expect(start.statusCode).toBe(200);
    const conversationId = start.json<{ conversation_id: string }>().conversation_id;
    const message = {
      text: "Tomorrow morning",
      message_id: "customer-message-1"
    };

    const first = await app.inject({
      method: "POST",
      url: `/api/customer/conversations/${conversationId}/messages`,
      payload: message
    });
    const duplicate = await app.inject({
      method: "POST",
      url: `/api/customer/conversations/${conversationId}/messages`,
      payload: message
    });
    expect(first.statusCode).toBe(200);
    expect(duplicate.json()).toEqual(first.json());

    const history = await app.inject({
      method: "GET",
      url: `/api/ops/conversations/${conversationId}`,
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(history.json().conversation.messages).toHaveLength(3);

    const timeline = await app.inject({
      method: "GET",
      url: `/api/ops/shipments/${fixture.awb}/timeline`,
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(timeline.json().events.map((event: { type: string }) => event.type))
      .toContain("shipment_action_succeeded");
  });

  it("suppresses automation after human takeover and enforces the recorded owner", async () => {
    const repository = new MemoryConversationRepository();
    const app = await createApp({ repository, opsOperatorId: "operator-1" });
    const start = await app.inject({
      method: "POST",
      url: "/api/customer/conversations",
      payload: { awb: fixture.awb }
    });
    const conversationId = start.json<{ conversation_id: string }>().conversation_id;
    const takeover = await app.inject({
      method: "POST",
      url: `/api/ops/conversations/${conversationId}/takeover`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {}
    });
    expect(takeover.statusCode).toBe(200);
    expect(takeover.json().takeover.operatorId).toBe("operator-1");

    const impersonationAttempt = await app.inject({
      method: "POST",
      url: `/api/ops/conversations/${conversationId}/resume`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { operator_id: "operator-2" }
    });
    expect(impersonationAttempt.statusCode).toBe(400);

    const message = await app.inject({
      method: "POST",
      url: `/api/customer/conversations/${conversationId}/messages`,
      payload: { text: "Can I reschedule?", message_id: "during-takeover" }
    });
    expect(message.json()).toEqual({ messages: [] });

    const otherOperatorApp = await createApp({
      repository,
      opsApiToken: "separate-test-operator-token",
      opsOperatorId: "operator-2"
    });
    const wrongOwner = await otherOperatorApp.inject({
      method: "POST",
      url: `/api/ops/conversations/${conversationId}/resume`,
      headers: { authorization: "Bearer separate-test-operator-token" },
      payload: {}
    });
    expect(wrongOwner.statusCode).toBe(403);

    const wrongOwnerReminder = await otherOperatorApp.inject({
      method: "POST",
      url: `/api/ops/conversations/${conversationId}/reminder`,
      headers: { authorization: "Bearer separate-test-operator-token" },
      payload: {}
    });
    expect(wrongOwnerReminder.statusCode).toBe(403);
  });

  it("keeps customer demo routes disabled without the simulator", async () => {
    const app = await buildApp({ tmsMode: "unconfigured" });
    apps.push(app);
    const response = await app.inject({
      method: "GET",
      url: "/api/customer/conversations/00000000-0000-4000-8000-000000000001"
    });
    expect(response.statusCode).toBe(503);
  });

  it("authenticates, validates, and persists brand configuration updates", async () => {
    const repository = new MemoryConversationRepository();
    const app = await createApp({ repository });
    const unauthorized = await app.inject({
      method: "GET",
      url: "/api/ops/brands/Acme/config"
    });
    expect(unauthorized.statusCode).toBe(401);
    const unauthorizedWrite = await app.inject({
      method: "PUT",
      url: "/api/ops/brands/Acme/config",
      payload: defaultBrandConfiguration("Acme")
    });
    expect(unauthorizedWrite.statusCode).toBe(401);

    const initial = await app.inject({
      method: "GET",
      url: "/api/ops/brands/Acme/config",
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().configuration).toMatchObject({
      brand: "Acme",
      displayName: "Acme",
      optOutPolicy: { permanentSuppression: true },
      addressPolicy: { requirePincode: true, requireServiceabilityCheck: true }
    });

    const updated = {
      ...defaultBrandConfiguration("Acme"),
      displayName: "Acme Express",
      allowedRecoveryActions: ["reattempt"] as const
    };
    const saved = await app.inject({
      method: "PUT",
      url: "/api/ops/brands/Acme/config",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: updated
    });
    expect(saved.statusCode).toBe(200);
    expect((await repository.getBrandConfiguration("Acme"))?.displayName)
      .toBe("Acme Express");
    const listed = await app.inject({
      method: "GET",
      url: "/api/ops/brands",
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(listed.json().configurations).toContainEqual(
      expect.objectContaining({ brand: "Acme", displayName: "Acme Express" })
    );
    const refreshed = await app.inject({
      method: "GET",
      url: "/api/ops/brands/Acme/config",
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(refreshed.json().configuration.displayName).toBe("Acme Express");

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/ops/brands/Acme/config",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        ...updated,
        addressPolicy: {
          requirePincode: false,
          requireServiceabilityCheck: true
        }
      }
    });
    expect(invalid.statusCode).toBe(400);

    const mismatch = await app.inject({
      method: "PUT",
      url: "/api/ops/brands/Other/config",
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: updated
    });
    expect(mismatch.statusCode).toBe(400);
  });

  it("lists authenticated conversation summaries without exposing stored message text", async () => {
    const app = await createApp();
    const unauthorized = await app.inject({
      method: "GET",
      url: "/api/ops/conversations"
    });
    expect(unauthorized.statusCode).toBe(401);

    const start = await app.inject({
      method: "POST",
      url: "/api/customer/conversations",
      payload: { awb: fixture.awb }
    });
    expect(start.statusCode).toBe(200);
    const conversationId = start.json<{ conversation_id: string }>().conversation_id;
    await app.inject({
      method: "POST",
      url: `/api/customer/conversations/${conversationId}/messages`,
      payload: { text: "Synthetic private message", message_id: "private-message" }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/ops/conversations",
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().conversations).toEqual([
      expect.objectContaining({
        id: conversationId,
        awb: fixture.awb,
        messageCount: 3
      })
    ]);
    expect(response.body).not.toContain("Synthetic private message");
    expect(response.json().conversations[0]).not.toHaveProperty("messages");
  });

  it("authenticates and atomically retries only retry-exhausted jobs and cancels pending jobs", async () => {
    const repository = new MemoryConversationRepository();
    const app = await createApp({ repository });
    const scheduledAt = "2026-12-22T12:00:00.000Z";
    const headers = { authorization: `Bearer ${operatorToken}` };
    const emptyJobs = await app.inject({
      method: "GET",
      url: "/api/ops/outreach/jobs",
      headers
    });
    expect(emptyJobs.json()).toEqual({ jobs: [] });
    const exhausted = await repository.enqueueOutreachJob({
      idempotencyKey: "initial:retry-exhausted",
      type: "initial_outreach",
      awb: fixture.awb,
      ndrEventId: "ndr-retry",
      scheduledAt
    }, scheduledAt);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const attemptAt = new Date(Date.parse(scheduledAt) + attempt * 1_000).toISOString();
      const [claimed] = await repository.claimDueOutreachJobs(attemptAt, 10_000, 1);
      expect(claimed?.id).toBe(exhausted.id);
      await repository.updateOutreachJob(exhausted.id, {
        status: attempt === 2 ? "failed" : "pending",
        at: attemptAt,
        ...(attempt === 2
          ? { lastError: "retry_exhausted" }
          : {
              nextAttemptAt: new Date(Date.parse(attemptAt) + 1_000).toISOString(),
              lastError: "delivery_failed"
            })
      });
    }
    const permanentFailure = await repository.enqueueOutreachJob({
      idempotencyKey: "initial:permanent-failure",
      type: "initial_outreach",
      awb: fixture.awb,
      ndrEventId: "ndr-permanent",
      scheduledAt,
      initialStatus: "failed",
      lastError: "shipment_not_found"
    }, scheduledAt);
    const pending = await repository.enqueueOutreachJob({
      idempotencyKey: "initial:pending",
      type: "initial_outreach",
      awb: fixture.awb,
      ndrEventId: "ndr-pending",
      scheduledAt: "2099-01-01T00:00:00.000Z"
    }, scheduledAt);

    const unauthorizedRetry = await app.inject({
      method: "POST",
      url: `/api/ops/outreach/jobs/${exhausted.id}/retry`,
      payload: {}
    });
    expect(unauthorizedRetry.statusCode).toBe(401);

    const retry = await app.inject({
      method: "POST",
      url: `/api/ops/outreach/jobs/${exhausted.id}/retry`,
      headers,
      payload: {}
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ status: "pending" });
    expect((await repository.getOutreachJob(exhausted.id))?.attemptCount).toBe(3);

    const duplicateRetry = await app.inject({
      method: "POST",
      url: `/api/ops/outreach/jobs/${exhausted.id}/retry`,
      headers,
      payload: {}
    });
    expect(duplicateRetry.statusCode).toBe(409);

    const permanentRetry = await app.inject({
      method: "POST",
      url: `/api/ops/outreach/jobs/${permanentFailure.id}/retry`,
      headers,
      payload: {}
    });
    expect(permanentRetry.statusCode).toBe(409);

    const cancel = await app.inject({
      method: "POST",
      url: `/api/ops/outreach/jobs/${pending.id}/cancel`,
      headers,
      payload: {}
    });
    expect(cancel.statusCode).toBe(200);
    const duplicateCancel = await app.inject({
      method: "POST",
      url: `/api/ops/outreach/jobs/${pending.id}/cancel`,
      headers,
      payload: {}
    });
    expect(duplicateCancel.statusCode).toBe(409);
    expect((await repository.listOutreachJobs()).map((job) => job.id))
      .toHaveLength(3);
    const storedJobs = await app.inject({
      method: "GET",
      url: "/api/ops/outreach/jobs",
      headers
    });
    expect(storedJobs.json().jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: exhausted.id, status: "pending", attemptCount: 3 }),
        expect.objectContaining({ id: permanentFailure.id, status: "failed" }),
        expect.objectContaining({ id: pending.id, status: "cancelled" })
      ])
    );
  });
});
