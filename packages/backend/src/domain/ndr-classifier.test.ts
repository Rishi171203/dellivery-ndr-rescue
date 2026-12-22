import { describe, expect, it } from "vitest";
import { classifyNdrReason } from "./ndr-classifier.js";

describe("classifyNdrReason", () => {
  it("recognizes all supplied reason codes case-insensitively", () => {
    expect(classifyNdrReason("customer_not_reachable")).toBe("CUSTOMER_NOT_REACHABLE");
    expect(classifyNdrReason("ADDRESS_ISSUE")).toBe("ADDRESS_ISSUE");
    expect(classifyNdrReason("future_delivery_requested")).toBe("FUTURE_DELIVERY_REQUESTED");
    expect(classifyNdrReason("CUSTOMER_REFUSED")).toBe("CUSTOMER_REFUSED");
    expect(classifyNdrReason("COD_NOT_READY")).toBe("COD_NOT_READY");
  });

  it("does not guess at unknown reason codes", () => {
    expect(classifyNdrReason("something-new")).toBe("UNKNOWN");
  });
});
