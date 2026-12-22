import { afterEach, describe, expect, it } from "vitest";
import type { NdrContext, TmsClient } from "../../integrations/tms/client.js";
import { TmsCredentialMismatchError } from "../../integrations/tms/client.js";
import { DelliveryReadClient } from "../../integrations/tms/dellivery-read-client.js";
import { MemoryConversationRepository } from "../../persistence/memory-repository.js";
import { buildApp } from "../app.js";

const tmsBaseUrl = "https://d2fx6o52qv8n2b.cloudfront.net";
const configuredTmsKey = "synthetic-server-side-key";

const context: NdrContext = {
  customerKey: "test-customer-key-hash",
  shipment: {
    awb: "TEST-AWB-001",
    brand: "Test",
    paymentMode: "COD",
    codAmount: 100,
    customer: { preferredLanguage: "en" },
    address: {},
    items: []
  },
  ndrEvent: {
    id: "test-ndr-1",
    awb: "TEST-AWB-001",
    reason: "CUSTOMER_NOT_REACHABLE",
    attemptNumber: 1,
    attemptedAt: "2026-03-16T00:00:00.000Z"
  }
};

class FixtureTmsClient implements TmsClient {
  receivedKey?: string;

  async getNdrContext(awb: string, apiKey: string): Promise<NdrContext> {
    this.receivedKey = apiKey;
    return {
      ...context,
      shipment: { ...context.shipment, awb },
      ndrEvent: { ...context.ndrEvent, awb }
    };
  }
}

describe("evaluation routes", () => {
  const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("preserves the create contract and processes messages", async () => {
    const repository = new MemoryConversationRepository();
    const tmsClient = new FixtureTmsClient();
    const app = await buildApp({ repository, tmsClient });
    apps.push(app);

    const created = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "TEST-AWB-001", tms_api_key: "test-only-key" }
    });
    expect(created.statusCode).toBe(200);
    const body = created.json();
    expect(Object.keys(body).sort()).toEqual(["conversation_id", "messages"]);
    expect(body.conversation_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(body.messages).toHaveLength(1);
    expect(Object.keys(body.messages[0]).sort()).toEqual(["text"]);
    expect(tmsClient.receivedKey).toBe("test-only-key");

    const stopped = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${body.conversation_id}/messages`,
      payload: { text: "STOP" }
    });
    expect(stopped.statusCode).toBe(200);
    expect(Object.keys(stopped.json()).sort()).toEqual(["messages"]);
    expect(stopped.json().messages).toHaveLength(1);

    const later = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${body.conversation_id}/messages`,
      payload: { text: "Please reschedule" }
    });
    expect(later.statusCode).toBe(200);
    expect(later.json()).toEqual({ messages: [] });
  });

  it("validates request bodies without logging or echoing secrets", async () => {
    const app = await buildApp();
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: {
        awb: "TEST",
        tms_api_key: "do-not-echo-this",
        extra: "not part of contract"
      }
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("do-not-echo-this");
  });

  it("returns an explicit failure when TMS is not configured", async () => {
    const app = await buildApp();
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "TEST-AWB-001", tms_api_key: "test-only-key" }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: "TMS integration is not configured"
    });
    expect(response.body).not.toContain("conversation_id");
  });

  it("rejects evaluator credentials that do not match the configured tenant", async () => {
    const app = await buildApp({
      tmsClient: {
        getNdrContext: async () => {
          throw new TmsCredentialMismatchError();
        }
      }
    });
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "TEST-AWB-001", tms_api_key: "request-only-key" }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "TMS credential rejected" });
    expect(response.body).not.toContain("request-only-key");
  });

  it("does not create a conversation when the real read adapter finds no matching AWB", async () => {
    const repository = new MemoryConversationRepository();
    const tmsClient = new DelliveryReadClient(configuredTmsKey, {
      baseUrl: tmsBaseUrl,
      fetch: async () => Response.json({
        data: [],
        page: 1,
        per_page: 50,
        total: 0,
        next_page: null
      })
    });
    const app = await buildApp({ repository, tmsClient });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "SYNTH-UNKNOWN-AWB", tms_api_key: configuredTmsKey }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Shipment not found" });
    expect(response.body).not.toContain("conversation_id");
    expect(await repository.list()).toHaveLength(0);
  });

  it.each(["timeout", "upstream failure"])(
    "does not create a fake conversation after a TMS %s",
    async (failure) => {
      const repository = new MemoryConversationRepository();
      const tmsClient = new DelliveryReadClient(configuredTmsKey, {
        baseUrl: tmsBaseUrl,
        fetch: async () => {
          if (failure === "timeout") throw new DOMException("synthetic timeout", "TimeoutError");
          return new Response(null, { status: 503 });
        },
        sleep: async () => undefined
      });
      const app = await buildApp({ repository, tmsClient });
      apps.push(app);

      const response = await app.inject({
        method: "POST",
        url: "/api/eval/conversations",
        payload: { awb: "SYNTH-AWB-001", tms_api_key: configuredTmsKey }
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({
        error: "Unable to retrieve shipment context"
      });
      expect(response.body).not.toContain("conversation_id");
      expect(response.body).not.toContain("synthetic timeout");
      expect(await repository.list()).toHaveLength(0);
    }
  );

  it("maps a failed upstream lookup without echoing provider error details", async () => {
    const app = await buildApp({
      tmsClient: {
        getNdrContext: async () => {
          throw new Error("sensitive provider response");
        }
      }
    });
    apps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "TEST-AWB-001", tms_api_key: "test-only-key" }
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      error: "Unable to retrieve shipment context"
    });
    expect(response.body).not.toContain("sensitive provider response");
  });
});
