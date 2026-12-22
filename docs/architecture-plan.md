# Dellivery NDR Rescue — Architecture Plan

## Status and guiding decisions

**Verified constraints:** Windows development, no Docker; 2,000 NDR fixtures and 300 labeled conversations; customer PII must not enter third-party AI logs; STOP is permanent; TMS writes must avoid duplicate reattempts. Exact evaluation endpoint contracts are supplied in the implementation instruction and remain unchanged. The sandbox NDR read contract is user-verified; write response contracts, chat provider, LLM provider, and deployment account remain unavailable.

**Recommendation:** a small TypeScript modular monolith, deployed as a persistent Node service plus a managed PostgreSQL database. No Docker dependency. Keep the route layer replaceable until the exact evaluation contracts are supplied. Avoid serverless-only execution for polling and a durable write queue.

## Components

| Concern | Recommended design |
|---|---|
| Frontend | React operations dashboard served from the same origin as the API. Conversation list/detail, status, proposed actions, takeover, and operational metrics. Use role-gated access and mask contact/address fields by default. |
| Backend | Node.js 24 + TypeScript, Fastify, and separate domain, API, worker, and adapter modules. The exact evaluator routes are implemented and covered by contract tests. |
| Database | Managed PostgreSQL for durable conversation state, unique constraints, audit history, and concurrent desk access. Keep schema portable and local tests self-contained; no Docker. |
| LLM | Provider adapter with structured intent extraction and a deterministic policy/state machine as the authority for actions. No provider is selected by the source pack. Do not send raw customer turns, phone numbers, addresses, pincodes, or identifiers to a third party; only consider a provider after privacy/log-retention terms and redaction behavior are verified. If safe minimization cannot be guaranteed, use deterministic rules and human review instead. |
| Orchestration | Persist a state machine per NDR: new → contacted → awaiting response → proposed/confirmed action → written back or human handoff. Enforce one reminder, permanent opt-out, allowed slots/days, address validation, and no-promise policy in deterministic code. |
| TMS integration | `DelliveryReadClient` reads the verified, paginated NDR endpoint with defensive schema validation, deduplication, a 30/minute limit, timeouts, bounded retries, and tenant-scoped IDs. Keep simulator implementation separate. Do not enable the real outreach worker until customer messaging and authorization workflows are designed. |
| Write-back | Transactional outbox plus a unique operation record per shipment/action. Generate a stable idempotency key per logical mutation and reuse it across retries. Record pending/succeeded/failed/ambiguous states; do not issue a fresh reattempt after an uncertain result without reconciliation. Use bounded exponential backoff with jitter for transient failures, respecting documented retry headers when verified. |
| Customer chat | Channel adapter and durable send queue; the channel/provider is unspecified. During development, use a simulator against the sample conversations rather than contacting real customers. Persist delivery state and suppress all sends after opt-out. |
| Human takeover | Desk action locks automated outbound for that conversation, records operator ownership and an audit event, and retains the full state for safe resumption. Escalate ambiguous intent, repeated failures, abusive/dispute cases, and unsupported addresses. |
| Privacy | Keep raw fixtures read-only and out of logs. Redact structured identifiers and message content from logs/traces; never log secrets. Restrict access, encrypt data in transit/at rest through the host/database, minimize retention, and audit sensitive reads/writes. Do not claim message redaction is complete until tested against mixed-language and free-text address cases. |
| Evaluation | Offline harness over the 300 labeled examples: action accuracy/confusion matrix, language slices, safety-policy violations, and scheduling/address validation. Add fixture-driven tests for the 2,000 NDR events, pagination, duplicate delivery, retries, opt-out, and takeover. Keep rubric endpoint contract tests separate and exact. |
| Deployment | One persistent Node API/worker service and managed PostgreSQL, configured through the deployment host's secret store. Add health/readiness checks, structured redacted logs, DB backups, and a mock-TMS mode. Hosting provider and credentials remain unknown. |

## Reliability and policy boundaries

The user-reported verified sandbox read contract uses 50 NDR rows per page and a 30-requests/minute/key limit. The read adapter pages sequentially, applies a per-instance limiter, honors bounded `Retry-After`, and retries transient failures. Write idempotency, ambiguous-write reconciliation, webhooks, and write schemas are not implemented or assumed.

An LLM may classify customer intent, but it must not override policy: no Sunday/unsupported reattempts, no unvalidated address writes, no second reminder, no promise of discount/refund/free delivery, and no message after STOP. Unknown language, uncertain intent, payment/write failures, or dispute should route to a person. The STOP path should persist opt-out before any subsequent send can be queued.

## Decisions blocked on evidence

1. **Evaluation rubric:** the exact M1–M6/G1–G2 descriptions are not in the local assignment pack; the two evaluation endpoint contracts are known and must be preserved.
2. **TMS writes:** verify official write schemas, idempotency behavior, and reconciliation before implementing any mutation.
3. **Chat and LLM providers:** neither is named. Validate provider privacy terms, delivery semantics, and credentials before selection.
4. **Metrics:** define rescued-shipment attribution, cost calculation, and reporting window with the business owner before presenting dashboard rates as official.
