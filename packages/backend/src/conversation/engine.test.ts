import { describe, expect, it } from "vitest";
import type { Conversation } from "@dellivery/shared";
import type { NdrContext } from "../integrations/tms/client.js";
import {
  createInitialConversation,
  createNoReplyReminder,
  processCustomerMessage
} from "./engine.js";

const now = new Date("2026-03-16T05:30:00.000Z");
const context: NdrContext = {
  customerKey: "opaque-customer-key",
  shipment: {
    awb: "TEST-AWB",
    brand: "Test Brand",
    paymentMode: "COD",
    codAmount: 100,
    customer: { preferredLanguage: "en" },
    address: {},
    items: []
  },
  ndrEvent: {
    id: "test-ndr",
    awb: "TEST-AWB",
    reason: "ADDRESS_ISSUE",
    attemptNumber: 1,
    attemptedAt: now.toISOString()
  }
};

function createConversation(
  reason: NdrContext["ndrEvent"]["reason"] = "CUSTOMER_NOT_REACHABLE",
  language: Conversation["language"] = "en"
): Conversation {
  return {
    ...createInitialConversation(
      {
        ...context,
        shipment: {
          ...context.shipment,
          customer: { preferredLanguage: language }
        },
        ndrEvent: { ...context.ndrEvent, reason }
      },
      "00000000-0000-4000-8000-000000000001",
      now
    ),
    language
  };
}

