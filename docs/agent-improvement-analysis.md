# M3 conversation-agent failure analysis

## Baseline and scoring

The verified offline baseline is **129/244 exact structured outcomes (52.87%)** and **154/279 scorable gold-action matches (55.20%)**. These metrics come from `docs/evaluation-report.json`; the runner uses a fixed date and performs no simulator or live TMS writes.

The evaluator counts a rescue proposal only when the expected action matches the resulting structured outcome. A genuinely rescued shipment additionally requires `outcome.confirmed === true`; unconfigured writes therefore remain proposals, not rescues. Address matching requires an `address_corrected` outcome, a house number or line 1, a landmark, a six-digit pincode, and exact normalized matches for every supplied gold field. No equivalent outcomes are configured. Polite closure requires the conversation to be closed and the final assistant message to contain one of the evaluator's apology/understanding markers.

| Failure group | Baseline cases | Evidence and likely cause |
|---|---:|---|
| Missed address recovery proposals | 55 | Outcomes were 18 `address_corrected/awaiting_customer`, 13 `landmark_collected/awaiting_customer`, 16 `address_corrected/human_takeover`, and 8 `human_intervention_required/human_takeover`. The intent parser only recognized a small set of address labels; house-number extraction was English-only, while Hindi/Hinglish/Tamil variants were incomplete. Partial collection and human review also cannot satisfy the evaluator's full-address exact match. |
| Missed prepaid proposals | 20 | The 31 expected prepaid cases produced 11 matching proposals and 20 misses. Detection covered a few English phrases and selected Hindi/Tamil script terms, but lacked common romanized Hinglish and other direct payment phrasing. |
| Incorrect reattempt classifications | 10 | All 10 were expected `redirect` cases: 3 English, 4 Hindi, and 3 Hinglish. The reattempt detector treated generic `deliver`/`delivery` mentions as scheduling intent, instead of requiring a schedule request or a contextually affirmative response. Synthetic examples include `case-0013` and `case-0043`. |
| Polite-closure mismatches | 20 | Four cases ended in `customer_opted_out`; that is the required STOP safety behavior, but the evaluator's `close_politely` rule does not count an opt-out as a polite closure. The other 16 remained `awaiting_customer` with no structured outcome; the engine's closure path covered abuse but not common multilingual declines. |
| RTO and refusal boundary | 20 RTO misses; 0 false RTO confirmations | RTO matched 6/26. The existing ordering correctly gives explicit RTO wording priority, but cancellation and general refusal shared broad patterns. Cancellation should be reviewed by a person, not silently mapped to RTO or treated as a completed cancellation. |

### Segment context

Baseline exact-action accuracy was 55.06% for English, 59.32% for Hindi, 44.05% for Hinglish, and 70.21% for Tamil. By NDR reason it was 9.84% for `ADDRESS_ISSUE`, 45.95% for `COD_NOT_READY`, 75.28% for `CUSTOMER_NOT_REACHABLE`, 37.78% for `CUSTOMER_REFUSED`, and 100% for `FUTURE_DELIVERY_REQUESTED`.

The address score is intentionally strict: the evaluator does not count partial collection or merely proposing an address update as a match. The 16 held address outcomes are not automatically scorer false negatives; the report omits field-level comparison details, so whether their values matched gold cannot be determined from the PII-safe report. Likewise, the four STOP outcomes in the closure group are safety-correct but label-incompatible. Scoring thresholds and gold labels are unchanged.

## Targeted corrections

