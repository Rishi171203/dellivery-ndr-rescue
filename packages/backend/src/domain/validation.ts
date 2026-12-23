import type { DeliverySlot, ShipmentAddress } from "@dellivery/shared";

export type MissingAddressField = "houseNumber" | "landmark" | "pincode";

export interface PincodeService {
  isServiceable(pincode: string): Promise<boolean>;
}

export interface AddressValidator {
  validate(address: ShipmentAddress): Promise<{
    valid: boolean;
    missing: MissingAddressField[];
    reason?: "invalid_pincode_format" | "unserviceable_pincode";
  }>;
}

export class ServiceAddressValidator implements AddressValidator {
  constructor(private readonly pincodes: PincodeService) {}

  async validate(address: ShipmentAddress) {
    const missing: MissingAddressField[] = [];
    if (!(address.houseNumber?.trim() || address.line1?.trim())) {
      missing.push("houseNumber");
    }
    if (!address.landmark?.trim()) missing.push("landmark");
    if (!address.pincode?.trim()) missing.push("pincode");
    if (missing.length > 0) return { valid: false, missing };
    if (!/^\d{6}$/.test(address.pincode ?? "")) {
      return { valid: false, missing, reason: "invalid_pincode_format" as const };
    }
    if (!(await this.pincodes.isServiceable(address.pincode ?? ""))) {
      return { valid: false, missing, reason: "unserviceable_pincode" as const };
    }
    return { valid: true, missing };
  }
}

export class UnconfiguredPincodeService implements PincodeService {
  async isServiceable(_pincode: string): Promise<boolean> {
    throw new Error("Pincode service is not configured");
  }
}

export function missingAddressFields(address: ShipmentAddress): MissingAddressField[] {
  const missing: MissingAddressField[] = [];
  if (!(address.houseNumber?.trim() || address.line1?.trim())) missing.push("houseNumber");
  if (!address.landmark?.trim()) missing.push("landmark");
  if (!/^\d{6}$/.test(address.pincode ?? "")) missing.push("pincode");
  return missing;
}

export interface ReattemptValidation {
  valid: boolean;
  missing: Array<"date" | "slot">;
  reason?: "date_out_of_range" | "sunday";
}

export function nextReattemptDate(now: Date): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(now).map(part => [part.type, part.value]));
  const date = new Date([parts.year, parts.month, parts.day].join("-") + "T00:00:00.000Z");
  date.setUTCDate(date.getUTCDate() + 3);
  // A Sunday target falls back within the allowed window.
  if (date.getUTCDay() === 0) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export function validateReattempt(
  date: string | undefined,
  slot: DeliverySlot | undefined,
  now: Date = new Date()
): ReattemptValidation {
  const missing: Array<"date" | "slot"> = [];
  if (!date) missing.push("date");
  if (!slot) missing.push("slot");
  if (missing.length > 0) return { valid: false, missing };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
    return { valid: false, missing, reason: "date_out_of_range" };
  }
  const requested = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(requested.getTime()) || requested.toISOString().slice(0, 10) !== date) {
    return { valid: false, missing, reason: "date_out_of_range" };
  }
  const indiaDateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const parts = Object.fromEntries(indiaDateParts.map((part) => [part.type, part.value]));
  const today = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00.000Z`);
  const offset = (requested.getTime() - today.getTime()) / 86_400_000;
  if (offset < 0 || offset > 3) {
    return { valid: false, missing, reason: "date_out_of_range" };
  }
  if (requested.getUTCDay() === 0) return { valid: false, missing, reason: "sunday" };
  return { valid: true, missing };
}
