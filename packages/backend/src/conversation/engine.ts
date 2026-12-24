import { randomUUID } from "node:crypto";
import type {
  Conversation,
  ConversationMessage,
  ConversationState,
  DeliveryFailureReason,
  DeliverySlot,
  ShipmentAddress,
  StructuredOutcome,
  SupportedLanguage
} from "@dellivery/shared";
import type { NdrContext } from "../integrations/tms/client.js";
import {
  detectIntent,
  detectLanguage,
  isAddressCollectionPrompt,
  type IntentContext
} from "../domain/intents.js";
import {
  missingAddressFields,
  nextReattemptDate,
  validateReattempt,
  type MissingAddressField
} from "../domain/validation.js";
import { transitionConversation } from "../domain/transitions.js";

export interface EngineResult {
  conversation: Conversation;
  assistantMessages: ConversationMessage[];
  pendingAction?: StructuredOutcome;
}

function message(
  role: ConversationMessage["role"],
  text: string,
  now: Date,
  sourceMessageId?: string
) {
  return {
    id: randomUUID(),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    role,
    text,
    createdAt: now.toISOString()
  } satisfies ConversationMessage;
}

function localized(
  language: SupportedLanguage,
  text: Record<Exclude<SupportedLanguage, "unknown">, string>
): string {
  if (language === "unknown") return text.en;
  return text[language];
}

function initialText(
  reason: DeliveryFailureReason,
  language: SupportedLanguage,
  context: NdrContext
): string {
  if (language === "unknown") {
    return "Hello! I can help with this delivery. Reply in English, हिन्दी, Hinglish, or தமிழ்.";
  }
  if (reason === "ADDRESS_ISSUE") {
    const missing = missingAddressFields(context.shipment.address);
    if (missing.length === 0) {
      return localized(language, {
        en: "We could not complete delivery. Is the saved address correct, or would you like to update it?",
        hi: "डिलीवरी पूरी नहीं हो सकी। क्या दिया गया पता सही है, या आप इसे बदलना चाहेंगे?",
        hinglish: "Delivery nahi ho paayi. Kya saved address sahi hai, ya aap update karna chahenge?",
        ta: "விநியோகம் முடியவில்லை. சேமித்த முகவரி சரியா, அல்லது மாற்ற வேண்டுமா?"
      });
    }
    return addressQuestion(language, missing);
  }
  const prompts: Record<DeliveryFailureReason, string> = {
    CUSTOMER_NOT_REACHABLE: localized(language, {
      en: "We could not complete your delivery. Would you like to choose another delivery slot?",
      hi: "आपकी डिलीवरी पूरी नहीं हो सकी। क्या आप दूसरा डिलीवरी समय चुनना चाहेंगे?",
      hinglish: "Delivery nahi ho paayi. Kya aap doosra delivery slot choose karna chahenge?",
      ta: "உங்கள் விநியோகம் முடியவில்லை. வேறு நேரத்தைத் தேர்வு செய்ய விரும்புகிறீர்களா?"
    }),
    ADDRESS_ISSUE: "",
    FUTURE_DELIVERY_REQUESTED: localized(language, {
      en: "We can help arrange another delivery attempt. Which day and slot work for you?",
      hi: "हम दूसरी डिलीवरी की व्यवस्था में मदद कर सकते हैं। कौन-सा दिन और समय ठीक रहेगा?",
      hinglish: "Hum doosri delivery arrange karne mein madad kar sakte hain. Kaunsa din aur slot theek rahega?",
      ta: "மறுமுறை விநியோகத்தை ஏற்பாடு செய்யலாம். எந்த நாள், நேரம் உங்களுக்கு ஏற்றது?"
    }),
    CUSTOMER_REFUSED: localized(language, {
      en: "We could not complete delivery. Would you like help from our operations team?",
      hi: "डिलीवरी पूरी नहीं हो सकी। क्या आप हमारी ऑपरेशन्स टीम से मदद चाहेंगे?",
      hinglish: "Delivery nahi ho paayi. Kya aap operations team se madad chahenge?",
      ta: "விநியோகம் முடியவில்லை. எங்கள் செயல்பாட்டுக் குழுவின் உதவி வேண்டுமா?"
    }),
    COD_NOT_READY: localized(language, {
      en: "We could not complete the cash-on-delivery order. Would you like the operations team to explain prepaid options?",
      hi: "कैश-ऑन-डिलीवरी पूरी नहीं हो सकी। क्या ऑपरेशन्स टीम प्रीपेड विकल्प समझाए?",
      hinglish: "COD delivery nahi ho paayi. Kya operations team prepaid options samjha de?",
      ta: "பணம் செலுத்தி பெறும் விநியோகம் முடியவில்லை. முன்பணம் செலுத்தும் விருப்பங்களைச் செயல்பாட்டுக் குழு விளக்கவா?"
    }),
    UNKNOWN: localized(language, {
      en: "I can help with a delivery time, address correction, or prepaid options. What would you like help with?",
      hi: "मैं डिलीवरी समय, पता सुधार, या प्रीपेड विकल्पों में मदद कर सकता हूँ। आपको किसमें मदद चाहिए?",
      hinglish: "Main delivery time, address correction, ya prepaid options mein help kar sakta hoon. Aapko kya chahiye?",
      ta: "விநியோக நேரம், முகவரி திருத்தம் அல்லது முன்பணம் செலுத்தும் விருப்பங்களில் உதவலாம். எது வேண்டும்?"
    })
  };
  return prompts[reason];
}

