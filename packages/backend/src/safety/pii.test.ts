import { describe, expect, it } from "vitest";
import { maskPii, redactLogRecord } from "./pii.js";

describe("PII masking", () => {
  it("masks phone numbers, pincodes, email, secrets, and known address values", () => {
    const masked = maskPii(
      "Call +91 98765 43210, visit 12 Maple Road, pincode 560001, mail test@example.com Bearer abc.def",
      ["12 Maple Road"]
    );
    expect(masked).not.toContain("98765");
    expect(masked).not.toContain("560001");
    expect(masked).not.toContain("test@example.com");
    expect(masked).not.toContain("12 Maple Road");
    expect(masked).not.toContain("abc.def");
  });

  it("redacts sensitive structured fields and free-text message fields", () => {
    expect(
      redactLogRecord({
        event: "message_received",
        phone: "9876543210",
        text: "My address is confidential",
        metadata: { address: "private", status: "accepted" }
      })
    ).toEqual({
      event: "message_received",
      phone: "[REDACTED]",
      text: "[REDACTED]",
      metadata: { address: "[REDACTED]", status: "accepted" }
    });
  });

  it("masks names, AWBs, addresses, and credentials from structured log records", () => {
    const masked = redactLogRecord(
      {
        event: "shipment_lookup",
        customerName: "Example Customer",
        awb: "ABCD123456789",
        address: "12 Example Road",
        message: "AWB: ABCD123456789; contact test@example.com",
        authorization: "Bearer not-a-real-token"
      },
      ["Example Customer", "ABCD123456789", "12 Example Road"]
    );

    expect(masked).toEqual({
      event: "shipment_lookup",
      customerName: "[REDACTED]",
      awb: "[REDACTED]",
      address: "[REDACTED]",
      message: "[REDACTED]",
      authorization: "[REDACTED]"
    });
    expect(maskPii("AWB: ABCD123456789")).toContain("[TRACKING_ID]");
  });
});
