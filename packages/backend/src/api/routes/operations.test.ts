import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { defaultBrandConfiguration } from "@dellivery/shared";
import { nextReattemptDate } from "../../domain/validation.js";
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
    opsNdrContextClient: { getOpsNdrContext: awb => simulator.getNdrContext(awb, "") },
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
      text: "Please reschedule for " + nextReattemptDate(new Date()) + " morning",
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

describe("Ops conversation start", () => {
  it("starts and reuses the shipment conversation", async () => {
    const app = await createApp();
    const start = () => app.inject({
      method: "POST", url: "/api/ops/shipments/SIM-001/conversation",
      headers: { authorization: `Bearer ${operatorToken}` }, payload: {}
    });
    const first = await start();
    expect(first.statusCode).toBe(200);
    const id = first.json<{ conversation_id: string }>().conversation_id;
    const second = await start();
    expect(second.json()).toMatchObject({ conversation_id: id, messages: [] });
    const list = await app.inject({
      url: "/api/ops/conversations", headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(list.json<{ conversations: unknown[] }>().conversations).toHaveLength(1);
  });

  it("rejects missing shipments and invalid AWBs", async () => {
    const app = await createApp();
    const headers = { authorization: `Bearer ${operatorToken}` };
    expect((await app.inject({ method: "POST", url: "/api/ops/shipments/MISSING/conversation", headers })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/ops/shipments/bad%20awb/conversation", headers })).statusCode).toBe(400);
  });

  it("rejects non-open shipments", async () => {
    const app = await buildApp({
      opsApiToken: operatorToken,
      opsShipmentFeed: { listOpsShipments: async () => ({ items: [{
        awb: "CLOSED", brand: "Demo", reason: "UNKNOWN", attemptedAt: "2026-03-16T00:00:00.000Z",
        attemptNumber: 1, paymentMode: "COD", codAmount: 0, status: "rto", shipmentStatus: "rto", language: "en"
      }] }) }
    });
    apps.push(app);
    const result = await app.inject({
      method: "POST", url: "/api/ops/shipments/CLOSED/conversation",
      headers: { authorization: `Bearer ${operatorToken}` }
    });
    expect(result.statusCode).toBe(409);
  });
});

it("creates one persisted conversation and timeline under simultaneous starts", async () => {
  const repository = new MemoryConversationRepository();
  const app = await createApp({ repository });
  const start = () => app.inject({
    method: "POST", url: "/api/ops/shipments/SIM-001/conversation",
    headers: { authorization: `Bearer ${operatorToken}` }, payload: {}
  });
  const responses = await Promise.all(Array.from({ length: 12 }, start));
  expect(responses.every(response => response.statusCode === 200)).toBe(true);
  const ids = responses.map(response => response.json<{ conversation_id: string }>().conversation_id);
  expect(new Set(ids).size).toBe(1);
  const conversations = await repository.list();
  expect(conversations).toHaveLength(1);
  expect(conversations[0]?.messages.length).toBeGreaterThan(0);
  expect(await repository.getTimeline("SIM-001")).toHaveLength(1);
  const repeated = await start();
  expect(repeated.json()).toMatchObject({ conversation_id: ids[0], messages: [] });
});

it("keeps separate conversations for different NDR events on one AWB", async () => {
  const repository = new MemoryConversationRepository();
  const simulator = new NdrTmsSimulator([fixture]);
  let eventId = "first";
  const app = await buildApp({
    repository, simulator, tmsClient: simulator,
    opsNdrContextClient: {
      getOpsNdrContext: async awb => {
        const context = await simulator.getNdrContext(awb, "");
        return { ...context, ndrEvent: { ...context.ndrEvent, id: eventId } };
      }
    },
    tmsMode: "simulator", opsApiToken: operatorToken
  });
  apps.push(app);
  const start = () => app.inject({
    method: "POST", url: "/api/ops/shipments/SIM-001/conversation",
    headers: { authorization: `Bearer ${operatorToken}` }, payload: {}
  });
  const first = await start();
  eventId = "second";
  const second = await start();
  expect(first.statusCode).toBe(200);
  expect(second.statusCode).toBe(200);
  expect(first.json().conversation_id).not.toBe(second.json().conversation_id);
  expect(await repository.list()).toHaveLength(2);
  expect(await repository.getTimeline("SIM-001")).toHaveLength(2);
});

it("runs real-mode customer demos exclusively through the separate simulator", async () => {
  const demoSimulator = new NdrTmsSimulator([fixture]);
  let liveWrites = 0;
  const app = await buildApp({
    tmsMode: "real",
    opsApiToken: operatorToken,
    demoSimulator,
    tmsClient: { getNdrContext: async () => { throw new Error("Live lookup must not run"); } },
    tmsActionExecutor: { execute: async () => { liveWrites++; throw new Error("Live write must not run"); }, reconcile: async () => { liveWrites++; throw new Error("Live reconciliation must not run"); } }
  });
  try {
    const list = await app.inject({ method: "GET", url: "/api/customer/demo-shipments" });
    expect(list.json().shipments).toEqual([{ awb: fixture.awb, reason: "CUSTOMER_NOT_REACHABLE" }]);
    const start = await app.inject({ method: "POST", url: "/api/customer/conversations", payload: { awb: fixture.awb } });
    expect(start.statusCode).toBe(200);
    const id = start.json().conversation_id as string;
    const headers = { authorization: "Bearer " + operatorToken };
    const takeover = await app.inject({ method: "POST", url: "/api/ops/conversations/" + id + "/takeover", headers, payload: {} });
    expect(takeover.statusCode).toBe(200);
    const resume = await app.inject({ method: "POST", url: "/api/ops/conversations/" + id + "/resume", headers, payload: {} });
    expect(resume.statusCode).toBe(200);
    const message = await app.inject({ method: "POST", url: `/api/customer/conversations/${id}/messages`,
      payload: { text: "Please reschedule for " + nextReattemptDate(new Date()) + " morning", message_id: "demo-1" } });
    expect(message.statusCode).toBe(200);
    expect(message.json().messages[0].text).toContain("Simulator:");
    expect(demoSimulator.writesApplied).toBe(1);
    expect(liveWrites).toBe(0);
    const detail = await app.inject({ method: "GET", url: `/api/customer/conversations/${id}` });
    expect(detail.statusCode).toBe(200);
    const unknown = await app.inject({ method: "POST", url: "/api/customer/conversations", payload: { awb: "NOT-A-DEMO-AWB" } });
    expect(unknown.statusCode).toBe(404);
  } finally { await app.close(); }
});

describe("real mode demo operator actions", () => {
  async function setup() {
    const repository = new MemoryConversationRepository();
    const demoSimulator = new NdrTmsSimulator([fixture]);
    let liveCalls = 0;
    const fail = async (): Promise<never> => { liveCalls++; throw new Error("Unexpected live call"); };
    const app = await buildApp({ repository, demoSimulator, tmsMode: "real", opsApiToken: operatorToken,
      tmsClient: { getNdrContext: fail }, tmsActionExecutor: { execute: fail, reconcile: fail } });
    const headers = { authorization: "Bearer " + operatorToken };
    const start = await app.inject({ method: "POST", url: "/api/customer/conversations", payload: { awb: fixture.awb } });
    expect(start.statusCode).toBe(200);
    const id = start.json().conversation_id as string;
    const action = (name: string, payload: object = {}) => app.inject({ method: "POST", url: "/api/ops/conversations/" + id + "/" + name, headers, payload });
    expect((await action("takeover")).statusCode).toBe(200);
    return { app, repository, demoSimulator, id, action, liveCalls: () => liveCalls };
  }
  it("persists operator replies in the demo", async () => {
    const t = await setup();
    try {
      expect((await t.action("messages", { text: "Synthetic operator reply" })).statusCode).toBe(200);
      const detail = await t.app.inject({ method: "GET", url: "/api/customer/conversations/" + t.id });
      expect(detail.json().conversation.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Synthetic operator reply" })]));
      expect((await t.repository.get(t.id))?.messages.some(m => m.text === "Synthetic operator reply")).toBe(true);
      expect(t.liveCalls()).toBe(0);
    } finally { await t.app.close(); }
  });
  it("closes a demo conversation", async () => {
    const t = await setup();
    try {
      expect((await t.action("close")).statusCode).toBe(200);
      expect((await t.repository.get(t.id))?.state).toBe("closed");
      expect(t.liveCalls()).toBe(0);
    } finally { await t.app.close(); }
  });
  it("reviews a pending outcome with the demo executor", async () => {
    const t = await setup();
    try {
      const current = await t.repository.get(t.id);
      if (!current) throw new Error("Missing demo conversation");
      await t.repository.save({ ...current, outcome: { type: "reattempt_scheduled", confirmed: false, scheduledDate: nextReattemptDate(new Date()), slot: "morning" } }, current.version);
      expect((await t.action("review", { decision: "approve" })).statusCode).toBe(200);
      expect(t.demoSimulator.writesApplied).toBe(1);
      expect(t.liveCalls()).toBe(0);
    } finally { await t.app.close(); }
  });
  it("rejects unknown customer conversation IDs", async () => {
    const t = await setup();
    try {
      const id = "00000000-0000-4000-8000-000000000001";
      expect((await t.app.inject({ method: "GET", url: "/api/customer/conversations/" + id })).statusCode).toBe(404);
      expect((await t.app.inject({ method: "POST", url: "/api/customer/conversations/" + id + "/messages", payload: { text: "Hello", message_id: "unknown" } })).statusCode).toBe(404);
      expect(t.liveCalls()).toBe(0);
    } finally { await t.app.close(); }
  });
});