function addressQuestion(
  language: SupportedLanguage,
  missing: ReturnType<typeof missingAddressFields>
): string {
  const names: Record<
    MissingAddressField,
    Record<Exclude<SupportedLanguage, "unknown">, string>
  > = {
    houseNumber: {
      en: "house number or street/address line",
      hi: "मकान नंबर या सड़क/पता",
      hinglish: "house/flat number ya street/address line",
      ta: "வீட்டு எண் அல்லது தெரு/முகவரி விவரம்"
    },
    landmark: {
      en: "landmark",
      hi: "नज़दीकी पहचान",
      hinglish: "landmark",
      ta: "அருகிலுள்ள அடையாளம்"
    },
    pincode: {
      en: "6-digit pincode",
      hi: "6 अंकों का पिनकोड",
      hinglish: "6-digit pincode",
      ta: "6 இலக்க அஞ்சல் குறியீடு"
    }
  };
  const fields = missing.map((field) => names[field][language === "unknown" ? "en" : language]);
  return localized(language, {
    en: `Please share the missing ${fields.join(" and ")} so the address can be checked.`,
    hi: `पता जाँचने के लिए कृपया ${fields.join(" और ")} साझा करें।`,
    hinglish: `Address check ke liye please missing ${fields.join(" aur ")} share karein.`,
    ta: `முகவரியைச் சரிபார்க்க விடுபட்ட ${fields.join(" மற்றும் ")}-ஐ பகிரவும்.`
  });
}

export function createInitialConversation(
  context: NdrContext,
  id: string,
  now: Date = new Date(),
  optedOut = false
): Conversation {
  const language = context.shipment.customer.preferredLanguage ?? "unknown";
  const conversation: Conversation = {
    id,
    awb: context.shipment.awb,
    brand: context.shipment.brand,
    customerKey: context.customerKey,
    state: optedOut ? "opted_out" : "new",
    language,
    failureReason: context.ndrEvent.reason,
    messages: [],
    reminderCount: 0,
    version: 0,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString()
  };
  if (optedOut) return conversation;
  const active = transitionConversation(conversation, "active", now);
  return {
    ...active,
    messages: [message("assistant", initialText(context.ndrEvent.reason, language, context), now)]
  };
}

function appendMessage(
  conversation: Conversation,
  role: ConversationMessage["role"],
  text: string,
  now: Date,
  sourceMessageId?: string
): Conversation {
  return {
    ...conversation,
    messages: [...conversation.messages, message(role, text, now, sourceMessageId)],
    updatedAt: now.toISOString()
  };
}

function setState(
  conversation: Conversation,
  state: ConversationState,
  now: Date
): Conversation {
  return conversation.state === state
    ? { ...conversation, updatedAt: now.toISOString() }
    : transitionConversation(conversation, state, now);
}

function withOutcome(
  conversation: Conversation,
  outcome: StructuredOutcome
): Conversation {
  return { ...conversation, outcome };
}

