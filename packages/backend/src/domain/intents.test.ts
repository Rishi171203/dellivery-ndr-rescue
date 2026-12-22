import { describe, expect, it } from "vitest";
import { detectIntent, detectLanguage } from "./intents.js";

const now = new Date("2026-03-16T05:30:00.000Z");

describe("multilingual intent detection", () => {
  it.each([
    ["Please stop messaging me", "en"],
    ["संदेश मत भेजो", "hi"],
    ["Stop message mat karo", "hinglish"],
    ["நிறுத்து", "ta"]
  ] as const)("detects opt-out in %s", (text, language) => {
    expect(detectIntent(text, language, now).type).toBe("stop");
  });

  it.each([
    ["Tomorrow morning works", "en", "2026-03-17", "morning"],
    ["कल शाम", "hi", "2026-03-17", "evening"],
    ["Parso subah", "hinglish", "2026-03-18", "morning"],
    ["நாளை மாலை", "ta", "2026-03-17", "evening"]
  ] as const)("extracts reattempt details from %s", (text, language, date, slot) => {
    expect(detectIntent(text, language, now, {
      previousAssistantText: "Would you like to choose another delivery slot?"
    })).toEqual({
      type: "reattempt_request",
      date,
      slot
    });
  });

  it("detects language from an unknown-language conversation", () => {
    expect(detectLanguage("कल सुबह")).toBe("hi");
    expect(detectLanguage("kal subah")).toBe("hinglish");
    expect(detectLanguage("நாளை காலை")).toBe("ta");
  });

  it("collects a pincode without treating it as serviceability approval", () => {
    expect(detectIntent("Pincode 560001", "en", now)).toEqual({
      type: "address_update",
      address: { pincode: "560001" }
    });
  });

  it("recognizes dispute, abuse, refusal, and prepaid requests", () => {
    expect(detectIntent("I never ordered this", "en").type).toBe("order_dispute");
    expect(detectIntent("This is useless", "en").type).toBe("abusive");
    expect(detectIntent("I don't want this order", "en").type).toBe("refusal");
    expect(detectIntent("Please return it", "en").type).toBe("rto_request");
    expect(detectIntent("Can I pay online?", "en").type).toBe("prepaid_request");
  });

  it.each([
    ["nahi chahiye", "hinglish"],
    ["मुझे नहीं चाहिए", "hi"],
    ["வேண்டாம்", "ta"]
  ] as const)("recognizes a declined recovery in %s", (text, language) => {
    expect(detectIntent(text, language).type).toBe("refusal");
  });

  it.each([
    ["order cancel karo", "hinglish"],
    ["ऑर्डर रद्द करें", "hi"],
    ["ஆர்டரை ரத்து செய்யுங்கள்", "ta"]
  ] as const)("separates cancellation from RTO in %s", (text, language) => {
    expect(detectIntent(text, language).type).toBe("cancellation_request");
  });

  it.each([
    ["online pay karna hai", "hinglish"],
    ["प्रीपेड में बदलें", "hi"],
    ["முன்பணம் செலுத்த வேண்டும்", "ta"]
  ] as const)("recognizes prepaid intent in %s", (text, language) => {
    expect(detectIntent(text, language).type).toBe("prepaid_request");
  });

  it("collects labelled address fields across scripts", () => {
    expect(
      detectIntent("मकान नंबर 12, नज़दीक मंदिर, पिनकोड 560001", "hi")
    ).toEqual({
      type: "address_update",
      address: {
        pincode: "560001",
        houseNumber: "12",
        line1: "12",
        landmark: "मंदिर"
      }
    });
    expect(
      detectIntent("வீட்டு எண் 12, அருகில் கோவில், அஞ்சல் குறியீடு 560001", "ta")
    ).toEqual({
      type: "address_update",
      address: {
        pincode: "560001",
        houseNumber: "12",
        line1: "12",
        landmark: "கோவில்"
      }
    });
  });

  it("extracts a labeled address line separately from landmark and pincode", () => {
    expect(
      detectIntent(
        "Address line 1: 12 Main Road, Landmark: Clock Tower, Pincode: 560001",
        "en"
      )
    ).toEqual({
      type: "address_update",
      address: {
        line1: "12 Main Road",
        pincode: "560001",
        landmark: "Clock Tower"
      },
      replaceLine1: true
    });
  });

  it("marks explicit address corrections so stale line details can be replaced", () => {
    expect(
      detectIntent(
        "Corrected address line 1: 27 Cedar Lane",
        "en",
        now,
        { addressCollection: true }
      )
    ).toEqual({
      type: "address_update",
      address: { line1: "27 Cedar Lane" },
      replaceLine1: true
    });
  });

  it.each([
    [
      "Corrected address: Flat 4B, 2nd Cross Road, Green Park, near Metro Station, Pincode 560001",
      "en",
      {
        line1: "Flat 4B, 2nd Cross Road, Green Park",
        houseNumber: "4B",
        landmark: "Metro Station",
        pincode: "560001"
      },
      true
    ],
    [
      "मेरा नया पता: मकान नंबर 12, एमजी रोड, लैंडमार्क: बस स्टैंड, पिनकोड 560001",
      "hi",
      {
        line1: "मकान नंबर 12, एमजी रोड",
        houseNumber: "12",
        landmark: "बस स्टैंड",
        pincode: "560001"
      },
      true
    ],
    [
      "Mera address hai Flat 12, MG Road, ke paas City Library, pincode 560001",
      "hinglish",
      {
        line1: "Flat 12, MG Road",
        houseNumber: "12",
        landmark: "City Library",
        pincode: "560001"
      },
      true
    ],
    [
      "புதிய முகவரி: வீட்டு எண் 12, அண்ணா தெரு, அருகில் கோவில், அஞ்சல் குறியீடு 560001",
      "ta",
      {
        line1: "வீட்டு எண் 12, அண்ணா தெரு",
        houseNumber: "12",
        landmark: "கோவில்",
        pincode: "560001"
      },
      true
    ]
  ] as const)("extracts address line and landmark separately for %s", (text, language, address, replaceLine1) => {
    expect(detectIntent(text, language, now, { addressCollection: true })).toEqual({
      type: "address_update",
      address,
      ...(replaceLine1 ? { replaceLine1: true } : {})
    });
  });

  it("recognizes a landmark-only reply without treating it as the address line", () => {
    expect(
      detectIntent("Near the City Library", "en", now, {
        addressCollection: true
      })
    ).toEqual({
      type: "address_update",
      address: { landmark: "the City Library" }
    });
  });

  it("extracts locality and nearby landmarks from natural address fragments", () => {
    expect(
      detectIntent("Green Park, close to the City Library", "en")
    ).toEqual({
      type: "address_update",
      address: {
        line1: "Green Park",
        landmark: "the City Library"
      }
    });
    expect(
      detectIntent("முகவரி: வீட்டு எண் 12, அருகில் கோவில்", "ta")
    ).toMatchObject({
      type: "address_update",
      address: { line1: "வீட்டு எண் 12", houseNumber: "12", landmark: "கோவில்" }
    });
  });

  it("keeps a pincode-only reply out of line 1 and preserves invalid values for validation", () => {
    expect(
      detectIntent("Pincode 123", "en", now, { addressCollection: true })
    ).toEqual({
      type: "address_update",
      address: { pincode: "123" }
    });
  });

  it("extracts a locality line only when it has an address cue", () => {
    expect(
      detectIntent("Green Park Colony", "en", now, { addressCollection: true })
    ).toEqual({
      type: "address_update",
      address: { line1: "Green Park Colony" }
    });
    expect(
      detectIntent("What time is delivery?", "en", now, { addressCollection: true }).type
    ).toBe("unknown");
  });

  it("does not interpret ordinary Hinglish delivery wording as a house address", () => {
    expect(detectIntent("Delivery ghar par hi de dena", "hinglish").type).toBe(
      "unknown"
    );
    expect(detectIntent("Ghar number 12, MG Road", "hinglish").type).toBe(
      "address_update"
    );
  });

  it("does not interpret a generic delivery question as a reschedule request", () => {
    expect(detectIntent("What does delivery status mean?", "en").type).toBe("unknown");
    expect(detectIntent("Can I get a new delivery slot?", "en").type).toBe(
      "reattempt_request"
    );
  });

  it("treats an affirmative reply as willingness only after a scheduling offer", () => {
    expect(detectIntent("Yes", "en").type).toBe("unknown");
    expect(
      detectIntent("Yes", "en", now, {
        previousAssistantText: "Would you like to choose another delivery slot?"
      })
    ).toEqual({ type: "reattempt_request" });
  });

  it("treats a short negative as refusal only when responding to an offer", () => {
    expect(detectIntent("No", "en").type).toBe("unknown");
    expect(
      detectIntent("No", "en", now, {
        previousAssistantText: "Would you like to choose another delivery slot?"
      }).type
    ).toBe("refusal");
    expect(
      detectIntent("இல்லை", "ta", now, {
        previousAssistantText: "வேறு நேரத்தைத் தேர்வு செய்ய விரும்புகிறீர்களா?"
      }).type
    ).toBe("refusal");
    expect(
      detectIntent("Nahi, thanks", "hinglish", now, {
        previousAssistantText: "Would you like prepaid options?"
      }).type
    ).toBe("refusal");
  });

  it("does not mistake a question about a date for acceptance and recognizes thanks", () => {
    const offer = "Would you like to choose another delivery slot?";
    expect(detectIntent("Tomorrow?", "en", now, {
      previousAssistantText: offer
    }).type).toBe("unknown");
    expect(detectIntent("धन्यवाद", "hi").type).toBe("polite_close");
    expect(detectIntent("நன்றி", "ta").type).toBe("polite_close");
  });

  it("recognizes multilingual scheduling offers without treating questions as acceptance", () => {
    expect(detectIntent("हाँ", "hi", now, {
      previousAssistantText: "क्या आप दूसरा डिलीवरी समय चुनना चाहेंगे?"
    }).type).toBe("reattempt_request");
    expect(detectIntent("ஆம்", "ta", now, {
      previousAssistantText: "எந்த நாள், நேரம் உங்களுக்கு ஏற்றது?"
    }).type).toBe("reattempt_request");
    expect(detectIntent("நாளை?", "ta", now, {
      previousAssistantText: "வேறு நேரத்தைத் தேர்வு செய்ய விரும்புகிறீர்களா?"
    }).type).toBe("unknown");
  });
});
