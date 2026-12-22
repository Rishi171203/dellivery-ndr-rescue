import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  DeliveryFailureReason,
  DeliverySlot,
  NdrEvent,
  OpsShipment,
  Shipment,
  ShipmentAddress,
  SimulatorShipmentStatus
} from "@dellivery/shared";
import {
  classifyNdrReason
} from "../../domain/ndr-classifier.js";
import type {
  AddressValidator,
  PincodeService
} from "../../domain/validation.js";
import {
  ServiceAddressValidator,
  validateReattempt
} from "../../domain/validation.js";
import type {
  NdrContext,
  NdrFeedClient,
  TmsClient,
  TmsPage
} from "./client.js";
import {
  TmsRequestError
} from "./request-policy.js";
import type {
  ActionExecutionRequest,
  ActionExecutionResult,
  TmsActionExecutor
} from "./action-executor.js";

export interface SimulatorFixtureRow {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: string;
  courier_remark?: string | null;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer: {
    name?: string | null;
    phone?: string | null;
    preferred_language?: string | null;
  };
  address: {
    line1?: string | null;
    city?: string | null;
    pincode?: string | null;
  };
  items: Array<{ sku: string; name: string; qty: number }>;
}

interface SimulatedShipment {
  context: NdrContext;
  status: SimulatorShipmentStatus;
  scheduledDate?: string;
  scheduledSlot?: DeliverySlot;
}

export interface SimulatorOptions {
  pageSize?: number;
  requestsPerMinute?: number;
  random500Rate?: number;
  timeoutRate?: number;
  duplicateRequestRate?: number;
  loseNextWriteResponse?: boolean;
  unserviceablePincodes?: readonly string[];
  now?: () => number;
  random?: () => number;
}

const DEFAULT_OPTIONS: Required<
  Pick<
    SimulatorOptions,
    "pageSize" |
    "requestsPerMinute" |
    "random500Rate" |
    "timeoutRate" |
    "duplicateRequestRate" |
    "loseNextWriteResponse"
  >
> = {
  pageSize: 50,
  requestsPerMinute: 30,
  random500Rate: 0,
  timeoutRate: 0,
  duplicateRequestRate: 0,
  loseNextWriteResponse: false
};

function normalizedLanguage(value: string | null | undefined): NdrContext["shipment"]["customer"]["preferredLanguage"] {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "english" || normalized === "en") return "en";
  if (normalized === "hindi" || normalized === "hi") return "hi";
  if (normalized === "hinglish") return "hinglish";
  if (normalized === "tamil" || normalized === "ta") return "ta";
  return undefined;
}

function paymentMode(value: string): Shipment["paymentMode"] {
  return value.trim().toUpperCase() === "PREPAID" ? "PREPAID" : "COD";
}

function parseFixtureRow(line: string, lineNumber: number): SimulatorFixtureRow {
  try {
    const row = JSON.parse(line) as SimulatorFixtureRow;
    if (
      typeof row.awb !== "string" ||
      typeof row.ndr_id !== "string" ||
      typeof row.attempted_at !== "string" ||
      !row.customer ||
      !row.address ||
      !Array.isArray(row.items)
    ) {
      throw new Error("required fields are missing");
    }
    return row;
  } catch {
    throw new Error(`Invalid NDR fixture row ${lineNumber}`);
  }
}