function addressConfirmationText(language: SupportedLanguage): string {
  return localized(language, {
    en: "Please confirm you want this corrected address checked and submitted.",
    hi: "कृपया पुष्टि करें कि इस सुधारे गए पते की जाँच करके इसे भेजा जाए।",
    hinglish: "Please confirm karein ki corrected address check karke submit karein.",
    ta: "திருத்திய முகவரியைச் சரிபார்த்து சமர்ப்பிக்க விரும்புகிறீர்களா என்பதை உறுதிப்படுத்தவும்."
  });
}

function mergeAddress(
  previous: ShipmentAddress,
  incoming: Partial<ShipmentAddress>,
  replaceLine1 = false
): ShipmentAddress {
  const merged: ShipmentAddress = { ...previous, ...incoming };
  const oldLine = previous.line1?.trim();
  const newLine = incoming.line1?.trim();
  if (replaceLine1) {
    if (!newLine) delete merged.line1;
    return merged;
  }
  if (oldLine && newLine) {
    const oldNormalized = oldLine.toLocaleLowerCase();
    const newNormalized = newLine.toLocaleLowerCase();
    if (newNormalized.includes(oldNormalized)) {
      merged.line1 = newLine;
    } else if (oldNormalized.includes(newNormalized)) {
      merged.line1 = oldLine;
    } else {
      merged.line1 = `${oldLine}, ${newLine}`;
    }
  }
  return merged;
}

function scheduleMissingText(
  language: SupportedLanguage, missing: Array<"date" | "slot">, now: Date
): string {
  const date = nextReattemptDate(now);
  const onlySlot = missing.length === 1 && missing[0] === "slot";
  return localized(language, {
    en: onlySlot ? "Please choose morning, afternoon, or evening." :
      `Please share the date ${date} if it works for you and choose morning, afternoon, or evening.`,
    hi: onlySlot ? "कृपया सुबह, दोपहर या शाम का समय चुनें।" :
      `कृपया तारीख ${date} ठीक हो तो बताएं और सुबह, दोपहर या शाम का समय चुनें।`,
    hinglish: onlySlot ? "Please morning, afternoon, ya evening slot choose karein." :
      `Agar ${date} theek hai toh please date aur morning/afternoon/evening slot bata dein.`,
    ta: onlySlot ? "காலை, மதியம் அல்லது மாலை நேரத்தைத் தேர்வு செய்யுங்கள்." :
      `${date} ஏற்றதாக இருந்தால் தேதியையும் காலை, மதியம் அல்லது மாலை நேரத்தையும் சொல்லுங்கள்.`
  });
}

