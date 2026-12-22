# Dellivery NDR Rescue — Discovery

## Evidence and workspace

The read-only pilot pack in `D:\Dellivery-NDR-Rescue` contains:

```text
client_brief.md
kickoff_transcript.md
ndr_events.jsonl
sample_conversations.jsonl
README.md
```

The three planning documents created in this phase are under `docs\`. No dependency tree, existing application, `.env`, or `.env.local` file was found. The two JSONL files contain customer PII and must remain access-controlled; this report contains no customer identifiers, contact details, addresses, or raw message text. No original assignment or dataset files were modified.

## Dataset findings

Both files are UTF-8 JSON Lines; every row parsed successfully.

| Dataset | Rows | Shape |
|---|---:|---|
| `ndr_events.jsonl` | 2,000 | NDR/shipment fields; nested customer, address, and items |
| `sample_conversations.jsonl` | 300 | reason, language, customer-turn list, and `gold` outcome |

NDR event fields include identifiers, brand, reason, courier remark, attempt/time, payment mode, amount, customer, address, and items. Conversation `gold` outcomes can include action, slot/day offset, address fields, rejected-pincode indicator, and expected behavior. Event IDs/AWBs and conversation IDs are unique. No top-level required fields are missing, null, or empty.

**NDR reason distribution (2,000):**

| Reason | Count | Share |
|---|---:|---:|
| Customer not reachable | 757 | 37.85% |
| Address issue | 462 | 23.10% |
| Future delivery requested | 270 | 13.50% |
| Customer refused | 266 | 13.30% |
| COD not ready | 245 | 12.25% |

Every supplied NDR event is COD. Preferred language is absent on 613 events; the remaining labels are Hindi (675), English (452), and Tamil (260). This is a meaningful personalization gap, not evidence that missing language can be safely defaulted.

Conversation labels are English 94, Hinglish 88, Hindi 69, and Tamil 49. Gold action counts: reattempt 97; address update 55; prepaid 31; RTO 26; no reply 21; close politely 20; redirect 18; no promise 17; opt out 15. Reattempt examples have morning/afternoon/evening slots and day offsets 1 or 2; they do not cover every allowed scheduling boundary. Address-update examples include rejected-pincode cases. A six-digit format check passes for event pincodes, but serviceability cannot be established offline.

There are 21 empty customer-turn lists. A lightweight keyword scan (not a gold annotation and with possible misses/overlap) flags 19 STOP-like messages, 4 angry/abusive messages, 4 order-dispute messages, and 3 apparently off-topic messages. Treat STOP detection as a safety-critical policy path, not an LLM-only classification.

**Anonymized illustrative patterns, paraphrased rather than quoted:** a customer requests a later morning slot; a customer gives an incomplete address and an unsupported postal code; a customer asks to pay online instead of COD; a customer disputes ordering the shipment; a customer asks not to be contacted; an unanswered conversation reaches the one-reminder limit.

## Business workflow and requirements

**Verified from the client brief and kick-off transcript:** the 40-person Gurugram NDR desk currently calls from a spreadsheet, reaches about 35% of customers, and often acts after a courier has marked a return. The brief says about 18% of COD shipments fail on the first attempt; RTO costs INR 150–200 and brands are leaving over RTO rates.

The pilot should contact every NDR customer by chat within 30 minutes, in their language; resolve eligible cases by scheduling a reattempt, correcting an address, or switching COD to prepaid; write the outcome to the TMS; and let operations see and take over every conversation. Address capture needs house number, landmark, and pincode; validate serviceability before writing. Reattempts are allowed today through three days ahead, excluding Sundays, with morning/afternoon/evening slots. For no reply, send one reminder and then hand off. On STOP, call opt-out and never message again. Do not argue with an order dispute; if the customer insists, mark RTO. No promises of refunds, discounts, or free delivery; abusive conversations should end politely.

**Success measures:** pilot-brand RTO rate from 31% to below 24%; reattempt success above 70%; median resolution under two hours. The Ops head also wants cost per rescued shipment below INR 10 or an explanation for Finance. The brief does not define the denominator, attribution, or measurement window for these metrics.

**Operational constraints/risks:** sandbox slowness and 500s; a reported 30 requests/minute/key limit and 50 NDRs/page; webhook drops; duplicate reattempts can penalize couriers. The transcript reports server-side deduplication with `Idempotency-Key`. Customers may use Roman-script Hinglish, Hindi script, Tamil, or English. No chat channel/provider or human-operations SLA is specified.

## TMS investigation status

The supplied README names `POST /v1/sandbox/tenants` for creating a key; it was not called. The transcript mentions polling, pagination, a pincode endpoint, payment-link behavior, and an opt-out endpoint, but gives no paths or schemas. Read-only access to the official documentation URL failed because the hostname could not be resolved (both web fetch and local HTTP client). Thus authentication, exact routes, payload/response schemas, write-back semantics, pagination parameters, rate-limit responses, and retryable error details remain **unverified**. No tenant, key, or write request was made.

The evaluation route contracts supplied with the implementation instruction are:

- `POST /api/eval/conversations`, request `{"awb":"...", "tms_api_key":"..."}`, response `{"conversation_id":"...", "messages":[{"text":"..."}]}`.
- `POST /api/eval/conversations/{id}/messages`, request `{"text":"..."}`, response `{"messages":[{"text":"..."}]}`.

The detailed M1–M6/G1–G2 descriptions are still not present in the workspace or prior brief text, so they cannot be mapped by label without further source material. These evaluation routes are separate from the unverified TMS API.
