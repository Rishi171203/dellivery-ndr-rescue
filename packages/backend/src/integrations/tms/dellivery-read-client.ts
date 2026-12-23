
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { DeliveryFailureReason, NdrEvent, OpsShipment } from "@dellivery/shared";
import { classifyNdrReason } from "../../domain/ndr-classifier.js";
import type {
  NdrContext,
  NdrFeedClient,
  OpsNdrContextClient,
  OpsShipmentFeedClient,
  OpsShipmentPage,
  TmsClient,
  TmsPage
} from "./client.js";
import { TmsCredentialMismatchError } from "./client.js";
import {
  SlidingWindowRateLimiter,
  TmsRequestError,
  createTmsTimeoutSignal,
  retryTmsRequest
} from "./request-policy.js";

const PAGE_SIZE = 50;
const MAX_PAGES_PER_LOOKUP = 1_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const nullableText = z.string().nullable().optional();

const NdrRecordSchema = z.object({
  ndr_id: z.string().trim().min(1),
  awb: z.string().trim().min(1),
  brand: z.string().trim().min(1),
  reason_code: z.string().trim().min(1),
  courier_remark: nullableText,
  attempt_no: z.number().int().positive(),
  attempted_at: z.string().min(1),
  payment_mode: z.string().trim().min(1),
  cod_amount: z.number().finite().nonnegative(),
  customer: z.object({
    name: nullableText,
    phone: z.string().trim().min(1),
    preferred_language: nullableText
  }),
  address: z.object({
    line1: nullableText,
    city: nullableText,
    pincode: nullableText
  }),
  items: z.array(z.object({
    sku: z.string(),
    name: z.string(),
    qty: z.number().int().nonnegative()
  }))
});

const NdrPageSchema = z.object({
  data: z.array(NdrRecordSchema),
  page: z.number().int().positive(),
  per_page: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  next_page: z.number().int().positive().nullable()
});

type NdrRecord = z.infer<typeof NdrRecordSchema>;
type NdrPage = z.infer<typeof NdrPageSchema>;

export interface DelliveryReadClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  requestsPerMinute?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}

export class TmsResponseValidationError extends Error {
  constructor() {
    super("TMS response did not match the verified NDR contract");
    this.name = "TmsResponseValidationError";
  }
}