export function processCustomerMessage(
  original: Conversation,
  text: string,
  now: Date = new Date(),
  sourceMessageId?: string,
  policy: Pick<IntentContext, "additionalOptOutPhrases"> = {}
): EngineResult {
  let conversation = appendMessage(original, "customer", text, now, sourceMessageId);
  const language =
    original.language === "unknown" ? detectLanguage(text) : original.language;
  const previousAssistantText = [...original.messages]
    .reverse()
    .find((item) => item.role === "assistant")?.text;
  const collectingAddress =
    original.outcome?.type === "address_corrected" ||
    original.outcome?.type === "landmark_collected" ||
    isAddressCollectionPrompt(previousAssistantText ?? "");
  const intent = detectIntent(
    text,
    language,
    now,
    {
      ...(previousAssistantText ? { previousAssistantText } : {}),
      ...(collectingAddress ? { addressCollection: true } : {}),
      ...(original.state === "awaiting_customer" && isAddressCollectionPrompt(previousAssistantText ?? "") &&
        (original.outcome?.type === "address_corrected" || original.outcome?.type === "landmark_collected")
        ? (() => {
            const missing = missingAddressFields(original.outcome?.address ?? {});
            return missing.length === 1 && missing[0] ? { addressExpectedField: missing[0] } : {};
          })() : {}),
      ...(original.state === "awaiting_customer" && original.outcome?.type === "address_corrected" &&
        previousAssistantText?.split("\n")[0] === addressConfirmationText(language) ? { addressConfirmation: true } : {}),
      ...(policy.additionalOptOutPhrases
        ? { additionalOptOutPhrases: policy.additionalOptOutPhrases }
        : {})
    }
  );
  if (intent.type === "stop") {
    conversation = withOutcome(conversation, {
      type: "customer_opted_out",
      confirmed: true
    });
    conversation = setState(conversation, "opted_out", now);
    const acknowledgement = message("assistant", localized(language, {
      en: "You are opted out. We will not send further messages.",
      hi: "आपको संदेशों से बाहर कर दिया गया है। हम आगे संदेश नहीं भेजेंगे।",
      hinglish: "Aap opt out ho gaye hain. Hum aur messages nahi bhejenge.",
      ta: "நீங்கள் விலகியுள்ளீர்கள். இனி செய்திகள் அனுப்பமாட்டோம்."
    }), now);
    conversation = { ...conversation, language, messages: [...conversation.messages, acknowledgement] };
    return { conversation, assistantMessages: [acknowledgement] };
  }

  if (
    original.state === "human_takeover" ||
    original.state === "opted_out" ||
    original.state === "resolved" ||
    original.state === "closed"
  ) {
    return { conversation, assistantMessages: [] };
  }

  conversation = { ...conversation, language };
  let response = "";
  let pendingAction: StructuredOutcome | undefined;
  switch (intent.type) {
    case "abusive":
      conversation = withOutcome(conversation, {
        type: "customer_abusive",
        confirmed: true
      });
      conversation = setState(conversation, "closed", now);
      response = localized(language, {
        en: "I’m sorry this has been frustrating. I’ll ask our operations team to follow up.",
        hi: "इस परेशानी के लिए खेद है। हमारी ऑपरेशन्स टीम आगे मदद करेगी।",
        hinglish: "Pareshani ke liye sorry. Hamari operations team aage madad karegi.",
        ta: "இந்த சிரமத்திற்கு மன்னிக்கவும். எங்கள் செயல்பாட்டுக் குழு தொடர்ந்தும் உதவும்."
      });
      break;
    case "polite_close":
      conversation = setState(conversation, "closed", now);
      response = localized(language, {
        en: "Understood, thank you. I’ll close this conversation here.",
        hi: "समझ गया, धन्यवाद। हम यह बातचीत यहीं समाप्त करेंगे।",
        hinglish: "Understood, samajh gaya. Thanks; I’ll close this conversation here.",
        ta: "புரிந்தது, நன்றி. இந்த உரையாடலை இங்கே முடிக்கிறோம்."
      });
      break;
    case "refusal":
      conversation = withOutcome(conversation, {
        type: "customer_refused",
        confirmed: true
      });
      conversation = setState(conversation, "closed", now);
      response = localized(language, {
        en: "Understood. Thanks for letting us know. I’ll close this conversation here.",
        hi: "समझ गया। बताने के लिए धन्यवाद। हम यह बातचीत यहीं समाप्त करेंगे।",
        hinglish: "Understood, samajh gaya. Thanks for letting us know; I’ll close this conversation here.",
        ta: "புரிந்தது. தெரிவித்ததற்கு நன்றி. இந்த உரையாடலை இங்கே முடிக்கிறோம்."
      });
      break;
    case "cancellation_request":
      conversation = withOutcome(conversation, {
        type: "human_intervention_required",
        confirmed: false,
        reason: "customer_requested_cancellation"
      });
      conversation = setState(conversation, "human_takeover", now);
      response = localized(language, {
        en: "I haven’t cancelled the order or changed the delivery. Our operations team will review your request.",
        hi: "ऑर्डर रद्द या डिलीवरी में बदलाव नहीं किया गया है। हमारी ऑपरेशन्स टीम आपके अनुरोध की समीक्षा करेगी।",
        hinglish: "Order cancel ya delivery change nahi hui hai. Operations team aapki request review karegi.",
        ta: "ஆர்டர் ரத்து செய்யப்படவில்லை, விநியோகத்திலும் மாற்றம் செய்யப்படவில்லை. செயல்பாட்டுக் குழு உங்கள் கோரிக்கையை மதிப்பாய்வு செய்யும்."
      });
      break;
    case "rto_request":
      conversation = withOutcome(conversation, {
        type: "rto_confirmed",
        confirmed: false
      });
      conversation = setState(conversation, "active", now);
      pendingAction = conversation.outcome;
      break;
    case "order_dispute":
      conversation = withOutcome(conversation, {
        type: "human_intervention_required",
        confirmed: false,
        reason: "order_dispute"
      });
      conversation = setState(conversation, "human_takeover", now);
      response = localized(language, {
        en: "I won’t make changes to a disputed order. Our operations team will review it.",
        hi: "विवादित ऑर्डर में मैं बदलाव नहीं करूँगा। हमारी ऑपरेशन्स टीम इसकी समीक्षा करेगी।",
        hinglish: "Disputed order mein main changes nahi karunga. Operations team review karegi.",
        ta: "சர்ச்சைக்குரிய ஆர்டரில் மாற்றம் செய்யமாட்டேன். செயல்பாட்டுக் குழு ஆய்வு செய்யும்."
      });
      break;
    case "human_request":
      conversation = withOutcome(conversation, {
        type: "human_intervention_required",
        confirmed: false,
        reason: "customer_requested_operator"
      });
      conversation = setState(conversation, "human_takeover", now);
      response = localized(language, {
        en: "I’ve asked our operations team to take over. No delivery changes have been made.",
        hi: "मैंने ऑपरेशन्स टीम से बातचीत संभालने को कहा है। डिलीवरी में कोई बदलाव नहीं हुआ है।",
        hinglish: "Operations team conversation take over karegi. Delivery mein koi change nahi hua hai.",
        ta: "செயல்பாட்டுக் குழு உரையாடலைத் தொடரும். விநியோகத்தில் மாற்றம் செய்யப்படவில்லை."
      });
      break;
    case "prepaid_request":
      conversation = withOutcome(conversation, {
        type: "switch_to_prepaid",
        confirmed: false
      });
      conversation = setState(conversation, "active", now);
      pendingAction = conversation.outcome;
      break;
    case "address_update": {
      const previous =
        original.outcome?.type === "address_corrected" ||
        original.outcome?.type === "landmark_collected"
          ? original.outcome.address ?? {}
          : {};
      const address = mergeAddress(
        previous,
        intent.address,
        intent.replaceLine1
      );
      const missing = missingAddressFields(address);
      conversation = withOutcome(conversation, {
        type: missing.length > 0 && address.landmark ? "landmark_collected" : "address_corrected",
        confirmed: false,
        address
      });
      if (missing.length > 0) {
        conversation = setState(conversation, "awaiting_customer", now);
        response = addressQuestion(language, missing);
      } else {
        conversation = withOutcome(conversation, {
          type: "address_corrected",
          confirmed: false,
          address
        });
        conversation = setState(conversation, "awaiting_customer", now);
        response = addressConfirmationText(language);
      }
      break;
    }
    case "address_confirm": {
      if (original.outcome?.type === "address_corrected" && original.outcome.address &&
        missingAddressFields(original.outcome.address).length === 0) {
        conversation = setState(conversation, "active", now);
        pendingAction = conversation.outcome;
      }
      break;
    }
    case "reattempt_request": {
      const existing =
        original.outcome?.type === "reattempt_scheduled" ? original.outcome : undefined;
      const date = intent.date ?? existing?.scheduledDate;
      const slot = intent.slot ?? existing?.slot;
        const validation = validateReattempt(date, slot, now);
      if (validation.missing.length > 0) {
        conversation = withOutcome(conversation, {
          type: "reattempt_scheduled",
          confirmed: false,
          ...(date ? { scheduledDate: date } : {}),
          ...(slot ? { slot } : {})
        });
        conversation = setState(conversation, "awaiting_customer", now);
        response = scheduleMissingText(language, validation.missing, now);
      } else if (validation.reason) {
        conversation = setState(conversation, "active", now);
        conversation = withOutcome(conversation, {
          type: "reattempt_scheduled", confirmed: false, ...(slot ? { slot } : {})
        });
        conversation = setState(conversation, "awaiting_customer", now);
        response = scheduleMissingText(language, ["date"], now);
      } else {
        conversation = withOutcome(conversation, {
          type: "reattempt_scheduled",
          confirmed: false,
          ...(date ? { scheduledDate: date } : {}),
          ...(slot ? { slot } : {})
        });
        conversation = setState(conversation, "active", now);
        pendingAction = conversation.outcome;
      }
      break;
    }
    case "unknown":
      if (
        collectingAddress &&
        original.messages.filter((item) => item.role === "customer").length < 2
      ) {
        const existingAddress =
          original.outcome?.type === "address_corrected" ||
          original.outcome?.type === "landmark_collected"
            ? original.outcome.address ?? {}
            : {};
        conversation = setState(conversation, "awaiting_customer", now);
        response = addressQuestion(
          language,
          missingAddressFields(existingAddress)
        );
      } else if (original.messages.filter((item) => item.role === "customer").length >= 2) {
        conversation = withOutcome(conversation, {
          type: "human_intervention_required",
          confirmed: false,
          reason: "repeated_unrecognized_messages"
        });
        conversation = setState(conversation, "human_takeover", now);
        response = localized(language, {
          en: "I’m having trouble understanding. Our operations team will help from here.",
          hi: "मुझे समझने में कठिनाई हो रही है। अब हमारी ऑपरेशन्स टीम मदद करेगी।",
          hinglish: "Mujhe samajhne mein dikkat ho rahi hai. Ab operations team madad karegi.",
          ta: "புரிந்துகொள்வதில் சிரமம் உள்ளது. இனி செயல்பாட்டுக் குழு உதவும்."
        });
      } else {
        conversation = setState(conversation, "awaiting_customer", now);
        response = localized(language, {
          en: "I can help with a new delivery slot, an address correction, or prepaid options. Which do you need?",
          hi: "मैं नया डिलीवरी समय, पता सुधार, या प्रीपेड विकल्पों में मदद कर सकता हूँ। आपको किसकी ज़रूरत है?",
          hinglish: "Main delivery slot, address correction, ya prepaid options mein help kar sakta hoon. Aapko kya chahiye?",
          ta: "புதிய விநியோக நேரம், முகவரி திருத்தம் அல்லது முன்பணம் செலுத்தும் விருப்பங்களில் உதவலாம். எது வேண்டும்?"
        });
      }
      break;
  }

  if (pendingAction) return { conversation, assistantMessages: [], pendingAction };
  if (!response) return { conversation, assistantMessages: [] };
  const assistantMessage = message("assistant", response, now);
  conversation = {
    ...conversation,
    messages: [...conversation.messages, assistantMessage],
    updatedAt: now.toISOString()
  };
  return { conversation, assistantMessages: [assistantMessage] };
}

