const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_PATTERN = /(?<!\d)(?:\+?91[\s-]?)?[6-9]\d(?:[\s-]?\d){8}(?!\d)/g;
const POSTAL_CODE_PATTERN = /\b\d{6}\b/g;
const TRACKING_ID_PATTERN =
  /(\b(?:awb|tracking(?:\s+(?:id|number|no))?|shipment(?:\s+(?:id|number|no))?)\s*[:#-]?\s*)[A-Z0-9][A-Z0-9-]{5,}\b/gi;
const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~-]+)\b/gi;

export function maskPii(text: string, knownValues: readonly string[] = []): string {
  let result = text;
  for (const value of [...knownValues].filter(Boolean).sort((a, b) => b.length - a.length)) {
    result = result.replace(
      new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"),
      "[REDACTED]"
    );
  }
  return result
    .replace(EMAIL_PATTERN, "[EMAIL]")
    .replace(PHONE_PATTERN, "[PHONE]")
    .replace(POSTAL_CODE_PATTERN, "[PINCODE]")
    .replace(TRACKING_ID_PATTERN, "$1[TRACKING_ID]")
    .replace(SECRET_PATTERN, "[SECRET]");
}

const SENSITIVE_FIELD = /(?:^text$|content|body|message|phone|address|pincode|postal|name|awb|tracking|consignee|recipient|api.?key|token|authorization|credential|secret|customer.?text|customerkey|operator)/i;

function redactValue(
  key: string,
  value: unknown,
  knownValues: readonly string[]
): unknown {
  if (SENSITIVE_FIELD.test(key)) return "[REDACTED]";
  if (typeof value === "string") return maskPii(value, knownValues);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue("", item, knownValues));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([nestedKey, nestedValue]) => [
        nestedKey,
        redactValue(nestedKey, nestedValue, knownValues)
      ])
    );
  }
  return value;
}

export function redactLogRecord(
  record: Record<string, unknown>,
  knownValues: readonly string[] = []
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      return [key, redactValue(key, value, knownValues)];
    })
  );
}