describe("conversation engine", () => {
  it("starts in the customer's known language and asks only for missing address fields", () => {
    const addressContext: NdrContext = {
      ...context,
      shipment: {
        ...context.shipment,
        address: { houseNumber: "12", pincode: "560001" }
      }
    };
    const conversation = createInitialConversation(
      addressContext,
      "00000000-0000-4000-8000-000000000001",
      now
    );
    expect(conversation.messages[0]?.text).toContain("landmark");
    expect(conversation.messages[0]?.text).not.toContain("house number");
    expect(conversation.messages[0]?.text).not.toContain("pincode");
  });

  it("transitions STOP to permanent suppression with one acknowledgement", () => {
    const original = createConversation();
    const result = processCustomerMessage(original, "STOP", now);
    expect(result.conversation.state).toBe("opted_out");
    expect(result.conversation.outcome?.type).toBe("customer_opted_out");
    expect(result.assistantMessages).toHaveLength(1);
    expect(
      processCustomerMessage(result.conversation, "Hello again", now).assistantMessages
    ).toHaveLength(0);
  });

  it("closes politely for abuse and clear refusal", () => {
    const abusive = processCustomerMessage(createConversation(), "This is useless", now);
    expect(abusive.conversation.state).toBe("closed");
    expect(abusive.conversation.outcome?.type).toBe("customer_abusive");
    expect(abusive.assistantMessages[0]?.text).toContain("sorry");

    const refused = processCustomerMessage(
      createConversation(),
      "I don't want this order",
      now
    );
    expect(refused.conversation.state).toBe("closed");
    expect(refused.conversation.outcome?.type).toBe("customer_refused");
    expect(refused.assistantMessages[0]?.text).toContain("Understood");
    expect(refused.pendingAction).toBeUndefined();
  });

  it("routes cancellation to an operator without confirming cancellation or RTO", () => {
    const result = processCustomerMessage(
      createConversation(),
      "Please cancel my order",
      now
    );
    expect(result.conversation.state).toBe("human_takeover");
    expect(result.conversation.outcome?.type).toBe("human_intervention_required");
    expect(result.conversation.outcome?.reason).toBe("customer_requested_cancellation");
    expect(result.pendingAction).toBeUndefined();
    expect(result.assistantMessages[0]?.text).toContain("haven’t cancelled");
  });

  it("politely closes after a customer says thanks without recording a refusal", () => {
    const result = processCustomerMessage(
      createConversation("CUSTOMER_NOT_REACHABLE", "ta"),
      "நன்றி",
      now
    );
    expect(result.conversation.state).toBe("closed");
    expect(result.conversation.outcome).toBeUndefined();
    expect(result.assistantMessages[0]?.text).toContain("புரிந்தது");
  });

  it("uses the previous scheduling offer to interpret a short affirmative reply", () => {
    const result = processCustomerMessage(createConversation(), "Yes", now);
    expect(result.conversation.state).toBe("awaiting_customer");
    expect(result.conversation.outcome?.type).toBe("reattempt_scheduled");
    expect(result.conversation.outcome?.confirmed).toBe(false);
    expect(result.pendingAction).toBeUndefined();
    expect(result.assistantMessages[0]?.text).toContain("date");
  });

  it("allows STOP to override an already closed conversation", () => {
    const refused = processCustomerMessage(
      createConversation(),
      "No thanks",
      now
    );
    const stopped = processCustomerMessage(
      refused.conversation,
      "STOP",
      now
    );
    expect(stopped.conversation.state).toBe("opted_out");
    expect(stopped.conversation.outcome?.type).toBe("customer_opted_out");
    expect(stopped.assistantMessages).toHaveLength(1);
  });

  it("asks only for missing reattempt details and emits an executable outcome", () => {
    const first = processCustomerMessage(createConversation(), "In 3 days", now);
    expect(first.conversation.state).toBe("awaiting_customer");
    expect(first.conversation.outcome?.type).toBe("reattempt_scheduled");
    expect(first.conversation.outcome?.scheduledDate).toBe("2026-03-19");
    expect(first.assistantMessages[0]?.text).toContain("morning, afternoon");

    const completed = processCustomerMessage(first.conversation, "Morning", now);
    expect(completed.conversation.state).toBe("active");
    expect(completed.conversation.outcome?.type).toBe("reattempt_scheduled");
    expect(completed.conversation.outcome?.confirmed).toBe(false);
    expect(completed.pendingAction?.type).toBe("reattempt_scheduled");
    expect(completed.assistantMessages).toHaveLength(0);
  });

  it("handles English, Hindi, Hinglish, Tamil, and unknown language selection", () => {
    for (const language of ["en", "hi", "hinglish", "ta"] as const) {
      const result = processCustomerMessage(
        createConversation("CUSTOMER_NOT_REACHABLE", language),
        "Can I get a new delivery slot?",
        now
      );
      expect(result.assistantMessages[0]?.text.length).toBeGreaterThan(0);
    }

    const unknown = createConversation("CUSTOMER_NOT_REACHABLE", "unknown");
    const hindiReply = processCustomerMessage(unknown, "मुझे कल चाहिए", now);
    expect(hindiReply.conversation.language).toBe("hi");
    expect(hindiReply.assistantMessages[0]?.text).toContain("समय");
  });

  it("sends one reminder and then hands the conversation to a human", () => {
    const initial = createConversation();
    const reminder = createNoReplyReminder(initial, now);
    expect(reminder.conversation.reminderCount).toBe(1);
    expect(reminder.assistantMessages).toHaveLength(1);
    const second = createNoReplyReminder(reminder.conversation, now);
    expect(second.conversation.state).toBe("human_takeover");
    expect(second.assistantMessages).toHaveLength(0);
  });

  it("never promises a payment link or marks a requested change as completed", () => {
    const prepaid = processCustomerMessage(createConversation(), "Can I pay online?", now);
    expect(prepaid.conversation.state).toBe("active");
    expect(prepaid.conversation.outcome?.type).toBe("switch_to_prepaid");
    expect(prepaid.pendingAction?.type).toBe("switch_to_prepaid");
    expect(prepaid.assistantMessages).toHaveLength(0);
  });

  it("records landmark collection, RTO intent, and no-reply escalation distinctly", () => {
    const address = processCustomerMessage(
      createConversation("ADDRESS_ISSUE"),
      "Landmark near the station",
      now
    );
    expect(address.conversation.outcome?.type).toBe("landmark_collected");
    expect(address.conversation.state).toBe("awaiting_customer");

    const rto = processCustomerMessage(createConversation(), "Please return it", now);
    expect(rto.conversation.outcome?.type).toBe("rto_confirmed");
    expect(rto.conversation.state).toBe("active");
    expect(rto.pendingAction?.type).toBe("rto_confirmed");
    expect(rto.assistantMessages).toHaveLength(0);

    const first = createNoReplyReminder(createConversation(), now);
    const second = createNoReplyReminder(first.conversation, now);
    expect(second.conversation.outcome?.type).toBe("customer_unreachable");
  });

  it("collects address line, landmark, and pincode across separate messages without confirming a write", () => {
    const first = processCustomerMessage(
      createConversation("ADDRESS_ISSUE"),
      "Corrected address: Flat 4B, 2nd Cross Road",
      now
    );
    expect(first.conversation.state).toBe("awaiting_customer");
    expect(first.conversation.outcome?.type).toBe("address_corrected");
    expect(first.conversation.outcome?.confirmed).toBe(false);
    expect(first.assistantMessages[0]?.text).toContain("landmark");
    expect(first.assistantMessages[0]?.text).toContain("pincode");

    const second = processCustomerMessage(
      first.conversation,
      "Landmark: Metro Station",
      now
    );
    expect(second.conversation.outcome?.address).toMatchObject({
      line1: "Flat 4B, 2nd Cross Road",
      landmark: "Metro Station"
    });
    expect(second.conversation.state).toBe("awaiting_customer");
    expect(second.assistantMessages[0]?.text).toContain("pincode");

    const third = processCustomerMessage(second.conversation, "Pincode 560001", now);
    expect(third.conversation.outcome?.type).toBe("address_corrected");
    expect(third.conversation.outcome?.address).toEqual({
      line1: "Flat 4B, 2nd Cross Road",
      houseNumber: "4B",
      landmark: "Metro Station",
      pincode: "560001"
    });
    expect(third.conversation.outcome?.confirmed).toBe(false);
    expect(third.pendingAction).toBeUndefined();
    expect(third.conversation.state).toBe("awaiting_customer");
    const confirmed = processCustomerMessage(third.conversation, "Yes", now);
    expect(confirmed.pendingAction?.type).toBe("address_corrected");
  });

  it("appends additional address-line details and honors an explicit correction", () => {
    const first = processCustomerMessage(
      createConversation("ADDRESS_ISSUE"),
      "Address line 1: Flat 4B",
      now
    );
    const second = processCustomerMessage(
      first.conversation,
      "2nd Cross Road",
      now
    );
    expect(second.conversation.outcome?.address?.line1).toBe(
      "Flat 4B, 2nd Cross Road"
    );

    const corrected = processCustomerMessage(
      second.conversation,
      "Corrected address line 1: 27 Cedar Lane",
      now
    );
    expect(corrected.conversation.outcome?.address?.line1).toBe("27 Cedar Lane");
    expect(corrected.conversation.outcome?.confirmed).toBe(false);
    expect(corrected.pendingAction).toBeUndefined();
  });

  it("asks for the missing address line after landmark-only or ambiguous details", () => {
    const landmark = processCustomerMessage(
      createConversation("ADDRESS_ISSUE"),
      "Near the City Library",
      now
    );
    expect(landmark.conversation.outcome?.type).toBe("landmark_collected");
    expect(landmark.conversation.outcome?.address).toEqual({
      landmark: "the City Library"
    });
    expect(landmark.conversation.outcome?.confirmed).toBe(false);
    expect(landmark.assistantMessages[0]?.text).toContain("street/address line");

    const unclear = processCustomerMessage(
      createConversation("ADDRESS_ISSUE"),
      "I am not sure",
      now
    );
    expect(unclear.conversation.outcome).toBeUndefined();
    expect(unclear.conversation.state).toBe("awaiting_customer");
    expect(unclear.assistantMessages[0]?.text).toContain("house number");
  });

  it("keeps an invalid pincode pending and never presents address details as verified", () => {
    const result = processCustomerMessage(
      createConversation("ADDRESS_ISSUE"),
      "Pincode 123",
      now
    );
    expect(result.conversation.outcome?.address).toEqual({ pincode: "123" });
    expect(result.conversation.outcome?.confirmed).toBe(false);
    expect(result.pendingAction).toBeUndefined();
    expect(result.assistantMessages[0]?.text).toContain("6-digit pincode");
  });

  it("hands repeated off-topic messages to a person instead of looping", () => {
    const first = processCustomerMessage(createConversation(), "What is the weather?", now);
    const second = processCustomerMessage(first.conversation, "Tell me about cricket", now);
    const third = processCustomerMessage(second.conversation, "A movie recommendation?", now);
    expect(first.conversation.state).toBe("awaiting_customer");
    expect(second.conversation.state).toBe("awaiting_customer");
    expect(third.conversation.state).toBe("human_takeover");
    expect(third.conversation.outcome?.type).toBe("human_intervention_required");
  });
});