export function finalizeAction(
  original: Conversation,
  status: "succeeded" | "failed" | "unknown",
  mode: "simulator" | "tms" | undefined,
  now: Date = new Date()
): EngineResult {
  const outcome = original.outcome;
  if (
    !outcome ||
    !["reattempt_scheduled", "address_corrected", "switch_to_prepaid", "rto_confirmed"]
      .includes(outcome.type)
  ) {
    throw new Error("Conversation has no executable outcome");
  }

  const succeeded = status === "succeeded";
  const conversation = withOutcome(
    setState(original, succeeded ? "resolved" : "human_takeover", now),
    {
      ...outcome,
      confirmed: succeeded,
      ...(!succeeded
        ? { reason: status === "unknown" ? "write_outcome_unknown" : "write_rejected" }
        : {})
    }
  );
  const language = conversation.language;
  const simulatorPrefix = mode === "simulator" ? "Simulator: " : "";
  const response = succeeded
    ? localized(language, {
        en: `${simulatorPrefix}${actionSuccessText(outcome.type, outcome.scheduledDate, outcome.slot)}${mode === "simulator" ? " No live TMS update was made." : ""}`,
        hi: `${simulatorPrefix}${actionSuccessHindi(outcome.type)}${mode === "simulator" ? " TMS में कोई वास्तविक बदलाव नहीं किया गया।" : ""}`,
        hinglish: `${simulatorPrefix}${actionSuccessHinglish(outcome.type)}${mode === "simulator" ? " Live TMS mein koi update nahi hua." : ""}`,
        ta: `${simulatorPrefix}${actionSuccessTamil(outcome.type)}${mode === "simulator" ? " உண்மையான TMS மாற்றம் செய்யப்படவில்லை." : ""}`
      })
    : localized(language, {
        en: status === "unknown"
          ? "I could not confirm whether that change reached the delivery system. Operations will review it; I will not retry blindly."
          : "That change was not accepted. Operations will review the request.",
        hi: status === "unknown"
          ? "डिलीवरी सिस्टम में बदलाव हुआ या नहीं, इसकी पुष्टि नहीं हो सकी। ऑपरेशन्स टीम समीक्षा करेगी; मैं बिना पुष्टि दोबारा प्रयास नहीं करूँगा।"
          : "यह बदलाव स्वीकार नहीं हुआ। ऑपरेशन्स टीम अनुरोध की समीक्षा करेगी।",
        hinglish: status === "unknown"
          ? "Delivery system mein change hua ya nahi confirm nahi ho saka. Operations review karegi; main bina verify kiye retry nahi karunga."
          : "Ye change accept nahi hua. Operations team request review karegi.",
        ta: status === "unknown"
          ? "விநியோக அமைப்பில் மாற்றம் ஏற்பட்டதா என்பதை உறுதிப்படுத்த முடியவில்லை. செயல்பாட்டுக் குழு மதிப்பாய்வு செய்யும்; உறுதிப்படுத்தாமல் மீண்டும் முயற்சிக்கமாட்டேன்."
          : "இந்த மாற்றம் ஏற்கப்படவில்லை. செயல்பாட்டுக் குழு கோரிக்கையை மதிப்பாய்வு செய்யும்."
      });
  const assistantMessage = message("assistant", response, now);
  return {
    conversation: {
      ...conversation,
      messages: [...conversation.messages, assistantMessage],
      updatedAt: now.toISOString()
    },
    assistantMessages: [assistantMessage]
  };
}

