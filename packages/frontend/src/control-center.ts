import type { OutreachJob } from "@dellivery/shared";

const SAFE_JOB_ERRORS: Readonly<Record<string, string>> = {
  delivery_failed: "Delivery attempt failed",
  invalid_event_timestamp: "NDR timestamp is invalid",
  operator_cancelled: "Cancelled by operator",
  policy_suppressed: "Suppressed by current policy",
  retry_exhausted: "Automatic retries exhausted",
  shipment_not_found: "Shipment is unavailable"
};

export function maskReference(value: string): string {
  return value.length > 4 ? `****${value.slice(-4)}` : "****";
}

export function safeJobErrorSummary(error: string | undefined): string {
  if (!error) return "—";
  return SAFE_JOB_ERRORS[error] ?? "Unclassified error";
}

export function canManuallyRetry(job: OutreachJob): boolean {
  return job.status === "failed" && job.lastError === "retry_exhausted";
}

export type CollectionViewState = "loading" | "error" | "empty" | "content";

export function collectionViewState<T>(
  loading: boolean,
  error: string,
  items: readonly T[]
): CollectionViewState {
  if (loading) return "loading";
  if (error) return "error";
  return items.length ? "content" : "empty";
}
