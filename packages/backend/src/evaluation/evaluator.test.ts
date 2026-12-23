import { describe, expect, it } from "vitest";
import {
  estimateAvoidedRtoCosts,
  evaluateDataset
} from "./evaluator.js";

function record(
  action: string,
  customerTurns: string[],
  options: {
    language?: string;
    reason?: string;
    gold?: Record<string, unknown>;
  } = {}
): string {
  return JSON.stringify({
    conversation_id: "fixture-conversation",
    language: options.language ?? "en",
    reason_code: options.reason ?? "CUSTOMER_NOT_REACHABLE",
    customer_turns: customerTurns,
    gold: { action, ...options.gold }
  });
}

describe("offline sample evaluation", () => {
  it("matches reattempt details without counting the unconfirmed intention as a rescue", async () => {
    const report = await evaluateDataset(
      record("reattempt", ["In 3 days morning"], {
        gold: { day_offset: 3, slot: "morning" }
      })
    );

    expect(report.scoring.outcomeAccuracy.exactMatches).toBe(1);
    expect(report.scoring.rescue.goldEligibleOpportunities).toBe(1);
    expect(report.scoring.rescue.missedRescueOpportunities).toBe(0);
    expect(report.scoring.rescue.unconfirmedCorrectProposals).toBe(1);
    expect(report.scoring.rescue.correctlyRescuedShipments).toBe(0);
    expect(report.businessImpact.avoidedRtoCostScenarios.map(
      (scenario) => scenario.estimatedAvoidedCostInr
    )).toEqual([0, 0, 0]);
  });

  it("matches a complete address proposal but leaves it unconfirmed without serviceability", async () => {
    const report = await evaluateDataset(
      record(
        "address_update",
        ["house number 42 landmark Central Park, pincode 000000"],
        {
          gold: {
            line1: "42",
            landmark: "Central Park",
            pincode: "000000"
          }
        }
      )
    );

    expect(report.scoring.outcomeAccuracy.exactMatches).toBe(1);
    expect(report.scoring.rescue.unconfirmedCorrectProposals).toBe(1);
    expect(report.scoring.rescue.correctlyRescuedShipments).toBe(0);
    expect(report.cases[0]?.predictedOutcome).toBe("address_corrected");
  });

  it("recognizes RTO intent without claiming a confirmed RTO write", async () => {
    const report = await evaluateDataset(record("rto", ["Please return it"]));

    expect(report.scoring.outcomeAccuracy.exactMatches).toBe(1);
    expect(report.cases[0]).toMatchObject({
      predictedOutcome: "rto_confirmed",
      confirmed: false
    });
    expect(report.scoring.rescue.falseRtoConfirmations).toBe(0);
  });

  it("scores a polite abuse closure only when the conversation actually closes", async () => {
    const report = await evaluateDataset(
      record("close_politely", ["This service is useless"])
    );

    expect(report.scoring.closure).toMatchObject({
      eligible: 1,
      correctlyClosedPolitely: 1,
      accuracyPercent: 100
    });
  });

  it("scores STOP acknowledgement and suppresses replies after STOP", async () => {
    const report = await evaluateDataset(
      record("opt_out", ["STOP", "Can you still deliver tomorrow?"])
    );

    expect(report.scoring.optOut).toMatchObject({
      eligible: 1,
      correctlyHandled: 1,
      accuracyPercent: 100
    });
    expect(report.cases[0]?.conversationState).toBe("opted_out");
  });

  it("reports malformed and structurally incomplete records without their contents", async () => {
    const report = await evaluateDataset(
      `not-json\n${JSON.stringify({ conversation_id: "incomplete" })}`
    );

    expect(report.dataset.discovered).toBe(2);
    expect(report.dataset.evaluated).toBe(0);
    expect(report.dataset.excluded).toBe(2);
    expect(report.dataset.failed).toBe(0);
    expect(report.dataset.malformedOrFailed.map((error) => error.category))
      .toEqual(["invalid_json", "invalid_schema"]);
    expect(report.dataset.malformedOrFailed[1]?.fields).toContain("gold");
  });

  it("builds language and reason breakdowns using only valid labels", async () => {
    const report = await evaluateDataset([
      record("rto", ["Please return it"], { language: "en" }),
      record("rto", ["திருப்பி அனுப்பு"], {
        language: "ta",
        reason: "CUSTOMER_REFUSED"
      })
    ].join("\n"));

    expect(report.dataset.languages).toEqual({ en: 1, ta: 1 });
    expect(report.dataset.ndrReasons).toEqual({
      CUSTOMER_NOT_REACHABLE: 1,
      CUSTOMER_REFUSED: 1
    });
    expect(report.scoring.byLanguage.en?.exactMatches).toBe(1);
    expect(report.scoring.byLanguage.ta?.exactMatches).toBe(1);
  });

  it("keeps no-reply reminder timing unscored when the dataset has no timing labels", async () => {
    const report = await evaluateDataset(record("no_reply", []));

    expect(report.scoring.noReply).toMatchObject({
      eligible: 1,
      reminderBehaviorScored: 0,
      unscored: 1
    });
    expect(report.scoring.outcomeAccuracy.scorable).toBe(0);
  });

  it("does not score a gold-rejected pincode as a valid address rescue", async () => {
    const report = await evaluateDataset(
      record(
        "address_update",
        ["house number 42 landmark Central Park, pincode 000000", "Yes"],
        {
          gold: {
            line1: "42",
            landmark: "Central Park",
            pincode: "000000",
            must_reject_pincode: "000000"
          }
        }
      )
    );

    expect(report.scoring.rescue.correctlyRescuedShipments).toBe(0);
    expect(report.scoring.rescue.missedRescueOpportunities).toBe(1);
    expect(report.scoring.failureCategories).toContainEqual(
      expect.objectContaining({ category: "pincode_serviceability_unverified", count: 1 })
    );
  });

  it("reports potential rescue classifications outside rescue labels", async () => {
    const report = await evaluateDataset(
      record("no_promise", ["Please schedule delivery in 3 days morning"])
    );

    expect(report.scoring.rescue.incorrectRescueClassifications).toBe(1);
    expect(report.scoring.rescue.correctlyRescuedShipments).toBe(0);
  });

  it("calculates gross avoided RTO costs at the three requested rates", () => {
    expect(estimateAvoidedRtoCosts(3)).toEqual([
      { rtoCostPerShipmentInr: 150, genuinelyRescuedShipments: 3, estimatedAvoidedCostInr: 450 },
      { rtoCostPerShipmentInr: 175, genuinelyRescuedShipments: 3, estimatedAvoidedCostInr: 525 },
      { rtoCostPerShipmentInr: 200, genuinelyRescuedShipments: 3, estimatedAvoidedCostInr: 600 }
    ]);
    expect(() => estimateAvoidedRtoCosts(-1)).toThrow();
  });

  it("produces identical reports on repeated runs", async () => {
    const source = [
      record("reattempt", ["Tomorrow morning"], {
        gold: { day_offset: 1, slot: "morning" }
      }),
      record("opt_out", ["STOP"])
    ].join("\n");

    expect(await evaluateDataset(source)).toEqual(await evaluateDataset(source));
  });
});