export class NdrTmsSimulator
  implements TmsClient, NdrFeedClient, TmsActionExecutor, PincodeService, AddressValidator
{
  private readonly shipments = new Map<string, SimulatedShipment>();
  private readonly customerKeys = new Map<string, string>();
  private readonly optedOutCustomers = new Set<string>();
  private readonly serviceablePincodes = new Set<string>();
  private readonly writes = new Map<string, ActionExecutionResult>();
  private readonly requestTimes: number[] = [];
  private readonly options: Required<
    Pick<
      SimulatorOptions,
      | "pageSize"
      | "requestsPerMinute"
      | "random500Rate"
      | "timeoutRate"
      | "duplicateRequestRate"
      | "loseNextWriteResponse"
    >
  > &
    Pick<SimulatorOptions, "now" | "random">;
  private nextWriteResponseWillBeLost: boolean;
  private readonly serviceability: AddressValidator;
  private writeCount = 0;
  private receivedWriteCount = 0;

  constructor(
    rows: readonly SimulatorFixtureRow[],
    options: SimulatorOptions = {}
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.nextWriteResponseWillBeLost = this.options.loseNextWriteResponse;
    this.validateOptions();
    const pincodes = new Set<string>();

    for (const [index, row] of rows.entries()) {
      const lineNumber = index + 1;
      if (this.shipments.has(row.awb)) {
        throw new Error(`Duplicate AWB in NDR fixture row ${lineNumber}`);
      }
      const phone = row.customer.phone?.replace(/\D/g, "") ?? "";
      let customerKey = phone ? this.customerKeys.get(phone) : undefined;
      if (!customerKey) {
        customerKey = randomUUID();
        if (phone) this.customerKeys.set(phone, customerKey);
      }
      const reason: DeliveryFailureReason = classifyNdrReason(row.reason_code);
      const preferredLanguage = normalizedLanguage(row.customer.preferred_language);
      const shipment: Shipment = {
        awb: row.awb,
        brand: row.brand,
        paymentMode: paymentMode(row.payment_mode),
        codAmount: Number(row.cod_amount) || 0,
        customer: {
          ...(row.customer.name ? { name: row.customer.name } : {}),
          ...(row.customer.phone ? { phone: row.customer.phone } : {}),
          ...(preferredLanguage ? { preferredLanguage } : {})
        },
        address: {
          ...(row.address.line1 ? { line1: row.address.line1 } : {}),
          ...(row.address.city ? { city: row.address.city } : {}),
          ...(row.address.pincode ? { pincode: row.address.pincode } : {})
        },
        items: row.items.map((item) => ({
          sku: String(item.sku),
          name: String(item.name),
          quantity: Number(item.qty) || 0
        }))
      };
      const ndrEvent: NdrEvent = {
        id: row.ndr_id,
        awb: row.awb,
        reason,
        ...(row.courier_remark ? { courierRemark: row.courier_remark } : {}),
        attemptNumber: Number(row.attempt_no) || 1,
        attemptedAt: new Date(row.attempted_at).toISOString()
      };
      this.shipments.set(row.awb, {
        context: { shipment, ndrEvent, customerKey },
        status: "ndr_open"
      });
      if (/^\d{6}$/.test(shipment.address.pincode ?? "")) {
        pincodes.add(shipment.address.pincode ?? "");
      }
    }
    const unserviceable = new Set(options.unserviceablePincodes ?? []);
    for (const pincode of pincodes) {
      if (!unserviceable.has(pincode)) this.serviceablePincodes.add(pincode);
    }
    this.serviceability = new ServiceAddressValidator({
      isServiceable: async (pincode) => this.serviceablePincodes.has(pincode)
    });
  }

  static async fromFile(path: string, options: SimulatorOptions = {}): Promise<NdrTmsSimulator> {
    const contents = await readFile(path, "utf8");
    const rows = contents
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line, index) => parseFixtureRow(line, index + 1));
    if (rows.length === 0) throw new Error("NDR fixture dataset is empty");
    return new NdrTmsSimulator(rows, options);
  }

  get size(): number {
    return this.shipments.size;
  }

  get writesApplied(): number {
    return this.writeCount;
  }

  get writesReceived(): number {
    return this.receivedWriteCount;
  }

  async getNdrContext(awb: string, _apiKey: string): Promise<NdrContext> {
    this.acceptRequest();
    this.failRandomly();
    const record = this.shipments.get(awb);
    if (!record) throw new TmsRequestError(404, "Shipment not found");
    return structuredClone(record.context);
  }

  async listNdrEvents(cursor?: string, signal?: AbortSignal): Promise<TmsPage<NdrEvent>> {
    this.acceptRequest();
    this.failRandomly();
    if (signal?.aborted) throw new TmsRequestError(408, "Request timed out");
    const offset = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isInteger(offset) || offset < 0) {
      throw new TmsRequestError(400, "Invalid pagination cursor");
    }
    const records = [...this.shipments.values()];
    const items = records
      .slice(offset, offset + this.options.pageSize)
      .map((record) => structuredClone(record.context.ndrEvent));
    const next = offset + items.length;
    return {
      items,
      ...(next < records.length ? { nextCursor: String(next) } : {})
    };
  }

  listShipments(): OpsShipment[] {
    return [...this.shipments.values()].map((record) => {
      const { context, status, scheduledDate, scheduledSlot } = record;
      return {
        awb: context.shipment.awb,
        brand: context.shipment.brand,
        reason: context.ndrEvent.reason,
        attemptedAt: context.ndrEvent.attemptedAt,
        attemptNumber: context.ndrEvent.attemptNumber,
        paymentMode: context.shipment.paymentMode,
        codAmount: context.shipment.codAmount,
        status,
        shipmentStatus: status,
        language: context.shipment.customer.preferredLanguage ?? "unknown",
        ...(scheduledDate
          ? {
              outcome: {
                type: "reattempt_scheduled" as const,
                confirmed: true,
                scheduledDate,
                ...(scheduledSlot ? { slot: scheduledSlot } : {})
              }
            }
          : {})
      };
    });
  }

  getShipment(awb: string): NdrContext | undefined {
    const record = this.shipments.get(awb);
    return record ? structuredClone(record.context) : undefined;
  }

  async recordOptOut(customerKey: string): Promise<void> {
    this.acceptRequest();
    this.failRandomly();
    this.optedOutCustomers.add(customerKey);
    for (const record of this.shipments.values()) {
      if (record.context.customerKey === customerKey) record.status = "opted_out";
    }
  }

  isOptedOut(customerKey: string): boolean {
    return this.optedOutCustomers.has(customerKey);
  }

  async isServiceable(pincode: string): Promise<boolean> {
    this.acceptRequest();
    this.failRandomly();
    const result = await this.serviceability.validate({
      houseNumber: "simulator",
      landmark: "simulator",
      pincode
    });
    return result.valid;
  }

  async validate(address: ShipmentAddress) {
    this.acceptRequest();
    this.failRandomly();
    return this.serviceability.validate(address);
  }

  async execute(request: ActionExecutionRequest): Promise<ActionExecutionResult> {
    this.acceptRequest();
    this.failRandomly();
    this.receivedWriteCount += 1;
    const previous = this.writes.get(request.idempotencyKey);
    if (previous) return structuredClone(previous);

    const first = this.applyWrite(request);
    if (
      this.options.duplicateRequestRate > 0 &&
      this.random() < this.options.duplicateRequestRate
    ) {
      this.receivedWriteCount += 1;
      this.applyWrite(request);
    }

    if (this.nextWriteResponseWillBeLost) {
      this.nextWriteResponseWillBeLost = false;
      throw new TmsRequestError(408, "Simulator lost the write response after applying it");
    }
    return first;
  }

  async reconcile(idempotencyKey: string): Promise<ActionExecutionResult> {
    this.acceptRequest();
    this.failRandomly();
    return structuredClone(
      this.writes.get(idempotencyKey) ?? {
        status: "unknown",
        detail: "No simulator write was found for this operation"
      }
    );
  }

  private applyWrite(request: ActionExecutionRequest): ActionExecutionResult {
    const existing = this.writes.get(request.idempotencyKey);
    if (existing) return existing;
    const record = this.shipments.get(request.awb);
    if (!record) {
      const rejected: ActionExecutionResult = {
        status: "failed",
        detail: "Shipment not found in simulator",
        mode: "simulator"
      };
      this.writes.set(request.idempotencyKey, rejected);
      return rejected;
    }

    const { outcome } = request;
    if (outcome.type === "reattempt_scheduled") {
      const valid = validateReattempt(outcome.scheduledDate, outcome.slot);
      if (!valid.valid || !outcome.scheduledDate || !outcome.slot) {
        return {
          status: "failed",
          detail: "Reattempt date or slot is invalid",
          mode: "simulator"
        };
      }
      record.status = "reattempt_scheduled";
      record.scheduledDate = outcome.scheduledDate;
      record.scheduledSlot = outcome.slot;
    } else if (outcome.type === "address_corrected") {
      const address = outcome.address ?? {};
      if (
        !address.houseNumber?.trim() &&
        !address.line1?.trim()
      ) {
        return {
          status: "failed",
          detail: "A house number is required",
          mode: "simulator"
        };
      }
      if (!address.landmark?.trim() || !/^\d{6}$/.test(address.pincode ?? "")) {
        return {
          status: "failed",
          detail: "A landmark and six-digit pincode are required",
          mode: "simulator"
        };
      }
      if (!this.serviceablePincodes.has(address.pincode ?? "")) {
        return {
          status: "failed",
          detail: "Pincode is not serviceable in simulator",
          mode: "simulator"
        };
      }
      record.context.shipment.address = structuredClone(address);
      record.status = "address_updated";
    } else if (outcome.type === "switch_to_prepaid") {
      if (record.context.shipment.paymentMode !== "COD") {
        return {
          status: "failed",
          detail: "Only COD shipments can be switched to prepaid",
          mode: "simulator"
        };
      }
      record.context.shipment.paymentMode = "PREPAID";
      record.status = "prepaid";
    } else if (outcome.type === "rto_confirmed") {
      record.status = "rto";
    } else {
      return {
        status: "failed",
        detail: "This outcome is not a simulator shipment action",
        mode: "simulator"
      };
    }

    this.writeCount += 1;
    const result: ActionExecutionResult = {
      status: "succeeded",
      detail: "Simulator state updated",
      mode: "simulator"
    };
    this.writes.set(request.idempotencyKey, result);
    return result;
  }

  private acceptRequest(): void {
    const now = this.options.now?.() ?? Date.now();
    const windowStart = now - 60_000;
    while (this.requestTimes.length > 0 && (this.requestTimes[0] ?? now) <= windowStart) {
      this.requestTimes.shift();
    }
    if (this.requestTimes.length >= this.options.requestsPerMinute) {
      throw new TmsRequestError(429, "Simulator rate limit exceeded", 1_000);
    }
    this.requestTimes.push(now);
  }

  private failRandomly(): void {
    const value = this.random();
    if (value < this.options.timeoutRate) {
      throw new TmsRequestError(408, "Simulator request timed out");
    }
    if (value < this.options.timeoutRate + this.options.random500Rate) {
      throw new TmsRequestError(500, "Simulator returned an injected server error");
    }
  }

  private random(): number {
    return this.options.random?.() ?? Math.random();
  }

  private validateOptions(): void {
    if (!Number.isInteger(this.options.pageSize) || this.options.pageSize < 1) {
      throw new Error("Simulator page size must be a positive integer");
    }
    if (
      !Number.isInteger(this.options.requestsPerMinute) ||
      this.options.requestsPerMinute < 1
    ) {
      throw new Error("Simulator request limit must be a positive integer");
    }
    for (const value of [
      this.options.random500Rate,
      this.options.timeoutRate,
      this.options.duplicateRequestRate
    ]) {
      if (value < 0 || value > 1) throw new Error("Simulator fault rates must be between 0 and 1");
    }
  }
}

export async function loadNdrSimulator(path: string, options?: SimulatorOptions) {
  return NdrTmsSimulator.fromFile(path, options);
}