export function addressValidationReply(
  original: Conversation,
  reason: "invalid_pincode_format" | "unserviceable_pincode" | "verification_unavailable",
  now: Date = new Date()
): EngineResult {
  const language = original.language;
  const response = localized(language, {
    en: reason === "unserviceable_pincode"
      ? "That pincode is not serviceable in this simulator. Please share another six-digit pincode."
      : reason === "invalid_pincode_format"
        ? "Please share a valid six-digit pincode."
        : "I could not verify that address. Operations will review it before any update.",
    hi: reason === "unserviceable_pincode"
      ? "यह पिनकोड सिम्युलेटर में सेवा योग्य नहीं है। कृपया कोई दूसरा छह अंकों का पिनकोड दें।"
      : reason === "invalid_pincode_format"
        ? "कृपया छह अंकों का सही पिनकोड दें।"
        : "पते की पुष्टि नहीं हो सकी। बदलाव से पहले ऑपरेशन्स टीम समीक्षा करेगी।",
    hinglish: reason === "unserviceable_pincode"
      ? "Ye pincode simulator mein serviceable nahi hai. Please doosra 6-digit pincode share karein."
      : reason === "invalid_pincode_format"
        ? "Please valid 6-digit pincode share karein."
        : "Address verify nahi ho saka. Update se pehle operations review karegi.",
    ta: reason === "unserviceable_pincode"
      ? "இந்த அஞ்சல் குறியீடு சிமுலேட்டரில் சேவை செய்யப்படாது. வேறு ஆறு இலக்க குறியீட்டைத் தரவும்."
      : reason === "invalid_pincode_format"
        ? "சரியான ஆறு இலக்க அஞ்சல் குறியீட்டைத் தரவும்."
        : "முகவரியைச் சரிபார்க்க முடியவில்லை. மாற்றத்திற்கு முன் செயல்பாட்டுக் குழு மதிப்பாய்வு செய்யும்."
  });
  const needsCorrection = reason !== "verification_unavailable";
  const conversation = withOutcome(
    setState(original, needsCorrection ? "awaiting_customer" : "human_takeover", now),
    {
      ...(original.outcome ?? { type: "address_corrected" as const, confirmed: false }),
      confirmed: false,
      reason
    }
  );
  const assistantMessage = message("assistant", response, now);
  return {
    conversation: {
      ...conversation,
      messages: [...conversation.messages, assistantMessage],
      updatedAt: now.toISOString()
    },
    assistantMessages: [assistantMessage]
  };
}

