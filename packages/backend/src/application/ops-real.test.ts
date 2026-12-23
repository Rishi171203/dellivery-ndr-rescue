import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpsShipment } from "@dellivery/shared";
import { buildApp } from "../api/app.js";
import type { OpsShipmentFeedClient } from "../integrations/tms/client.js";
import { DelliveryReadClient } from "../integrations/tms/dellivery-read-client.js";

const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
const shipment = (awb: string, attemptedAt = "2026-12-22T08:00:00.000Z"): OpsShipment => ({
  awb, brand: "Synthetic", reason: "ADDRESS_ISSUE", attemptedAt,
  attemptNumber: 1, paymentMode: "COD", codAmount: 100,
  status: "ndr_open", shipmentStatus: "ndr_open", language: "hi"
});
async function appFor(feed: OpsShipmentFeedClient) {
  const app = await buildApp({ tmsMode: "real", opsShipmentFeed: feed });
  apps.push(app);
  return app;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

describe("real read-only operations shipments", () => {
  it("maps the actual read contract, follows pages, deduplicates and filters before pagination", async () => {
    const requests: string[] = [];
    const record = (awb: string, date: string, id: string) => ({
      ndr_id: id, awb, brand: "Synthetic", reason_code: "ADDRESS_ISSUE",
      attempt_no: 1, attempted_at: date, payment_mode: "COD", cod_amount: 100,
      customer: { phone: "0000000000", preferred_language: "Hindi" },
      address: {}, items: []
    });
    const feed = new DelliveryReadClient("synthetic-test-key", {
      baseUrl: "https://d2fx6o52qv8n2b.cloudfront.net",
      fetch: async (input) => {
        const url = new URL(input.toString());
        requests.push(url.searchParams.get("page") ?? "");
        const page = Number(url.searchParams.get("page"));
        return Response.json({
          page, per_page: 50, total: 51, next_page: page === 1 ? 2 : null,
          data: page === 1
            ? Array.from({ length: 50 }, (_, i) => record(i === 0 ? "A" : i === 1 ? "B" : "B", "2026-12-21T08:00:00Z", String(i + 1)))
            : [record("A", "2026-12-23T08:00:00Z", "51")]
        });
      }
    });
    const app = await appFor(feed);
    const result = await app.inject("/api/ops/shipments?language=hi&reason=ADDRESS_ISSUE&page=2&page_size=1");
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ total: 2, shipments: [{ awb: "B", language: "hi", status: "ndr_open" }] });
    const first = await app.inject("/api/ops/shipments?search=a");
    expect(first.json()).toMatchObject({ total: 1, shipments: [{ awb: "A", attemptedAt: "2026-12-23T08:00:00.000Z" }] });
    expect((await app.inject("/api/ops/metrics")).json()).toMatchObject({
      metrics: { totalShipments: 2, openNdr: 2, simulator: false }
    });
    expect(requests).toEqual(["1", "2"]);
  });

  it("returns an empty successful list and zero metrics for an empty feed", async () => {
    const app = await appFor({ listOpsShipments: async () => ({ items: [] }) });
    expect((await app.inject("/api/ops/shipments")).json()).toEqual({ shipments: [], total: 0 });
    expect((await app.inject("/api/ops/metrics")).json()).toMatchObject({ metrics: { totalShipments: 0 } });
  });

  it("propagates partial failures and retries the full feed on the next request", async () => {
    let fail = true;
    const load = vi.fn(async (cursor?: string) => {
      if (!cursor) return { items: [shipment("A")], nextCursor: "2" };
      if (fail) throw new Error("upstream unavailable");
      return { items: [shipment("B")] };
    });
    const clock = vi.spyOn(Date, "now");
    let time = 1_000_000;
    clock.mockImplementation(() => time);
    try {
      const app = await appFor({ listOpsShipments: load });
      expect((await app.inject("/api/ops/shipments")).statusCode).toBe(500);
      fail = false;
      const blocked = await Promise.all([
        app.inject("/api/ops/shipments"), app.inject("/api/ops/metrics")
      ]);
      expect(blocked.map(response => response.statusCode)).toEqual([503, 503]);
      expect(load).toHaveBeenCalledTimes(2);
      time += 29_999;
      expect((await app.inject("/api/ops/shipments")).statusCode).toBe(503);
      expect(load).toHaveBeenCalledTimes(2);
      time += 1;
      expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({ total: 2 });
      expect(load).toHaveBeenCalledTimes(4);
    } finally { clock.mockRestore(); }
  });

  it("rejects repeated cursors without returning partial results", async () => {
    const app = await appFor({ listOpsShipments: async () => ({ items: [shipment("A")], nextCursor: "2" }) });
    expect((await app.inject("/api/ops/shipments")).statusCode).toBe(500);
  });
});