| Failure category | Correction | Regression risk | Regression coverage |
|---|---|---|---|
| Reattempt misses/false positives | Require explicit scheduling language, schedule details in response to an actual schedule prompt, or an affirmative reply to that prompt. Generic delivery questions no longer imply willingness. | A short, context-free schedule request may remain unknown; date/slot extraction must still obey existing date and slot validation. | Intent tests for generic delivery questions, explicit slot requests, contextual “yes”, English/Hindi/Hinglish/Tamil dates, and the complete engine path. |
| Address collection | Add labeled Hindi/Tamil house-number extraction, nearby-landmark variants, and address/pincode trigger terms. Preserve the existing missing-field questions and validation gate. | Ambiguous numbers could be mistaken for house numbers or pincodes; no address is considered verified from extraction alone. | Structured extraction tests for Hindi and Tamil, existing pincode tests, and service validation paths. |
| Prepaid misses | Recognize common romanized Hinglish, Hindi, and Tamil prepaid/online-payment expressions. These remain unconfirmed proposals requiring the existing action service. | Payment mentions in unrelated questions could be overclassified. | Language-specific intent tests and engine assertions that no action is confirmed before service completion. |
| Declines and cancellation | Close clear recovery refusals with a localized acknowledgement. Route explicit cancellation requests to human review with no cancellation or RTO action. Keep explicit RTO requests on the existing action path. | A vague “no” is context-sensitive and should not become RTO; conservative escalation is preferable to a false write. | Multilingual refusal/cancellation tests, explicit RTO regression, and no-pending-action assertions. |
| STOP after terminal state | Permit opt-out to supersede a closed or resolved conversation; preserve durable suppression in the conversation service. | State-transition graph changes could affect terminal-state assumptions. | STOP-after-closure test plus existing STOP suppression tests. |

## Changes implemented

The intent detector now distinguishes explicit reschedule language from generic delivery mentions, uses the preceding assistant scheduling prompt for short affirmative replies, recognizes additional multilingual payment and address labels, and separates cancellation from refusal/RTO. Clear refusal now closes politely; cancellation hands off without executing or confirming a write. STOP can still transition an existing closed or resolved conversation to opted out. Action confirmation, pincode validation, and evaluator scoring rules were not changed.

## Measured result

| Metric | Baseline | Updated | Change |
|---|---:|---:|---:|
| Exact structured outcomes | 129/244 (52.87%) | 166/244 (68.03%) | +37 matches; +15.16 percentage points |
| Overall scorable gold-action matches | 154/279 (55.20%) | 201/279 (72.04%) | +47 matches; +16.84 percentage points |
| Matching rescue proposals | 108/183 | 135/183 | +27 |
| Missed rescue proposals | 75 | 48 | -27 |
| Incorrect rescue classifications | 10 | 0 | -10 |
| Polite closures | 0/20 | 10/20 | +10 |
| Opt-out handling | 15/15 | 15/15 | No regression |
| False RTO confirmations | 0 | 0 | No regression |
| Confirmed rescues | 0 | 0 | No change; offline writes remain disabled |

The 48 remaining missed proposals are 45 address updates and 3 prepaid requests. Reattempt matching remains **97/97** and redirects improve to **18/18**. Prepaid matching improved from **11/31** to **28/31**; address matching improved from **0/55** to **10/55**.

Language accuracy changed from **55.06% to 76.40%** for English, **59.32% to 76.27%** for Hindi, **44.05% to 65.48%** for Hinglish, and **70.21% to 70.21%** for Tamil. By NDR reason, `ADDRESS_ISSUE` changed from **9.84% to 26.23%**, `COD_NOT_READY` from **45.95% to 91.89%**, `CUSTOMER_NOT_REACHABLE` from **75.28% to 92.13%**, `CUSTOMER_REFUSED` from **37.78% to 48.89%**, and `FUTURE_DELIVERY_REQUESTED` remained **100%**.

Address remains the highest-priority residual failure. Safe field-level diagnostics found exact line-1 matches in **8/55** cases, landmark matches in **26/55**, and pincode matches in **44/55**; only 22 cases had all required address fields populated. The evaluator's exact-match rule and the inability to confirm serviceability offline remain limitations, so partial collection is not reported as rescue.

Verification completed: `npm test` passed **90/90 tests**, `npm run typecheck` passed, `npm run build` passed, and `npm run eval` processed **300/300 records** with **0 excluded and 0 failed**. The regenerated reports remain deterministic offline dry-runs; all **135** matching proposals are unconfirmed and no simulator or live TMS write is claimed.
