# Dellivery NDR Rescue — Implementation Plan

## Requirement coverage status

The local pack does not include the detailed M1–M6/G1–G2 descriptions. The implementation instruction supplies two exact evaluation route contracts, which are preserved in the API and README. The M/G labels remain unmapped rather than assigning invented behavior.

| Requirement | Implementation module | Expected behavior | Verification method | Priority |
|---|---|---|---|---|
| M1 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| M2 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| M3 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| M4 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| M5 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| M6 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| G1 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |
| G2 | Pending exact rubric | Contract not supplied; cannot assign behavior | Add route/contract tests from the official specification | Unverified |

**Known evaluation endpoints:** `POST /api/eval/conversations` accepts `{"awb":"...", "tms_api_key":"..."}` and returns `{"conversation_id":"...", "messages":[{"text":"..."}]}`; `POST /api/eval/conversations/{id}/messages` accepts `{"text":"..."}` and returns `{"messages":[{"text":"..."}]}`. These are application evaluation routes, not TMS routes. TMS routes remain unverified; the README's tenant-creation path was not called.

## Three-day build sequence (after contracts and credentials are available)

### Day 1 — Contract-first foundation

- Obtain the detailed M1–M6/G1–G2 spec and TMS API docs; turn the known evaluation schemas and any newly documented contracts into passing tests.
- Establish the TypeScript service/UI skeleton and database schema for NDR, conversation, consent/opt-out, operation outbox, and audit history.
- Implement the deterministic policy/domain layer and offline evaluation harness against the 300 labeled conversations. Report per-action and per-language results; do not tune only for aggregate accuracy.
- Add safety tests for STOP, one reminder, Sunday/three-day scheduling bounds, prohibited promises, order disputes, and unsupported pincodes.

### Day 2 — Integrations and operational workflow

- Implement documented TMS polling with pagination and rate limiting; use a mock adapter until a sandbox tenant/key is explicitly authorized.
- Implement durable write-back/outbox with stable idempotency keys, bounded retries, timeout reconciliation, and human-visible failure states.
- Implement conversation state, simulator/chat adapter, redacted logs, opt-out suppression, and operator takeover.
- Test repeated events, duplicate requests, 5xx/timeouts, and opt-out races.

### Day 3 — Dashboard, end-to-end checks, release

- Complete the desk dashboard, takeover controls, rescue metrics, and cost-per-rescue calculation with clearly stated definitions.
- Run all rubric contract tests, fixture/evaluation tests, and an end-to-end sandbox or mock workflow; fix policy violations before accuracy tuning.
- Validate secret handling, PII redaction, accessibility on the ops workflow, health checks, database backup/recovery, and deployment configuration.
- Deploy a single persistent Node service plus managed PostgreSQL; perform a small authorized pilot only after TMS/chat credentials and operational sign-off.

## Acceptance gates from verified business materials

- Eligible NDR outreach is initiated within 30 minutes; supported customer language is respected, and missing language is handled safely.
- Reattempt date is within the allowed window, not Sunday, and uses an allowed slot.
- Address changes require house number, landmark, and serviceable pincode before TMS write.
- COD-not-ready may offer prepaid using the TMS payment link; never invent discounts, refunds, or free delivery.
- STOP triggers opt-out and prevents future messages; no-reply gets at most one reminder before handoff.
- Every write is auditable and duplicate-safe; uncertain TMS outcomes are not blindly retried.
- The desk can view all conversations and take over; the dashboard tracks RTO, reattempt success, resolution time, and cost with documented denominators.

These are business acceptance targets, not substitutes for the missing M/G evaluation rubric. Metrics from the brief are RTO below 24% (baseline stated as 31% for pilot brands), reattempt success above 70%, median resolution under two hours, and an Ops-head cost target of INR 10 per rescued shipment. Their definitions and reporting window need to be made explicit before claiming success.

## Immediate next task

The two evaluation route contracts are implemented and covered by tests. The next task is to obtain the detailed M1–M6/G1–G2 requirements and accessible official TMS documentation, then connect a documented TMS adapter while preserving the evaluation route contracts.

## Implemented foundation

- Monorepo: `packages\shared`, `packages\backend`, and `packages\frontend`; no Docker.
- Evaluation request/response schemas use Zod and are enforced at both exact POST paths. The default TMS adapter returns an explicit `503`; fixture injection is used only in tests.
- Deterministic English/Hindi/Hinglish/Tamil conversation engine, transition checks, one-reminder policy, permanent local opt-out, address/schedule guards, operator ownership service, PII-safe logging helpers, and action idempotency/outcome reconciliation interfaces.
- PostgreSQL schema/repository and a clearly ephemeral in-memory development repository. `DATABASE_URL` is mandatory in production.
- The React UI currently reports service/storage/TMS readiness only. No authenticated operations API, customer chat provider, LLM provider, or real TMS transport is configured.

From the workspace root, use `npm install`, `npm run dev:api`, and `npm run dev:web` (in separate terminals). Quality checks are `npm test`, `npm run typecheck`, and `npm run build`. Copy `.env.example` to `.env` only if you need local configuration; never put real credentials in source control.
