import { nextReattemptDate } from "./validation.js";
import type {
  DeliverySlot,
  ShipmentAddress,
  SupportedLanguage
} from "@dellivery/shared";

export type CustomerIntent =
  | { type: "stop" }
  | { type: "abusive" }
  | { type: "order_dispute" }
  | { type: "cancellation_request" }
  | { type: "refusal" }
  | { type: "polite_close" }
  | { type: "rto_request" }
  | { type: "human_request" }
  | {
      type: "address_update";
      address: Partial<ShipmentAddress>;
      replaceLine1?: boolean;
    }
  | { type: "address_confirm" }
  | { type: "prepaid_request" }
  | { type: "reattempt_request"; date?: string; slot?: DeliverySlot }
  | { type: "unknown" };

export interface IntentContext {
  previousAssistantText?: string;
  addressCollection?: boolean;
  addressExpectedField?: "houseNumber" | "landmark" | "pincode";
  addressConfirmation?: boolean;
  additionalOptOutPhrases?: readonly string[];
}

function extractPincode(text: string): string | undefined {
  return text.match(/(?:^|\D)(\d{6})(?:\D|$)/)?.[1];
}

function cleanAddressLine(value: string): string {
  const qualifier = /(?:[,;.]|।|\s+)(?:landmark|near|close\s+to|opposite|behind|beside|next\s+to|ke\s+paas|paas|samne|peeche|pincode|pin\s*code|लैंडमार्क|नज़दीक|नजदीक|पास|सामने|पीछे|पिनकोड|அடையாளம்|அருகில்|எதிரில்|பின்னால்|பக்கத்தில்|அஞ்சல் குறியீடு)\s*[:#-]?/iu.exec(value);
  const line = (qualifier ? value.slice(0, qualifier.index) : value)
    .replace(/(?:[,;]|\s+)\s*(?:thank you|thanks|please (?:use|update|deliver|send)|this is (?:correct|right)|dhanyavaad|shukriya|kripya)(?:\s.*)?$/iu, "");
  return line
    .replace(/^\s*(?:pincode|pin\s*code|पिनकोड|पिन\s*कोड|பின்குறியீடு|அஞ்சல்\s*குறியீடு)\s*[:#-]?\s*/iu, "")
    .replace(/^\s*(?:my|new|corrected|updated|delivery)\s+/i, "")
    .replace(/^\s*(?:address(?:\s*(?:line\s*1|line1))?|line\s*1|street address)\s*(?:is|:|=|-)?\s*/i, "")
    .replace(/^\s*(?:मेरा|मेरी|नया|सही|अपडेट किया हुआ)?\s*(?:पता)\s*(?:है|:|=|-)?\s*/u, "")
    .replace(/^\s*(?:எனது|என்|புதிய|திருத்தப்பட்ட)?\s*(?:முகவரி)\s*(?:என்பது|:|=|-)?\s*/u, "")
    .trim()
    .replace(/^[,;.\s]+|[,;.\s]+$/gu, "")
    .replace(/\s+/gu, " ");
}

function extractLandmark(text: string): string | undefined {
  const patterns = [
    /(?:^|[,;.]|\s)(?:landmark|near|close\s+to|opposite|behind|beside|next\s+to|ke\s+paas|paas|samne|peeche)\s*[:#-]?\s*([^,;.\n]+)/iu,
    /(?:^|[,;।]|\s)(?:लैंडमार्क|नज़दीक|नजदीक|पास|के पास|सामने|पीछे)\s*[:#-]?\s*([^,;।\n]+)/u,
    /(?:^|[,;.]|\s)(?:அடையாளம்|அருகில்|எதிரில்|பின்னால்|பக்கத்தில்)\s*[:#-]?\s*([^,;.\n]+)/u
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const landmark = match[1]
        .replace(/^(?:near|close\s+to|opposite|behind|beside|next\s+to|ke\s+paas|paas|samne|peeche)\s+/iu, "")
        .replace(/\s+(?:pincode|pin\s*code|பின்குறியீடு|அஞ்சல் குறியீடு|thank you|thanks|please)\s*[:#-]?.*$/iu, "")
        .replace(/\s+\d{6}\s*$/u, "")
        .trim()
        .replace(/^[,;.\s]+|[,;.\s]+$/gu, "");
      if (landmark) return landmark;
    }
  }
  return undefined;
}

function extractAddressLine(
  text: string,
  houseMatch: RegExpMatchArray | null,
  pincode?: string
): string | undefined {
  const labeled =
    [...text.matchAll(/\b(?:my\s+|new\s+|corrected\s+|updated\s+|delivery\s+)*(?:address(?:\s*(?:line\s*1|line1))?|line\s*1|street\s+address)\s*(?:is|hai|:|=)\s*([^;\n]+)/giu)].at(-1)?.[1] ??
    [...text.matchAll(/(?:புதிய\s+|திருத்தப்பட்ட\s+|என்\s+|எனது\s+)?முகவரி\s*(?:(?:என்பது|is)\s*|[:=]\s*)?([^;\n]+)/gu)].at(-1)?.[1] ??
    [...text.matchAll(/(?:(?:मेरा|मेरी|नया|सही)\s+)*पता\s*(?:(?:है|ये|यह)\s*|[:=]\s*)?([^;।\n]+)/gu)].at(-1)?.[1];
  if (labeled?.trim()) return cleanAddressLine(labeled);

  if (houseMatch?.index !== undefined) {
    const tail = text.slice(houseMatch.index);
    const cleaned = cleanAddressLine(tail);
    if (cleaned) return cleaned === houseMatch[0].trim() ? (houseMatch[1] ?? cleaned) : cleaned;
  }

  const beforeLandmark = text.split(
    /(?:,|;|।|\s+)(?:landmark|near|close\s+to|opposite|behind|beside|next\s+to|ke\s+paas|paas|samne|peeche|pincode|pin\s*code|लैंडमार्क|नज़दीक|नजदीक|पास|के पास|सामने|पीछे|पिनकोड|அடையாளம்|அருகில்|எதிரில்|பின்னால்|பக்கத்தில்|அஞ்சல் குறியீடு|பின்குறியீடு)(?=\s|[:#-]|$)/iu
  )[0]?.trim();
  if (!beforeLandmark) return undefined;
  const candidate = cleanAddressLine(beforeLandmark);
  if (pincode && candidate.replace(/\s/gu, "") === pincode) return undefined;
  if (/^(?:pincode|pin\s*code|पिनकोड|पिन\s*कोड|பின்குறியீடு|அஞ்சல்\s*குறியீடு)\b/iu.test(candidate)) {
    return undefined;
  }
  const hasAddressSignal =
    /\d/u.test(candidate) ||
    /\b(street|road|lane|cross|avenue|ave|apartment|flat|building|block|floor|sector|colony|layout|nagar|locality|house|h\.?no\.?|park|vihar|puram|extension|enclave|town|main)\b/iu.test(candidate) ||
    /गली|सड़क|रोड|लेन|क्रॉस|फ्लैट|अपार्टमेंट|भवन|इमारत|सेक्टर|कॉलोनी|नगर|विहार|पुरम|विस्तार|मार्ग|इलाका|मकान|घर|தெரு|சாலை|சந்து|குறுக்கு|அடுக்குமாடி|கட்டிடம்|நகர்|குடியிருப்பு|பேட்டை/u.test(candidate);
  return hasAddressSignal && candidate ? candidate : undefined;
}

function explicitlyReplacesAddressLine(text: string): boolean {
  return (
    /\b(?:new|corrected|updated|changed)\s+(?:delivery\s+)?address\b|\bchange\s+(?:my|the)?\s*address\b|\baddress\s*(?:line\s*1|line1)\s*(?:is|:|=)|\baddress\s+(?:is|hai)\b/iu.test(text) ||
    /(?:नया|नई|सही|बदला हुआ|अपडेट किया हुआ)\s*पता|पता\s*(?:बदल|सुधार)|(?:புதிய|திருத்தப்பட்ட|மாற்றிய)\s*முகவரி|முகவரி\s*(?:மாற்ற|திருத்த)/u.test(text)
  );
}

function extractSlot(text: string): DeliverySlot | undefined {
  if (/\b(morning|subah)\b|सुबह|காலை/i.test(text)) return "morning";
  if (/\b(afternoon|dopahar)\b|दोपहर|மதியம்|பிற்பகல்/i.test(text)) return "afternoon";
  if (/\b(evening|shaam)\b|शाम|மாலை/i.test(text)) return "evening";
  return undefined;
}

function extractRequestedDate(
  text: string,
  language: SupportedLanguage,
  now: Date
): string | undefined {
  const iso = text.match(/\b\d{4}-\d{2}-\d{2}\b/u)?.[0];
  if (iso) return iso;
  let offset: number | undefined;
  if (/\b(today|aaj)\b|आज|இன்று/i.test(text)) offset = 0;
  else if (/\b(day after tomorrow|parso)\b|परसों|நாளை மறுநாள்/i.test(text)) offset = 2;
  else if (
    /\b(tomorrow)\b|कल|நாளை/i.test(text) ||
    (language === "hi" || language === "hinglish") && /\bkal\b/i.test(text)
  ) offset = 1;
  else {
    const numeric = text.match(/\b(?:in|after)\s+([0-3])\s+days?\b/i)?.[1];
    if (numeric !== undefined) offset = Number(numeric);
  }
  if (offset === undefined) return undefined;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const dateParts = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const base = new Date(
    `${dateParts.year}-${dateParts.month}-${dateParts.day}T00:00:00.000Z`
  );
  base.setUTCDate(base.getUTCDate() + offset);
  return base.toISOString().slice(0, 10);
}

export function detectLanguage(text: string): SupportedLanguage {
  if (/[\u0B80-\u0BFF]/u.test(text)) return "ta";
  if (/[\u0900-\u097F]/u.test(text)) return "hi";
  if (/\b(aaj|kal|parso|nahi|haan|ji|mat|bhejo|chahiye)\b/i.test(text)) {
    return "hinglish";
  }
  return "en";
}

function affirmativeReply(text: string): boolean {
  return (
    /\b(yes|yeah|yep|sure|okay|ok|fine|please do|sounds good|works for me|that works)\b/i.test(text) ||
    /हाँ|हां|जी हाँ|ठीक है|कर दीजिए|சரி|ஆம்|செய்யுங்கள்/i.test(text) ||
    /\b(haan|han|ji|theek hai|kar do|kar dijiye|bilkul)\b/i.test(text)
  );
}

function isReattemptOffer(text: string): boolean {
  return (
    /\b(delivery slot|another slot|another delivery attempt|new delivery slot)\b/i.test(text) ||
    /दूसरा डिलीवरी समय|दूसरी डिलीवरी|डिलीवरी.{0,30}(?:समय|दिन|प्रयास)|(?:समय|दिन).{0,30}डिलीवरी/i.test(text) ||
    /வேறு நேரத்தைத் தேர்வு|மறுமுறை விநியோகம்|விநியோகம்.{0,30}(?:நேரம்|மறுமுறை)|நேரம்.{0,30}விநியோகம்|எந்த நாள்/i.test(text) ||
    /\b(doosra delivery slot|doosri delivery|delivery.{0,12}(?:slot|time)|doosra.{0,12}(?:slot|time))\b/i.test(text)
  );
}

function requestsScheduleDetails(text: string): boolean {
  return (
    /\b(which day.{0,12}slot|please share the date|choose (?:morning|another allowed day))\b/i.test(text) ||
    /कौन-सा दिन और समय|कृपया तारीख|समय चुनें|எந்த நாள்.{0,12}நேரம்|தேதியைச் சொல்லுங்கள்|நேரத்தைத் தேர்வு/i.test(text) ||
    /\b(kaunsa din.{0,12}slot)\b/i.test(text)
  );
}

export function isAddressCollectionPrompt(text: string): boolean {
  const asksForAddress =
    /\b(address|house number|street|landmark|pincode|pin code)\b/iu.test(text) ||
    /पता|मकान|सड़क|गली|लैंडमार्क|पिनकोड|பாதை|முகவரி|வீட்டு எண்|தெரு|அடையாளம்|அஞ்சல் குறியீடு/u.test(text);
  const isQuestionOrRequest =
    /\?|share|provide|missing|update|correct|please/iu.test(text) ||
    /कृपया|साझा|बताएं|बताइए|सुधार|முகவரி|தரவும்|பகிரவும்|சரிபார்க்க/u.test(text);
  return asksForAddress && isQuestionOrRequest;
}

function isClearDecline(text: string, context: IntentContext): boolean {
  if (!context.previousAssistantText?.includes("?")) return false;
  const value = text.trim().replace(/[\s.!?।]+$/u, "").toLowerCase();
  const explicitDecline =
    /\b(no|nope|not now|no need|not required|never mind|leave it|don't need|do not need|not interested|don't want|do not want)\b/i.test(value) ||
    /नहीं चाहिए|नही चाहिए|नहीं करना|अभी नहीं|ज़रूरत नहीं|जरूरत नहीं|मत करो|मत करें|रहने दो|छोड़ो|नहीं धन्यवाद/u.test(value) ||
    /\b(nahi|nahin|mat|nahi chahiye|nahin chahiye|nahi karna|abhi nahi|rehne do|chhodo|mat karo|zaroorat nahi)\b/i.test(value) ||
    /இல்லை|வேண்டாம்|தேவையில்லை|தேவை இல்லை|விருப்பமில்லை|இப்போது வேண்டாம்|பரவாயில்லை|உதவி வேண்டாம்/u.test(value) ||
    /\b(venam|vendam|thevai illai|thevaiyillai)\b/i.test(value);
  const mentionsAnotherRequest =
    /\b(address|pincode|landmark|prepaid|payment|upi|delivery|deliver|reschedule|tomorrow|today|morning|afternoon|evening|return|rto|cancel|agent|operator|kal|aaj|parso|subah|shaam|dopahar)\b/i.test(value) ||
    /पता|पिनकोड|लैंडमार्क|प्रीपेड|भुगतान|डिलीवरी|कल|आज|सुबह|दोपहर|शाम|वापस|रद्द|நாளை|காலை|மாலை|முகவரி|அஞ்சல்|முன்பணம்|ரத்து/u.test(value);
  const shortNegative =
    /^(?:no|no thanks|no thank you|not now|never mind|leave it|no need|i am good|i'm good)$/i.test(value) ||
    /^(?:नहीं|नही|नहीं धन्यवाद|नहीं चाहिए|अभी नहीं|रहने दो|छोड़ो|नहीं करना)$/u.test(value) ||
    /^(?:nahi|nahin|nahi thanks|abhi nahi|rehne do|chhodo|nahi chahiye|mat karo)$/i.test(value) ||
    /^(?:இல்லை|வேண்டாம்|தேவையில்லை|இப்போது வேண்டாம்|பரவாயில்லை)$/u.test(value) ||
    /^(?:venam|vendam|thevai illai|thevaiyillai)$/i.test(value);
  return !mentionsAnotherRequest && (explicitDecline || shortNegative);
}

export function detectIntent(
  text: string,
  language: SupportedLanguage,
  now: Date = new Date(),
  context: IntentContext = {}
): CustomerIntent {
  const value = text.trim().replace(/[०-९௦-௯]/gu, digit => String(digit.charCodeAt(0) - (digit >= "௦" ? 0x0be6 : 0x0966)));
  const normalizedOptOutValue = value
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const brandOptOut = context.additionalOptOutPhrases?.some(
    (phrase) =>
      phrase
        .toLocaleLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim() === normalizedOptOutValue
  ) ?? false;
  if (
    brandOptOut ||
    /\b(stop|unsubscribe|opt\s*out|do not contact|don't contact|no more messages|don't message|dont message|message mat|msg mat)\b/i.test(value) ||
    /बंद करो|संदेश मत भेजो|मैसेज मत भेजो|रोकें|நிறுத்து|செய்தி அனுப்பாதே|தொடர்பு கொள்ளாதீர்கள்/i.test(value)
  ) {
    return { type: "stop" };
  }
  if (
    /\b(idiot|stupid|useless|shut up|abuse|fraud)\b/i.test(value) ||
    /बकवास|गाली|முட்டாள்/i.test(value)
  ) {
    return { type: "abusive" };
  }
  if (
    /\b(never ordered|did not order|didn't order|not my order|who ordered)\b/i.test(value) ||
    /ऑर्डर नहीं किया|मैंने नहीं मंगाया/i.test(value)
  ) {
    return { type: "order_dispute" };
  }
  if (/\b(agent|human|person|operator|call me)\b/i.test(value) || /किसी से बात|மனிதர்/i.test(value)) {
    return { type: "human_request" };
  }
  // Negated action phrases must not trigger a shipment mutation.
  if (
    /\b(?:do not|don't|dont|never)\s+(?:return|send|cancel|reschedule|switch|pay|deliver)\b/i.test(value) ||
    /\b(?:not|no)\s+(?:prepaid|online payment|rto)\b/i.test(value) ||
    /(?:वापस|रद्द|प्रीपेड|दोबारा)\s*(?:मत|नहीं|नही)|(?:मत|नहीं|नही)\s*(?:वापस भेज|रद्द कर|प्रीपेड)/u.test(value) ||
    /(?:திருப்பி அனுப்ப|ரத்து செய்ய|முன்பணம் செலுத்த)\s*வேண்டாம்/u.test(value) ||
    /\b(?:wapas|dobara)\s+(?:mat|nahi|nahin)\b/i.test(value)
  ) {
    return { type: "unknown" };
  }
  if (
    /^(?:what is|what does|how does|how do|is there|is prepaid|is online payment)\b/i.test(value) &&
    /\b(?:prepaid|payment|upi|rto|reschedule|delivery slot)\b/i.test(value)
  ) {
    return { type: "unknown" };
  }
  if (context.addressConfirmation && /^(?:yes|yeah|yep|sure|okay|ok|yes please|haan|han|ji|theek hai|bilkul|हाँ|हां|जी हाँ|ठीक है|ஆம்|சரி)[.!।\s]*$/iu.test(value)) {
    return { type: "address_confirm" };
  }
  if (
    /\b(return it|send it back|mark rto|return to origin)\b/i.test(value) ||
    /वापस भेजो|लौटा दो|திருப்பி அனுப்பு/i.test(value)
  ) {
    return { type: "rto_request" };
  }
  if (
    /\b(cancel|cancellation|cancelled)\b/i.test(value) ||
    /ऑर्डर रद्द|ऑर्डर कैंसल|रद्द करें|रद्द करो|ஆர்டரை ரத்து|ரத்து செய்ய|ரத்துசெய்/i.test(value) ||
    /\b(order|shipment|delivery)\s+cancel\b|\bcancel\s+(?:my|the|this)\s+(?:order|shipment|delivery)\b/i.test(value)
  ) {
    return { type: "cancellation_request" };
  }
  if (
    /\b(refuse(?: delivery)?|no thanks?|not interested|don't want|do not want|don't need)\b/i.test(value) ||
    /नहीं चाहिए|नही चाहिए|नहीं लेना|नहीं चाहिये|வேண்டாம்|விருப்பமில்லை/i.test(value) ||
    /\b(nahi chahiye|nahin chahiye|nahi lena|nahin lena|mat chahiye)\b/i.test(value)
  ) {
    return { type: "refusal" };
  }
  if (
    /\b(prepaid|pre-paid|pay online|online payment|online pay|payment link|switch to prepaid|upi)\b/i.test(value) ||
    /cash\s*(?:on delivery\s*)?(?:nahi|nahin)|प्रीपेड|ऑनलाइन भुगतान|ऑनलाइन पेमेंट|यूपीआई|முன்பணம்|ஆன்லைனில் பணம்|யுபிஐ/i.test(value) ||
    /\b(online bhugtan|online payment|prepaid|upi|cash nahi|cash nahin|online pay karna)\b/i.test(value)
  ) {
    return { type: "prepaid_request" };
  }
  if (
    /\b(address|wrong address|change address|line\s*1|street address|house\s*(?:number|no\b|#)|ghar\s*(?:number|no\b|#)|h\.?no\.?|makan|flat|apartment|apt|door|building|street|road|lane|cross|sector|colony|layout|locality|landmark|near|close\s+to|opposite|behind|beside|pincode|pin code|ke paas|paas|samne|peeche|park|vihar|puram|extension|enclave|town)\b/i.test(value) ||
    /पता|मकान|घर नंबर|घर|फ्लैट|अपार्टमेंट|गली|सड़क|रोड|लेन|क्रॉस|सेक्टर|कॉलोनी|नगर|विहार|पुरम|विस्तार|मार्ग|इलाका|भवन|इमारत|लैंडमार्क|नज़दीक|नजदीक|के पास|सामने|पीछे|पिनकोड|पिन कोड|முகவரி|வீட்டு எண்|வீடு எண்|கதவு எண்|தெரு|சாலை|சந்து|குறுக்கு|அடுக்குமாடி|கட்டிடம்|நகர்|குடியிருப்பு|பேட்டை|அடையாளம்|அருகில்|எதிரில்|பின்னால்|பக்கத்தில்|அஞ்சல் குறியீடு/u.test(value) ||
    extractPincode(value) !== undefined ||
    (context.addressCollection === true &&
      (
        /\b(?:my|new|corrected|updated|delivery)\s+address\b|(?:मेरा|मेरी|नया|सही)\s+पता|(?:என்|எனது|புதிய)\s+முகவரி/iu.test(value) ||
        /\b(?:area|locality|colony|layout|nagar|sector|park|vihar|puram|extension|enclave|town)\b|इलाका|कॉलोनी|नगर|सेक्टर|विहार|पुरम|விரிவு|பகுதி|நகர்|குடியிருப்பு|பேட்டை/u.test(value)
      ))
  ) {
    const address: Partial<ShipmentAddress> = {};
    const pincode =
      extractPincode(value) ??
      value.match(/\b(?:pincode|pin\s*code)\s*[:#-]?\s*(\d{1,10})/i)?.[1] ??
      value.match(/(?:पिनकोड|पिन कोड)\s*[:#-]?\s*(\d{1,10})/i)?.[1] ??
      value.match(/(?:அஞ்சல் குறியீடு|பின்குறியீடு)\s*[:#-]?\s*(\d{1,10})/u)?.[1];
    const distinctPincodes = new Set([...value.matchAll(/(?<!\d)\d{6}(?!\d)/gu)].map(match => match[0]));
    if (distinctPincodes.size > 1) address.pincode = "";
    else if (pincode) address.pincode = pincode;
    const houseMatch =
      value.match(/\b(?:house\s*(?:number|no\b|#)|ghar\s*(?:number|no\b|#)|makan|flat|apartment|apt|door|building|block|floor|h\.?no\.?)\s*[:#-]?\s*([\p{L}\p{N}/-]+)/iu) ??
      value.match(/(?:मकान|घर|फ्लैट|अपार्टमेंट|दरवाज़ा|दरवाजा|भवन|इमारत)\s*(?:नंबर|नं\.?)?\s*[:#-]?\s*([\p{L}\p{N}/-]+)/u) ??
      value.match(/(?:வீட்டு எண்|வீடு எண்|கதவு எண்|அடுக்குமாடி)\s*[:#-]?\s*([\p{L}\p{N}/-]+)/u) ??
      value.match(/\b(?:h|house)\s*(?:no|number)?\.?\s*[:#-]\s*([\p{L}\p{N}/-]+)/iu);
    const house = houseMatch?.[1];
    if (house) address.houseNumber = house;
    const street = value.match(/(?:^|[,;।])\s*(?:street|road|locality|area|सड़क|गली|इलाका|नगर|தெரு|சாலை|பகுதி)\s*[:=]\s*([^,;।\n]+)/iu)?.[1]?.trim();
    const line1 = street
      ? [house, street].filter(Boolean).join(", ")
      : extractAddressLine(value, houseMatch, pincode);
    if (line1) address.line1 = line1;
    const landmark = extractLandmark(value);
    if (landmark) address.landmark = landmark;
    const hasAddressDetails = Object.values(address).some((field) => Boolean(field?.trim()));
    if (hasAddressDetails || context.addressCollection === true) {
      return {
        type: "address_update",
        address,
        ...(explicitlyReplacesAddressLine(value) ? { replaceLine1: true } : {})
      };
    }
  }
  if (isClearDecline(value, context)) {
    return { type: "refusal" };
  }
  let date = extractRequestedDate(value, language, now);
  const slot = extractSlot(value);
  const explicitReschedule =
    /\b(reschedule|another attempt|another delivery attempt|new delivery slot|another slot|try again|deliver again|delivery again|schedule (?:it|delivery))\b/i.test(value) ||
    /डिलीवरी फिर से|दोबारा डिलीवरी|नया समय|दूसरा समय|மீண்டும் அனுப்பு|மறுமுறை விநியோகம்|மீண்டும் விநியோகம்/i.test(value) ||
    /\b(doosra slot|naya time|delivery dobara|phir se deliver)\b/i.test(value);
  if (!date && explicitReschedule && /\bnext available\b/i.test(value)) {
    date = nextReattemptDate(now);
  }
  const dateOrSlotWithAcceptance =
    (date !== undefined || slot !== undefined) &&
    (
      affirmativeReply(value) ||
      (
        date !== undefined &&
        slot !== undefined &&
        !/[?？]/u.test(value) &&
        isReattemptOffer(context.previousAssistantText ?? "")
      ) ||
      (
        !/[?？]/u.test(value) &&
        requestsScheduleDetails(context.previousAssistantText ?? "")
      ) ||
      (
        !/[?？]/u.test(value) &&
        value.split(/\s+/u).length <= 4 &&
        isReattemptOffer(context.previousAssistantText ?? "")
      )
    );
  if (
    explicitReschedule ||
    dateOrSlotWithAcceptance ||
    /\b(can you deliver|please deliver|deliver the order|new delivery time)\b/i.test(value) ||
    /डिलीवरी|कल|आज|सुबह|दोपहर|शाम|விநியோகம்|நாளை|காலை|மாலை/i.test(value) &&
      (
        affirmativeReply(value) ||
        (!/[?？]/u.test(value) && requestsScheduleDetails(context.previousAssistantText ?? ""))
      )
  ) {
    return {
      type: "reattempt_request",
      ...(date ? { date } : {}),
      ...(slot ? { slot } : {})
    };
  }
  if (
    context.previousAssistantText &&
    isReattemptOffer(context.previousAssistantText) &&
    affirmativeReply(value)
  ) {
    return { type: "reattempt_request" };
  }
  if (
    /\b(thanks?|thank you|cheers)\b|धन्यवाद|शुक्रिया|நன்றி|நன்றிகள்/i.test(value) ||
    /\b(shukriya|dhanyavaad|nandri)\b/i.test(value)
  ) {
    if (/[?？]|\b(?:but|however|help|please|still|also|need|can you|could you)\b|लेकिन|मदद|ஆனால்|உதவி/iu.test(value)) return { type: "unknown" };
    return { type: "polite_close" };
  }
  if (context.addressCollection && context.addressExpectedField) {
    const field = context.addressExpectedField;
    if (field === "houseNumber" && /^[\p{L}]?\d[\p{L}\d/-]{0,14}$/u.test(value)) {
      return { type: "address_update", address: { houseNumber: value } };
    }
    if (field === "pincode" && /^\d{6}$/u.test(value)) {
      return { type: "address_update", address: { pincode: value } };
    }
    if (field === "landmark" && /^[\p{L}\p{M}][\p{L}\p{M} .-]{1,59}$/u.test(value) &&
      !/\b(?:yes|no|okay|ok|thanks|help|please|cancel|stop|return|not|dont|don.t)\b/iu.test(value) &&
      !/हाँ|नहीं|धन्यवाद|சரி|இல்லை|நன்றி/u.test(value)) {
      return { type: "address_update", address: { landmark: value } };
    }
  }
  return { type: "unknown" };
}
