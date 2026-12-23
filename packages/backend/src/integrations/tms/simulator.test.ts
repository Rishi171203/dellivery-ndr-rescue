import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NdrTmsSimulator } from "./simulator.js";
import { TmsRequestError } from "./request-policy.js";

const fixturePath = fileURLToPath(
  new URL("../../../../../fixtures/test/ndr-events.jsonl", import.meta.url)
);

describe("NDR TMS simulator", () => {
  it("loads the synthetic test fixture and paginates NDR events", async () => {
    const simulator = await NdrTmsSimulator.fromFile(fixturePath, { pageSize: 2 });
    const first = await simulator.listNdrEvents();
    const second = await simulator.listNdrEvents(
      first.nextCursor
    );

    expect(simulator.size).toBe(4);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBe("2");
    expect(second.items).toHaveLength(2);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  });

  it("injects deterministic server errors, timeouts, and rate limits", async () => {
    const events = await NdrTmsSimulator.fromFile(fixturePath, {
      random500Rate: 1,
      random: () => 0
    });
    await expect(events.listNdrEvents()).rejects.toMatchObject({
      statusCode: 500
    });

    const timeouts = await NdrTmsSimulator.fromFile(fixturePath, {
      timeoutRate: 1,
      random: () => 0
    });
    await expect(timeouts.listNdrEvents()).rejects.toMatchObject({
      statusCode: 408
    });

    const limited = await NdrTmsSimulator.fromFile(fixturePath, {
      requestsPerMinute: 1,
      now: () => 10_000
    });
    await limited.listNdrEvents();
    await expect(limited.listNdrEvents()).rejects.toBeInstanceOf(TmsRequestError);
  });

  it("rejects malformed and fixture-unserviceable pincodes", async () => {
    const simulator = await NdrTmsSimulator.fromFile(fixturePath, { pageSize: 10 });
    const page = await simulator.listNdrEvents();
    let knownPincode: string | undefined;
    for (const event of page.items) {
      const context = await simulator.getNdrContext(event.awb, "key");
      if (context.shipment.address.pincode) {
        knownPincode = context.shipment.address.pincode;
        break;
      }
    }
    expect(knownPincode).toMatch(/^\d{6}$/);
    if (!knownPincode) throw new Error("Expected fixture to include a valid pincode");

    const denied = await NdrTmsSimulator.fromFile(fixturePath, {
      unserviceablePincodes: [knownPincode]
    });
    await expect(
      denied.validate({
        houseNumber: "12",
        landmark: "Near market",
        pincode: "123"
      })
    ).resolves.toMatchObject({
      valid: false,
      reason: "invalid_pincode_format"
    });
    await expect(
      denied.validate({
        houseNumber: "12",
        landmark: "Near market",
        pincode: knownPincode
      })
    ).resolves.toMatchObject({
      valid: false,
      reason: "unserviceable_pincode"
    });
  });
});