function actionSuccessText(
  type: StructuredOutcome["type"],
  date?: string,
  slot?: DeliverySlot
): string {
  switch (type) {
    case "reattempt_scheduled":
      return `Your reattempt is scheduled for ${date ?? "the requested date"}${slot ? ` in the ${slot} slot` : ""}.`;
    case "address_corrected":
      return "Your delivery address was updated.";
    case "switch_to_prepaid":
      return "Your shipment was switched to prepaid. No payment link was created or sent.";
    case "rto_confirmed":
      return "The return-to-origin request was confirmed.";
    default:
      return "Your request was confirmed.";
  }
}

function actionSuccessHindi(type: StructuredOutcome["type"]): string {
  switch (type) {
    case "reattempt_scheduled": return "आपकी डिलीवरी का नया प्रयास तय हो गया है।";
    case "address_corrected": return "आपका डिलीवरी पता अपडेट हो गया है।";
    case "switch_to_prepaid": return "शिपमेंट प्रीपेड में बदल गया है। कोई पेमेंट लिंक नहीं बनाया या भेजा गया।";
    case "rto_confirmed": return "वापसी का अनुरोध पुष्टि हो गया है।";
    default: return "आपका अनुरोध पुष्टि हो गया है।";
  }
}

function actionSuccessHinglish(type: StructuredOutcome["type"]): string {
  switch (type) {
    case "reattempt_scheduled": return "Aapka reattempt schedule ho gaya hai.";
    case "address_corrected": return "Aapka delivery address update ho gaya hai.";
    case "switch_to_prepaid": return "Shipment prepaid mein switch ho gaya hai. Koi payment link nahi bana ya bheja gaya.";
    case "rto_confirmed": return "Return request confirm ho gayi hai.";
    default: return "Aapki request confirm ho gayi hai.";
  }
}

