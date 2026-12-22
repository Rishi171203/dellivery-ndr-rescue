import { describe, expect, it } from "vitest";
import {
  ServiceAddressValidator,
  UnconfiguredPincodeService,
  missingAddressFields,
  validateReattempt
} from "./validation.js";

const monday = new Date("2026-03-16T05:30:00.000Z");

describe("reattempt validation", () => {
  it("requires a date and a slot", () => {
    expect(validateReattempt(undefined, undefined, monday)).toEqual({
      valid: false,
      missing: ["date", "slot"]
    });
  });

  it("accepts today through three days ahead when not Sunday", () => {
    expect(validateReattempt("2026-03-16", "morning", monday).valid).toBe(true);
    expect(validateReattempt("2026-03-19", "evening", monday).valid).toBe(true);
  });

  it("rejects dates outside the window and Sundays", () => {
    expect(validateReattempt("2026-03-20", "morning", monday).reason).toBe("date_out_of_range");
    const friday = new Date("2026-03-20T05:30:00.000Z");
    expect(validateReattempt("2026-03-22", "morning", friday).reason).toBe("sunday");
  });
});

describe("address validation", () => {
  it("asks only for fields absent from the known address", () => {
    expect(
      missingAddressFields({ houseNumber: "12", pincode: "560001" })
    ).toEqual(["landmark"]);
  });

  it("checks required fields, pincode format, and serviceability separately", async () => {
    const validator = new ServiceAddressValidator({
      isServiceable: async () => true
    });
    expect(
      await validator.validate({
        houseNumber: "12",
        landmark: "Near market",
        pincode: "560001"
      })
    ).toEqual({ valid: true, missing: [] });
    expect(
      await validator.validate({
        houseNumber: "12",
        landmark: "Near market",
        pincode: "123"
      })
    ).toEqual({
      valid: false,
      missing: [],
      reason: "invalid_pincode_format"
    });
    await expect(
      new UnconfiguredPincodeService().isServiceable("560001")
    ).rejects.toThrow("not configured");
  });

  it("accepts a street/address line in place of a separate house-number field", async () => {
    const validator = new ServiceAddressValidator({
      isServiceable: async () => true
    });
    await expect(
      validator.validate({
        line1: "Flat 4B, 2nd Cross Road",
        landmark: "Metro Station",
        pincode: "560001"
      })
    ).resolves.toEqual({ valid: true, missing: [] });
  });
});