it("finds an exact shipment beyond the first page of search matches", async () => {
  const app = await appFor({
    listOpsShipments: async () => ({
      items: [...Array.from({ length: 101 }, (_, i) => shipment(`MATCH-${i}`)), shipment("MATCH")]
    })
  });
  const result = await app.inject("/api/ops/shipments/MATCH");
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ shipment: { awb: "MATCH" } });
});
describe("feed integrity and bounded loading", () => {
  it("rejects conflicting IDs across pages and changing totals", async () => {
    for (const conflict of ["id", "total"]) {
      const app = await appFor({
        listOpsShipments: async cursor => cursor
          ? { items: [shipment("B")], total: conflict === "total" ? 3 : 2,
              fingerprints: [{ id: "same", digest: conflict === "id" ? "changed" : "original" }] }
          : { items: [shipment("A")], nextCursor: "2", total: 2,
              fingerprints: [{ id: "same", digest: "original" }] }
      });
      expect((await app.inject("/api/ops/shipments")).statusCode).toBe(500);
    }
  });

  it("returns temporary unavailable while a complete snapshot loads, then serves it", async () => {
    let finish!: (value: { items: OpsShipment[] }) => void;
    const load = vi.fn(() => new Promise<{ items: OpsShipment[] }>(resolve => { finish = resolve; }));
    const app = await appFor({ listOpsShipments: load });
    const waiting = await app.inject("/api/ops/shipments");
    expect(waiting.statusCode).toBe(503);
    finish({ items: [shipment("A")] });
    await new Promise(resolve => setImmediate(resolve));
    expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({ total: 1 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid upstream page progression and incomplete pages", async () => {
    for (const next of [3, null]) {
      const feed = new DelliveryReadClient("synthetic-test-key", {
        baseUrl: "https://d2fx6o52qv8n2b.cloudfront.net",
        fetch: async () => Response.json({ data: [], page: 1, per_page: 50, total: 51, next_page: next })
      });
      const app = await appFor(feed);
      expect((await app.inject("/api/ops/shipments")).statusCode).toBe(500);
    }
  });
});

it("serves the last complete 40-page snapshot during a single refresh and retains it on failure", async () => {
  const clock = vi.spyOn(Date, "now");
  let time = 1_000_000;
  clock.mockImplementation(() => time);
  let refresh = false;
  let rejectRefresh!: (error: Error) => void;
  const load = vi.fn(async (cursor?: string) => {
    if (refresh) return new Promise<never>((_, reject) => { rejectRefresh = reject; });
    const page = Number(cursor ?? 1);
    return { items: [shipment(String(page))], ...(page < 40 ? { nextCursor: String(page + 1) } : {}) };
  });
  try {
    const app = await appFor({ listOpsShipments: load });
    expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({ total: 40 });
    expect(load).toHaveBeenCalledTimes(40);
    time += 300_001;
    refresh = true;
    const results = await Promise.all([
      app.inject("/api/ops/shipments"), app.inject("/api/ops/metrics")
    ]);
    expect(results.map(result => result.statusCode)).toEqual([200, 200]);
    expect(load).toHaveBeenCalledTimes(41);
    rejectRefresh(new Error("unavailable"));
    await new Promise(resolve => setImmediate(resolve));
    expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({ total: 40 });
    expect(load).toHaveBeenCalledTimes(41);
  } finally { clock.mockRestore(); }
});

it("publishes a refreshed snapshot only after all pages complete", async () => {
  const clock = vi.spyOn(Date, "now");
  let time = 1_000_000;
  clock.mockImplementation(() => time);
  let refreshing = false;
  let finish!: () => void;
  const load = vi.fn(async (cursor?: string) => {
    if (!refreshing) return { items: [shipment("OLD")] };
    if (!cursor) return { items: [shipment("NEW-1")], nextCursor: "2" };
    await new Promise<void>(resolve => { finish = resolve; });
    return { items: [shipment("NEW-2")] };
  });
  try {
    const app = await appFor({ listOpsShipments: load });
    expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({
      total: 1, shipments: [{ awb: "OLD" }]
    });
    time += 300_001;
    refreshing = true;
    expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({
      total: 1, shipments: [{ awb: "OLD" }]
    });
    expect((await app.inject("/api/ops/metrics")).json()).toMatchObject({ metrics: { totalShipments: 1 } });
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect((await app.inject("/api/ops/shipments")).json()).toMatchObject({
      total: 2, shipments: [{ awb: "NEW-1" }, { awb: "NEW-2" }]
    });
    expect(load).toHaveBeenCalledTimes(3);
  } finally { clock.mockRestore(); }
});
