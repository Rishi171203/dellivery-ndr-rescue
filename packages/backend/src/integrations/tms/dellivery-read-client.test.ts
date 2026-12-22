import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConversationService } from "../../application/conversation-service.js";
import { MemoryConversationRepository } from "../../persistence/memory-repository.js";
import { DelliveryReadClient, TmsResponseValidationError } from "./dellivery-read-client.js";
import { TmsCredentialMismatchError } from "./client.js";

const baseUrl = "https://d2fx6o52qv8n2b.cloudfront.net";
const apiKey = "synthetic-tenant-key-for-tests";

function record(id = "ndr-synthetic-001", awb = "SYNTH-AWB-001") {
  return {
    ndr_id: id,
    awb,
    brand: "Synthetic Brand",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: null,
    attempt_no: 2,
    attempted_at: "2026-12-22T08:30:00+05:30",
    payment_mode: "COD",
    cod_amount: 850,
    customer: {
      name: "Synthetic Customer",
      phone: "0000000000",
      preferred_language: "Hinglish"
    },
    address: {
      line1: "Synthetic Road",
      city: "Synthetic City",
      pincode: "000000"
    },
    items: [{ sku: "SYNTH-SKU", name: "Synthetic Item", qty: 2 }]
  };
}

function pageResponse(
  data: unknown[],
  page: number,
  nextPage: number | null,
  total = data.length
): Response {
  return Response.json({
    data,
    page,
    per_page: 50,
    total,
    next_page: nextPage
  });
}