function actionSuccessTamil(type: StructuredOutcome["type"]): string {
  switch (type) {
    case "reattempt_scheduled": return "மறுமுறை விநியோகம் திட்டமிடப்பட்டது.";
    case "address_corrected": return "உங்கள் விநியோக முகவரி புதுப்பிக்கப்பட்டது.";
    case "switch_to_prepaid": return "பணம் செலுத்தும் முறை முன்பணமாக மாற்றப்பட்டது. கட்டண இணைப்பு உருவாக்கப்படவில்லை அல்லது அனுப்பப்படவில்லை.";
    case "rto_confirmed": return "திருப்பி அனுப்பும் கோரிக்கை உறுதிசெய்யப்பட்டது.";
    default: return "உங்கள் கோரிக்கை உறுதிசெய்யப்பட்டது.";
  }
}

export function createNoReplyReminder(
  original: Conversation,
  now: Date = new Date(),
  maxReminders = 1
): EngineResult {
  if (
    original.state === "opted_out" ||
    original.state === "closed" ||
    original.state === "resolved" ||
    original.state === "human_takeover"
  ) {
    return { conversation: original, assistantMessages: [] };
  }
  if (original.reminderCount >= maxReminders) {
    const handedOff = withOutcome(
      setState(original, "human_takeover", now),
      {
        type: "customer_unreachable",
        confirmed: false,
        reason: maxReminders === 1
          ? "no_reply_after_one_reminder"
          : "no_reply_after_reminder_limit"
      }
    );
    return { conversation: handedOff, assistantMessages: [] };
  }
  const text = localized(original.language, {
    en: "Just checking in once about your delivery. Would you like a new slot, address help, or prepaid options?",
    hi: "डिलीवरी के बारे में एक बार याद दिला रहा हूँ। क्या आपको नया समय, पता सुधार, या प्रीपेड विकल्प चाहिए?",
    hinglish: "Delivery ke baare mein ek reminder. Aapko naya slot, address help, ya prepaid options chahiye?",
    ta: "உங்கள் விநியோகம் குறித்து ஒருமுறை நினைவூட்டுகிறோம். புதிய நேரம், முகவரி உதவி அல்லது முன்பணம் வேண்டுமா?"
  });
  const assistantMessage = message("assistant", text, now);
  let conversation: Conversation = {
    ...original,
    reminderCount: original.reminderCount + 1,
    messages: [...original.messages, assistantMessage]
  };
  conversation = setState(conversation, "awaiting_customer", now);
  return { conversation, assistantMessages: [assistantMessage] };
}