export class DelliveryReadClient implements
  TmsClient,
  OpsNdrContextClient,
  NdrFeedClient,
  OpsShipmentFeedClient {
  private readonly baseUrl: URL;
  private readonly credentialScope: string;
  private readonly tenantScopeId: string;
  private readonly fetchImplementation: typeof globalThis.fetch;
  private readonly requestsPerMinute: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly random: () => number;
  private readonly rateLimiter: SlidingWindowRateLimiter;

  constructor(private readonly apiKey: string, options: Omit<DelliveryReadClientOptions, "apiKey">) {
    this.baseUrl = validateBaseUrl(options.baseUrl);
    if (!apiKey || apiKey !== apiKey.trim() || /^Bearer\s/i.test(apiKey)) {
      throw new Error("TMS_API_KEY must contain the raw, non-empty API key");
    }
    this.tenantScopeId = createHash("sha256").update(apiKey).digest("hex");
    this.credentialScope = this.tenantScopeId;
    this.fetchImplementation = options.fetch ?? globalThis.fetch;
    this.requestsPerMinute = options.requestsPerMinute ?? 30;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.random = options.random ?? Math.random;

    if (!Number.isInteger(this.requestsPerMinute) ||
      this.requestsPerMinute < 1 ||
      this.requestsPerMinute > 30) {
      throw new Error("TMS request rate must be between 1 and 30 per minute");
    }
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("TMS request timeout must be a positive integer");
    }

    this.rateLimiter = new SlidingWindowRateLimiter(
      this.requestsPerMinute,
      60_000,
      this.now,
      this.sleep
    );
  }

  async getNdrContext(awb: string, evaluatorApiKey: string): Promise<NdrContext> {
    if (!sameSecret(evaluatorApiKey, this.apiKey)) {
      throw new TmsCredentialMismatchError();
    }

    const records = await this.fetchAllRecords(awb);
    if (records.length === 0) throw new TmsRequestError(404, "NDR record not found");
    if (records.length !== 1) throw new TmsResponseValidationError();

    return this.toContext(records[0]!);
  }

  /**
   * Internal server-side lookup for authenticated Ops workflows.
   * Uses this client's configured credential; never accepts credentials
   * from an HTTP request or frontend.
   */
  async getOpsNdrContext(awb: string): Promise<NdrContext> {
    const records = await this.fetchAllRecords(awb);
    if (records.length === 0) throw new TmsRequestError(404, "NDR record not found");
    if (records.length !== 1) throw new TmsResponseValidationError();

    return this.toContext(records[0]!);
  }

  async listNdrEvents(cursor?: string, signal?: AbortSignal): Promise<TmsPage<NdrEvent>> {
    const pageNumber = cursor === undefined ? 1 : Number(cursor);
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
      throw new Error("NDR feed page cursor is invalid");
    }

    const page = await this.fetchPage(pageNumber, undefined, signal);
    const records = deduplicateRecords(page.data);

    return {
      items: records.map((record) => this.toEvent(record)),
      ...(page.next_page === null ? {} : { nextCursor: String(page.next_page) })
    };
  }

  async listOpsShipments(cursor?: string, signal?: AbortSignal): Promise<OpsShipmentPage> {
    const pageNumber = cursor === undefined ? 1 : Number(cursor);
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > MAX_PAGES_PER_LOOKUP) {
      throw new TmsResponseValidationError();
    }

    const page = await this.fetchPage(pageNumber, undefined, signal);
    const expectedCount = Math.min(
      page.per_page,
      Math.max(0, page.total - (pageNumber - 1) * page.per_page)
    );
    const expectedNext = pageNumber * page.per_page < page.total ? pageNumber + 1 : null;

    if (
      page.per_page !== PAGE_SIZE ||
      page.data.length !== expectedCount ||
      page.next_page !== expectedNext
    ) {
      throw new TmsResponseValidationError();
    }

    const records = deduplicateRecords(page.data);
    const fingerprints = records.map((record) => ({
      id: record.ndr_id,
      digest: createHash("sha256").update(JSON.stringify(record)).digest("hex")
    }));

    const shipments = records.map((record): OpsShipment => {
      const context = this.toContext(record);
      return {
        awb: context.shipment.awb,
        brand: context.shipment.brand,
        reason: context.ndrEvent.reason,
        attemptedAt: context.ndrEvent.attemptedAt,
        attemptNumber: context.ndrEvent.attemptNumber,
        paymentMode: context.shipment.paymentMode,
        codAmount: context.shipment.codAmount,
        status: "ndr_open",
        shipmentStatus: "ndr_open",
        language: context.shipment.customer.preferredLanguage ?? "unknown"
      };
    });

    return {
      items: shipments,
      fingerprints,
      total: page.total,
      ...(page.next_page === null ? {} : { nextCursor: String(page.next_page) })
    };
  }

  async listAllNdrEvents(awb?: string, signal?: AbortSignal): Promise<NdrEvent[]> {
    const records = await this.fetchAllRecords(awb, signal);
    return records.map((record) => this.toEvent(record));
  }

  private async fetchAllRecords(awb?: string, signal?: AbortSignal): Promise<NdrRecord[]> {
    let pageNumber = 1;
    const visitedPages = new Set<number>();
    const records = new Map<string, NdrRecord>();

    for (let count = 0; count < MAX_PAGES_PER_LOOKUP; count += 1) {
      if (visitedPages.has(pageNumber)) throw new TmsResponseValidationError();
      visitedPages.add(pageNumber);

      const page = await this.fetchPage(pageNumber, awb, signal);

      for (const record of page.data) {
        const existing = records.get(record.ndr_id);
        if (existing && JSON.stringify(existing) !== JSON.stringify(record)) {
          throw new TmsResponseValidationError();
        }
        records.set(record.ndr_id, record);
      }

      if (page.next_page === null) {
        return [...records.values()].filter((record) => !awb || record.awb === awb);
      }

      pageNumber = page.next_page;
    }

    throw new TmsResponseValidationError();
  }

  private async fetchPage(pageNumber: number, awb?: string, signal?: AbortSignal): Promise<NdrPage> {
    const query = new URLSearchParams({
      status: "open",
      page: String(pageNumber),
      per_page: String(PAGE_SIZE),
      ...(awb ? { awb } : {})
    });

    const response = await this.getJson(`/v1/ndr?${query.toString()}`, signal);
    const parsed = NdrPageSchema.safeParse(response);

    if (!parsed.success || parsed.data.page !== pageNumber) {
      throw new TmsResponseValidationError();
    }

    if (
      parsed.data.next_page !== null &&
      (parsed.data.next_page <= pageNumber ||
        parsed.data.next_page > MAX_PAGES_PER_LOOKUP)
    ) {
      throw new TmsResponseValidationError();
    }

    return parsed.data;
  }

  private async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const url = new URL(path, this.baseUrl);

    return retryTmsRequest(async () => {
      await this.rateLimiter.acquire(this.credentialScope);
      const timeoutSignal = createTmsTimeoutSignal(this.timeoutMs);
      const requestSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;

      let response: Response;

      try {
        response = await this.fetchImplementation(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: "application/json"
          },
          redirect: "manual",
          signal: requestSignal
        });
      } catch (error) {
        if (isAbortError(error) || requestSignal.aborted) {
          throw new TmsRequestError(408, "TMS request timed out");
        }
        throw new TmsRequestError(503, "TMS request failed");
      }

      if (!response.ok) {
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), this.now());
        await response.body?.cancel().catch(() => undefined);

        const retryAllowed =
          (response.status === 408 || response.status === 429 || response.status >= 500) &&
          (retryAfterMs === undefined || retryAfterMs <= MAX_RETRY_AFTER_MS);

        throw new TmsRequestError(
          response.status,
          response.status === 429 ? "TMS rate limit exceeded" : "TMS request failed",
          retryAfterMs,
          retryAllowed
        );
      }

      try {
        return await response.json() as unknown;
      } catch {
        throw new TmsResponseValidationError();
      }
    }, {
      attempts: 5,
      baseDelayMs: 250,
      maxDelayMs: MAX_RETRY_AFTER_MS,
      sleep: this.sleep,
      random: this.random
    });
  }

  private toContext(record: NdrRecord): NdrContext {
    const phone = record.customer.phone;
    const digits = phone.replace(/\D/g, "");

    if (!digits) throw new TmsResponseValidationError();

    const paymentMode = record.payment_mode.toUpperCase();
    if (paymentMode !== "COD" && paymentMode !== "PREPAID") {
      throw new TmsResponseValidationError();
    }

    const attemptedAt = parseTimestamp(record.attempted_at);
    const preferredLanguage = mapLanguage(record.customer.preferred_language);
    const event = this.toEvent(record);

    return {
      tenantScopeId: this.tenantScopeId,
      customerKey: createHash("sha256")
        .update(`${this.tenantScopeId}:${digits}`)
        .digest("hex"),
      shipment: {
        awb: record.awb,
        brand: record.brand,
        paymentMode,
        codAmount: record.cod_amount,
        customer: {
          ...(record.customer.name ? { name: record.customer.name } : {}),
          phone,
          ...(preferredLanguage ? { preferredLanguage } : {})
        },
        address: {
          ...(record.address.line1 ? { line1: record.address.line1 } : {}),
          ...(record.address.city ? { city: record.address.city } : {}),
          ...(record.address.pincode ? { pincode: record.address.pincode } : {})
        },
        items: record.items.map((item) => ({
          sku: item.sku,
          name: item.name,
          quantity: item.qty
        }))
      },
      ndrEvent: { ...event, attemptedAt }
    };
  }

  private toEvent(record: NdrRecord): NdrEvent {
    const attemptedAt = parseTimestamp(record.attempted_at);
    const reason: DeliveryFailureReason = classifyNdrReason(record.reason_code);

    return {
      id: record.ndr_id,
      awb: record.awb,
      reason,
      ...(record.courier_remark ? { courierRemark: record.courier_remark } : {}),
      attemptNumber: record.attempt_no,
      attemptedAt
    };
  }
}