function client(
  fetchImplementation: typeof fetch,
  options: {
    apiKey?: string;
    requestsPerMinute?: number;
    timeoutMs?: number;
    now?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {}
): DelliveryReadClient {
  return new DelliveryReadClient(options.apiKey ?? apiKey, {
    baseUrl,
    fetch: fetchImplementation,
    ...(options.requestsPerMinute === undefined
      ? {}
      : { requestsPerMinute: options.requestsPerMinute }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    random: () => 0
  });
}

describe("Dellivery read-only TMS client", () => {
  it("maps the verified NDR record and authenticates only with the configured tenant key", async () => {
    let requestUrl: URL | undefined;
    let authorization: string | undefined;
    const adapter = client(async (input, init) => {
      requestUrl = new URL(input.toString());
      authorization = new Headers(init?.headers).get("authorization") ?? undefined;
      return pageResponse([record()], 1, null, 1);
    });

    const context = await adapter.getNdrContext("SYNTH-AWB-001", apiKey);

    expect(requestUrl?.pathname).toBe("/v1/ndr");
    expect(requestUrl?.searchParams.get("status")).toBe("open");
    expect(requestUrl?.searchParams.get("page")).toBe("1");
    expect(requestUrl?.searchParams.get("per_page")).toBe("50");
    expect(requestUrl?.searchParams.get("awb")).toBe("SYNTH-AWB-001");
    expect(authorization).toBe(`Bearer ${apiKey}`);
    expect(context).toMatchObject({
      tenantScopeId: createHash("sha256").update(apiKey).digest("hex"),
      shipment: {
        awb: "SYNTH-AWB-001",
        brand: "Synthetic Brand",
        paymentMode: "COD",
        codAmount: 850,
        customer: {
          phone: "0000000000",
          preferredLanguage: "hinglish"
        },
        address: {
          line1: "Synthetic Road",
          city: "Synthetic City",
          pincode: "000000"
        },
        items: [{ sku: "SYNTH-SKU", name: "Synthetic Item", quantity: 2 }]
      },
      ndrEvent: {
        id: "ndr-synthetic-001",
        reason: "CUSTOMER_NOT_REACHABLE",
        attemptNumber: 2,
        attemptedAt: "2026-12-22T03:00:00.000Z"
      }
    });
    expect(context.customerKey).not.toContain("0000000000");
    expect(context.customerKey).toBe(
      createHash("sha256")
        .update(`${createHash("sha256").update(apiKey).digest("hex")}:0000000000`)
        .digest("hex")
    );
  });

  it("uses the configured server credential for feed requests without accepting a feed key", async () => {
    let authorization: string | null = null;
    const adapter = client(async (_input, init) => {
      authorization = new Headers(init?.headers).get("authorization");
      return pageResponse([record()], 1, null, 1);
    });

    await adapter.listNdrEvents();

    expect(authorization).toBe(`Bearer ${apiKey}`);
  });

  it("rejects a request key from another tenant before making an upstream request", async () => {
    let fetches = 0;
    const adapter = client(async () => {
      fetches += 1;
      return pageResponse([record()], 1, null, 1);
    });

    await expect(adapter.getNdrContext("SYNTH-AWB-001", "different-tenant-key"))
      .rejects.toBeInstanceOf(TmsCredentialMismatchError);
    expect(fetches).toBe(0);
  });

  it("fails safely on TMS authentication errors without exposing credentials or response bodies", async () => {
    let attempts = 0;
    const adapter = client(async () => {
      attempts += 1;
      return new Response("sensitive upstream diagnostic", { status: 401 });
    });

    let caught: unknown;
    try {
      await adapter.listNdrEvents();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ statusCode: 401, message: "TMS request failed" });
    expect((caught as Error).message).not.toContain(apiKey);
    expect((caught as Error).message).not.toContain("sensitive upstream diagnostic");
    expect(attempts).toBe(1);
  });

  it("scopes stable conversation IDs by the configured tenant credential", async () => {
    const fetchRecord = async () => pageResponse([record()], 1, null, 1);
    const firstClient = client(fetchRecord, { apiKey: "synthetic-tenant-one" });
    const secondClient = client(fetchRecord, { apiKey: "synthetic-tenant-two" });
    const repository = new MemoryConversationRepository();
    const first = await new ConversationService(repository, firstClient)
      .create("SYNTH-AWB-001", "synthetic-tenant-one");
    const second = await new ConversationService(repository, secondClient)
      .create("SYNTH-AWB-001", "synthetic-tenant-two");

    expect(first.conversation_id).not.toBe(second.conversation_id);
    expect(await repository.list()).toHaveLength(2);
  });

  it("follows all pages and deduplicates overlapping NDR records by ndr_id", async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) =>
      record(`ndr-synthetic-${index + 1}`, `SYNTH-AWB-${index + 1}`)
    );
    const repeated = firstPage[49]!;
    const final = record("ndr-synthetic-51", "SYNTH-AWB-51");
    const adapter = client(async (input) => {
      const requestedPage = Number(new URL(input.toString()).searchParams.get("page"));
      return requestedPage === 1
        ? pageResponse(firstPage, 1, 2, 51)
        : pageResponse([repeated, final], 2, null, 51);
    });

    const events = await adapter.listAllNdrEvents();

    expect(events).toHaveLength(51);
    expect(new Set(events.map((event) => event.id)).size).toBe(51);
  });

  it("does not return partial feed data if a later page fails", async () => {
    let secondPageAttempts = 0;
    const adapter = client(async (input) => {
      const requestedPage = Number(new URL(input.toString()).searchParams.get("page"));
      if (requestedPage === 1) return pageResponse([record()], 1, 2, 51);
      secondPageAttempts += 1;
      return new Response(null, { status: 503 });
    }, { sleep: async () => undefined });

    await expect(adapter.listAllNdrEvents()).rejects.toMatchObject({ statusCode: 503 });
    expect(secondPageAttempts).toBe(5);
  });

  it("rejects malformed or contradictory response shapes without exposing response bodies", async () => {
    const malformed = client(async () =>
      Response.json({ data: [record()], page: 1, per_page: 50, total: 1 })
    );
    await expect(malformed.listAllNdrEvents())
      .rejects.toBeInstanceOf(TmsResponseValidationError);

    const mismatchedPage = client(async () =>
      pageResponse([record()], 2, null, 1)
    );
    await expect(mismatchedPage.listNdrEvents())
      .rejects.toBeInstanceOf(TmsResponseValidationError);

    const conflictingDuplicate = client(async () => {
      const conflicting = { ...record(), brand: "Different synthetic brand" };
      return pageResponse([record(), conflicting], 1, null, 2);
    });
    await expect(conflictingDuplicate.listAllNdrEvents())
      .rejects.toBeInstanceOf(TmsResponseValidationError);
  });

  it("uses Retry-After for 429 and retries bounded transient 5xx responses", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const limited = client(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
      }
      return pageResponse([record()], 1, null, 1);
    }, {
      sleep: async (milliseconds) => { waits.push(milliseconds); }
    });
    await limited.listNdrEvents();
    expect(attempts).toBe(2);
    expect(waits).toEqual([2_000]);

    attempts = 0;
    const transient = client(async () => {
      attempts += 1;
      return attempts < 3
        ? new Response(null, { status: 503 })
        : pageResponse([record()], 1, null, 1);
    }, { sleep: async () => undefined });
    await transient.listNdrEvents();
    expect(attempts).toBe(3);
  });

  it("enforces its request rate and bounds timeouts without leaking fetch errors", async () => {
    let clock = 0;
    const waits: number[] = [];
    let calls = 0;
    const limited = client(async () => {
      calls += 1;
      return pageResponse([record()], calls, calls === 1 ? 2 : null, 2);
    }, {
      requestsPerMinute: 1,
      now: () => clock,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
        clock += milliseconds;
      }
    });
    await limited.listAllNdrEvents();
    expect(waits).toEqual([60_000]);

    calls = 0;
    const timeout = client(async () => {
      calls += 1;
      throw new DOMException("synthetic transport detail", "TimeoutError");
    }, { timeoutMs: 1, sleep: async () => undefined });
    await expect(timeout.listNdrEvents()).rejects.toMatchObject({
      statusCode: 408,
      message: "TMS request timed out"
    });
    expect(calls).toBe(5);
  });
});
