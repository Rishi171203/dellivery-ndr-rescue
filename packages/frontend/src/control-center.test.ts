import { describe, expect, it } from "vitest";
import { defaultBrandConfiguration } from "@dellivery/shared";
import {
  canManuallyRetry,
  collectionViewState,
  maskReference,
  safeJobErrorSummary
} from "./control-center.js";

describe("control center presentation helpers", () => {
  it("masks shipment and conversation references", () => {
    expect(maskReference("AWB-12345678")).toBe("****5678");
    expect(maskReference("short")).toBe("****hort");
    expect(maskReference("")).toBe("****");
  });

  it("renders only recognized safe job error summaries", () => {
    expect(safeJobErrorSummary("retry_exhausted")).toBe("Automatic retries exhausted");
    expect(safeJobErrorSummary("customer phone 9999999999")).toBe("Unclassified error");
    expect(safeJobErrorSummary(undefined)).toBe("—");
  });

  it("allows manual retry only for jobs that exhausted automatic retries", () => {
    const job = {
      id: "00000000-0000-4000-8000-000000000001",
      idempotencyKey: "initial:test",
      type: "initial_outreach",
      status: "failed",
      awb: "AWB-12345678",
      ndrEventId: "ndr-1",
      scheduledAt: "2026-12-22T12:00:00.000Z",
      attemptCount: 3,
      lastError: "retry_exhausted",
      createdAt: "2026-12-22T12:00:00.000Z",
      updatedAt: "2026-12-22T12:00:00.000Z"
    } as const;
    expect(canManuallyRetry(job)).toBe(true);
    expect(canManuallyRetry({
      ...job,
      lastError: "shipment_not_found"
    })).toBe(false);
    expect(canManuallyRetry({
      ...job,
      status: "pending"
    })).toBe(false);
  });

  it("selects loading, error, empty, and populated collection states", () => {
    expect(collectionViewState(true, "", [])).toBe("loading");
    expect(collectionViewState(false, "Request failed", [])).toBe("error");
    expect(collectionViewState(false, "", [])).toBe("empty");
    expect(collectionViewState(false, "", ["job"])).toBe("content");
  });

  it("keeps required address verification policy visible as immutable", () => {
    expect(defaultBrandConfiguration("Example").addressPolicy).toEqual({
      requirePincode: true,
      requireServiceabilityCheck: true
    });
  });
});