function validateBaseUrl(value: string): URL {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error("TMS_BASE_URL must be the documented HTTPS origin");
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !== "d2fx6o52qv8n2b.cloudfront.net" ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error("TMS_BASE_URL must be the documented HTTPS origin");
  }

  return new URL(`${url.origin}/`);
}

function sameSecret(candidate: string, configured: string): boolean {
  if (typeof candidate !== "string") return false;

  const left = Buffer.from(candidate);
  const right = Buffer.from(configured);

  return left.length === right.length && timingSafeEqual(left, right);
}

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;

  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

function parseTimestamp(value: string): string {
  const timestamp = Date.parse(value);

  if (!Number.isFinite(timestamp) || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new TmsResponseValidationError();
  }

  return new Date(timestamp).toISOString();
}

function mapLanguage(
  value: string | null | undefined
): NdrContext["shipment"]["customer"]["preferredLanguage"] {
  switch (value?.trim().toLowerCase()) {
    case "en":
    case "english":
      return "en";
    case "hi":
    case "hindi":
      return "hi";
    case "hinglish":
      return "hinglish";
    case "ta":
    case "tamil":
      return "ta";
    default:
      return undefined;
  }
}

function deduplicateRecords(records: NdrRecord[]): NdrRecord[] {
  const unique = new Map<string, NdrRecord>();

  for (const record of records) {
    const existing = unique.get(record.ndr_id);

    if (existing && JSON.stringify(existing) !== JSON.stringify(record)) {
      throw new TmsResponseValidationError();
    }

    unique.set(record.ndr_id, record);
  }

  return [...unique.values()];
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error &&
    (error.name === "AbortError" || error.name === "TimeoutError");
}
