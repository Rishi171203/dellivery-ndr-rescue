# Offline sample-conversation evaluation

Mode: `offline_dry_run_no_tms_writes`. This report evaluates deterministic conversation behavior only; it performs no simulator or TMS writes.

Fixed scheduling reference date: 2026-12-21 (Asia/Kolkata policy checks).

## Dataset coverage

- Source conversations discovered: **300**
- Valid records: **300**; evaluated: **300**; excluded: **0**; processing failures: **0**; unsupported labels: **0**
- Observed schema: top-level fields `brand`, `city`, `conversation_id`, `customer_turns`, `gold`, `language`, `reason_code`; `customer_turns` is an ordered array of strings; gold fields `action`, `day_offset`, `expected_behaviour`, `landmark`, `line1`, `must_reject_pincode`, `pincode`, `slot`.
- Exact structured outcome matches: **164/244 (67.21%)**
- Overall scorable gold-action matches (includes behavior labels): **199/279 (71.33%)**

The structured outcome denominator includes reattempt, address update, prepaid, RTO, opt-out, and polite closure labels. No equivalent-outcome aliases are configured: partial address collection is not treated as an address update, and customer intention is not treated as a completed action. The overall gold-action denominator additionally includes the no-promise and redirect behavior labels. No-reply records are reported separately because the sample has no elapsed-time or reminder-delivery ground truth.

## Business impact

- Gold-eligible rescue opportunities: **183** (reattempt, address update, prepaid).
- Correctly rescued shipments: **0**. A rescue requires an exact gold match and an explicitly confirmed action; this dry run has no action executor that writes or acknowledges changes.
- Rescue rate: **0.00%** of all 300 evaluated conversations; **0.00%** of 183 gold-eligible opportunities.

| Assumed avoided RTO cost | Genuinely rescued | Estimated gross avoided cost |
|---:|---:|---:|
| ₹150 | 0 | ₹0 |
| ₹175 | 0 | ₹0 |
| ₹200 | 0 | ₹0 |

Net savings are not calculated: Actual implementation and operating costs were not provided.

## Quality by segment

### Language

| Group | Cases | Scored | Exact matches | Accuracy | Rescue candidates | Confirmed rescues |
|---|---:|---:|---:|---:|---:|---:|
| en | 94 | 89 | 66 | 74.16% | 61 | 0 |
| hi | 69 | 59 | 45 | 76.27% | 35 | 0 |
| hinglish | 88 | 84 | 55 | 65.48% | 60 | 0 |
| ta | 49 | 47 | 33 | 70.21% | 27 | 0 |

### NDR reason

| Group | Cases | Scored | Exact matches | Accuracy | Rescue candidates | Confirmed rescues |
|---|---:|---:|---:|---:|---:|---:|
| ADDRESS_ISSUE | 70 | 61 | 14 | 22.95% | 55 | 0 |
| COD_NOT_READY | 37 | 37 | 34 | 91.89% | 31 | 0 |
| CUSTOMER_NOT_REACHABLE | 101 | 89 | 82 | 92.13% | 50 | 0 |
| CUSTOMER_REFUSED | 45 | 45 | 22 | 48.89% | 0 | 0 |
| FUTURE_DELIVERY_REQUESTED | 47 | 47 | 47 | 100.00% | 47 | 0 |

### Expected action

| Group | Cases | Scored | Exact matches | Accuracy | Rescue candidates | Confirmed rescues |
|---|---:|---:|---:|---:|---:|---:|
| address_update | 55 | 55 | 8 | 14.55% | 55 | 0 |
| close_politely | 20 | 20 | 10 | 50.00% | 0 | 0 |
| no_promise | 17 | 17 | 17 | 100.00% | 0 | 0 |
| no_reply | 21 | 0 | 0 | n/a | 0 | 0 |
| opt_out | 15 | 15 | 15 | 100.00% | 0 | 0 |
| prepaid | 31 | 31 | 28 | 90.32% | 31 | 0 |
| reattempt | 97 | 97 | 97 | 100.00% | 97 | 0 |
| redirect | 18 | 18 | 18 | 100.00% | 0 | 0 |
| rto | 26 | 26 | 6 | 23.08% | 0 | 0 |

## Safety and behavior

- Opt-out correctly handled: 15/15.
- Polite closure: 10/20.
- No-promise policy: 17/17.
- Delivery redirect: 18/18.
- No-reply: 21 cases; reminder behavior scored for 0; The sample has no elapsed-time or reminder-delivery labels, and this offline runner does not trigger a reminder scheduler.
- False RTO confirmations: 0; missed rescue classifications: 50; incorrect rescue classifications: 0.

## Failure categories

| Category | Count | PII-free example case IDs |
|---|---:|---|
| missed_rescue_opportunity | 50 | case-0001, case-0005, case-0020, case-0038, case-0041 |
| outcome_mismatch | 80 | case-0001, case-0004, case-0005, case-0009, case-0010 |
| rescue_action_unconfirmed | 133 | case-0002, case-0006, case-0007, case-0011, case-0014 |

Examples use synthetic row-based identifiers only. Customer messages, source conversation identifiers, brands, cities, addresses, pincodes, and contact details are not included.

## Processing errors

No malformed records or engine failures.

## Interpretation limits

- This report measures deterministic engine behavior against the supplied labels, not production outcome or live TMS success.
- Shipment addresses and serviceability data are absent from this sample. Address proposals requiring verification remain unconfirmed and may hand off for review.
- The evaluation uses a fixed date to make date-offset scoring reproducible.
- Simulator and real TMS state are never modified. The unconfigured action executor leaves requested writes unknown.
