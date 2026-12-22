import type { DeliveryFailureReason } from "@dellivery/shared";

const REASONS: Record<string, DeliveryFailureReason> = {
  CUSTOMER_NOT_REACHABLE: "CUSTOMER_NOT_REACHABLE",
  ADDRESS_ISSUE: "ADDRESS_ISSUE",
  FUTURE_DELIVERY_REQUESTED: "FUTURE_DELIVERY_REQUESTED",
  CUSTOMER_REFUSED: "CUSTOMER_REFUSED",
  COD_NOT_READY: "COD_NOT_READY"
};

export function classifyNdrReason(value: string): DeliveryFailureReason {
  const normalized = value.trim().toUpperCase();
  return REASONS[normalized] ?? "UNKNOWN";
}
