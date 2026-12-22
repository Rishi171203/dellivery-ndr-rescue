import { describe, expect, it } from "vitest";
import { createIdempotencyKey } from "./idempotency.js";

describe("createIdempotencyKey", () => {
  it("is deterministic for one logical write and changes with the action", () => {
    const operation = {
      awb: "TEST-AWB",
      action: "reattempt",
      target: { date: "2026-03-17", slot: "morning" }
    };
    expect(createIdempotencyKey(operation)).toBe(createIdempotencyKey(operation));
    expect(
      createIdempotencyKey({ ...operation, target: { date: "2026-03-18", slot: "morning" } })
    ).not.toBe(createIdempotencyKey(operation));
  });
});
