# TMS integration readiness

**Status: read-only real adapter and dashboard integration implemented; live connectivity remains unverified.** The simulator and its existing write behavior remain available in simulator mode. Production defaults to `unconfigured`; real mode must be explicitly configured and never falls back to the simulator.

## Verified read contract and source

The user reported a successful authenticated request to `https://d2fx6o52qv8n2b.cloudfront.net/v1/ndr?status=open&page=1&per_page=50`. Authentication is `Authorization: Bearer <key>`. The reported response contains `data`, `page`, `per_page`, `total`, and nullable `next_page`; records contain `ndr_id`, `awb`, `brand`, `reason_code`, `courier_remark`, `attempt_no`, `attempted_at`, `payment_mode`, `cod_amount`, `customer` (`name`, `phone`, `preferred_language`), `address` (`line1`, `city`, `pincode`), and `items` (`sku`, `name`, `qty`).

This is the verified read schema supplied for implementation, not evidence that the checked-in adapter has passed a live authenticated request. The adapter sends only GET requests to the official HTTPS origin and validates responses against these fields. No live writes were performed.

## Implemented behavior and limits

| Capability | Current implementation |
|---|---|
| Real TMS configuration | `TMS_MODE=real` requires `TMS_BASE_URL=https://d2fx6o52qv8n2b.cloudfront.net` and raw `TMS_API_KEY`. Configuration is server-side; credentials are not logged or persisted. |
| Evaluator credential isolation | Incoming `tms_api_key` must match the configured key using constant-time comparison. Mismatches fail with a generic 401 before a request. Conversations are scoped to a one-way hash of the configured credential; no silent tenant switch is allowed. |
| NDR feed and lookup | `GET /v1/ndr?status=open&page=N&per_page=50`, optionally filtered by `awb`. Numeric pagination follows `next_page`, rejects loops/invalid pages, deduplicates by `ndr_id`, and rejects conflicting duplicates or malformed response records. |
| Mapping/privacy | Uses only reported fields and existing domain models. Customer identity is a tenant-scoped SHA-256 hash of normalized phone digits; raw phone is not logged or persisted in conversation identity. No external AI provider is used. |
| Rate/retry/timeout | Per-client sliding-window limiter is capped at 30 requests/minute. GET calls use a 10-second timeout, bounded retries for transient 5xx/429/network failures, and `Retry-After`; delays beyond the retry bound are not shortened and retried prematurely. |
| Evaluator API | Existing `POST /api/eval/conversations` and `POST /api/eval/conversations/:id/messages` paths and response schemas are unchanged. |
| Writes, STOP, address validation | Real TMS action writes, TMS opt-out, and pincode serviceability calls are not implemented. Real mode has no simulator fallback; actions cannot be represented as successful TMS writes. Simulator writes remain intact. |
| Live verification | No tenant creation, NDR creation, shipment mutation, or live write was performed for this implementation. Adapter behavior is mock-tested only. |

`listNdrEvents` exposes one validated page to the existing worker, which persists its cursor only after each successful page and resumes after a failure. It deduplicates IDs across pages within a poll; repository idempotency protects repeated events across polls. Worker/outbound messaging remains simulator-only.

## Remaining work before real write-back

Verify official write response/error schemas, idempotency semantics, shipment timeline reconciliation, pincode serviceability behavior, and TMS opt-out semantics before implementing any mutations. Configure real credentials only in the server environment. A live read check may be performed separately with authorized credentials; write verification requires explicit authorization and must not be inferred from mocks.

## Local verification scope

Mocked HTTP tests cover verified-schema mapping, auth mismatch, pagination, duplicate records, partial page failures, malformed responses, 429/5xx handling, rate limiting, and timeout behavior. Evaluator contract and simulator regression tests are included. These checks do not prove live adapter connectivity or real TMS writes.

## M6 safety and G2 brand configuration

**Status: implemented and locally tested in the deterministic application; production rollout remains blocked by real TMS write operations, external messaging, and a full identity provider.**

| Area | Implemented and tested | Limitation |
|---|---|---|
| PII-safe logs | Fastify request logging is disabled; request body/query/params and credentials are redacted; the PII utility masks structured sensitive fields and common free-text values. No LLM integration exists, so there is no prompt path carrying customer PII. | No production telemetry provider was configured or tested. |
| STOP/consent | STOP and configured opt-out phrases are checked before duplicate-message replay; suppression persists in the repository and simulator. New conversations for opted-out customers start suppressed. No automatic re-consent path exists. | Simulator persistence is local; production persistence requires the configured PostgreSQL deployment. |
| Communication safety | Unconfirmed actions remain unconfirmed; real-TMS writes remain unavailable; cancellation routes to human review; no refund/discount/payment-completion promise is produced by the deterministic agent. | Real payment or delivery status cannot be verified without the corresponding write/status API contract. |
| Operator authorization | Operator action routes use the server-configured operator ID, not a request-supplied ID. Production startup requires `OPS_API_TOKEN`, `OPS_OPERATOR_ID`, persistent storage, and rejects simulator mode. | The bearer token is a single shared operator credential. It is not a multi-user identity provider, and there is no role-based authorization. |
| Brand configuration | Strict Zod schemas, safe defaults, persistent repository methods, authenticated list/get/update routes, and brand-scoped language/action/reminder/outreach/escalation/opt-out/address policies are implemented. The authenticated dashboard now lists, creates from safe defaults, validates, edits, and persists the schema-supported fields. | Address pincode and serviceability requirements are fixed true in the schema and shown as immutable. PostgreSQL restart persistence was subsequently integration-tested; existing database rows with an empty legacy brand still need a reviewed backfill before automated processing. |

Development mode may omit the bearer token for the local demo. Production mode fails closed when the configured token or server-side operator identity is missing. The frontend does not contain a compiled-in token; the operator enters the bearer token at runtime, and the UI retains it in memory only. Do not treat this shared-token arrangement as suitable multi-user production identity.

## Automatic outreach and reminders

**Status: implemented behind an opt-in, simulator-only worker; PostgreSQL durability and core worker persistence/recovery behavior have been integration-tested. No external customer messaging occurred.**

| Area | Implemented | Verification / limitation |
|---|---|---|
| Durable job/outbox | PostgreSQL job and worker-state tables persist job status, schedules, attempt counts, safe error codes, idempotency keys, shipment/conversation references, cursor, and leases. Claims use `FOR UPDATE SKIP LOCKED`; expired processing leases can be reclaimed. | Verified by the PostgreSQL 17 integration suite for concurrent claims, leases, retry/cancel transitions, and restart persistence. This is not a production-scale or hosted-database test. |
| Memory mode | The same repository interface supports local simulator development. | In-memory jobs and cursor are lost on process restart; this is not durable scheduling. |
| Scheduling | Initial jobs use the NDR event `attemptedAt` plus 30 minutes as the target and schedule immediately when the event is already due. Missing, invalid, or timezone-less timestamps create failed jobs without a fabricated target. Feed scanning is paginated with a persisted cursor and idempotent enqueue. | The 2,000 bundled pilot events have historical timestamps (December 11–16, 2026), so they cannot demonstrate the 30-minute objective. Simulator tests use synthetic recent events. |
| Worker/retries | Configurable polling, page/batch limits, bounded exponential retry, abandoned-job recovery, duplicate prevention, language and brand policy checks are implemented. Worker is disabled by default and configuration rejects enabling it outside simulator mode. | Message delivery is only a local simulator/customer-demo conversation. No WhatsApp/SMS provider or real TMS is connected. |
| Reminders | Brand delay/policy is used to schedule at most one reminder. Consent, reply history, language, outreach limit, conversation state, and reminder policy are rechecked before delivery. Message source IDs prevent duplicate reminders after an acknowledgement loss. | Operator and automated messages are still application-local; no external delivery receipt exists. |
| Operations | Authenticated API and dashboard list actual stored jobs, display masked identifiers, last attempts, safe error summaries, and status; operators can cancel pending jobs and retry retry-exhausted failures through atomic backend transitions. | Other failed categories and non-pending states cannot be retried/cancelled. Manual retry reuses the same job. |

Worker unit tests run the existing simulator with synthetic recent NDR events and verify scheduling, timestamp rejection, pagination, restart recovery, deduplication, STOP, policy limits, reminders, retries, concurrent claims, and lost-acknowledgement recovery. The PostgreSQL integration suite separately verifies real database claiming, leases, state transitions, and suppression. Neither suite verifies live outreach. Production cannot run this worker while it remains simulator-only; real TMS and external messaging are still blocked/unconfigured. No claim is made that the historical fixture met the outreach SLA.

Verification for the scheduler change: `npm test` passed 136 tests, `npm run typecheck` passed, `npm run build` passed, and `npm run eval` processed 300/300 conversations with 0 excluded and 0 failed. The evaluation reported 67.21% outcome accuracy and 0 confirmed rescues; that task did not tune conversation or evaluator behavior.

## Brand and automation control center

The existing dashboard navigation now separates shipments, conversations, brand policy management, automation monitoring, and the customer chat demo. An authenticated conversation-summary endpoint reads persisted conversations without returning message text; the UI masks shipment references and opens the existing shipment/operator view. Brand controls use only existing configuration fields and the shared strict schema; address verification requirements remain visibly locked to the mandatory `true` policy. Brand reads and writes use the existing authenticated brand routes. The existing authorization mechanism remains a shared operator bearer token, not multi-user identity.

Automation monitoring reads the backend job list and masks shipment/conversation references in the UI. Safe error labels are allowlisted instead of rendering arbitrary stored error strings. Pending jobs can be cancelled; a failed job is manually retryable only when its terminal reason is `retry_exhausted`. Retry uses an atomic failed-to-pending transition on the same row and preserves the total attempt count, preventing repeated clicks from creating duplicate jobs. Other failure categories and states are rejected.

The job list and brand policy views have explicit loading, empty, error, and success states. Brand changes are checked client-side with the shared schema and validated again by the server before persistence. API tests cover unauthorized writes, persisted reloads, invalid configurations, backend-sourced jobs, retry/cancel eligibility, and duplicate action requests; frontend helper tests cover masking, safe error display, retry eligibility, and immutable verification settings. Existing worker tests continue to cover STOP, takeover, closure, resolution, and reminder suppression.

This dashboard remains connected to the existing backend and stored configurations/jobs; it does not represent live TMS or outbound messaging. Brand and job persistence across process restarts were verified against PostgreSQL 17; simulator-only outreach remains disabled by default.

Verification for this control-center change: `npm test` passed 143 tests, `npm run typecheck` passed, and `npm run build` passed. `npm run eval` processed 300/300 conversations with 0 excluded and 0 failed; reported outcome accuracy was 67.21% with 0 confirmed rescues. The evaluator contracts and scoring logic were unchanged.

## Production readiness and deployment preparation

**Status: local deployment preparation implemented; external deployment remains unverified. PostgreSQL integration has been verified against a fresh local PostgreSQL 17 test cluster.**

| Classification | Findings |
|---|---|
| Ready and verified locally | Separate backend build/start and frontend static build; production config validation; body limit (16 KiB); request logging disabled with sensitive request fields redacted; safe API error responses; operator token enforced when configured; simulator rejected in production; health endpoint; synthetic runtime fixture; evaluator route contracts. |
| Implemented and locally verified (non-database) | `/readyz` behavior with injected healthy/unhealthy checks, exact-origin CORS allowlist, security response headers, generic 500 responses, and build-and-run smoke script. The root `npm start` command was started locally and `/healthz` plus `/readyz` returned healthy/ready. |
| Implemented and locally verified against PostgreSQL 17 | Transactional schema bootstrap, `/readyz` database probe, graceful signal-driven Fastify/pool shutdown, persistence across backend restart, concurrent job claims, lease recovery, retries/cancellation, reminder suppression, transaction rollback, and startup failure when PostgreSQL is unavailable. |
| Added but not remotely verified | GitHub Actions CI now provisions PostgreSQL 17 and runs `npm run test:postgres`; this workflow change has not yet run on GitHub. |
| Missing | Versioned database migrations; external identity provider/roles; real TMS write adapter and serviceability/opt-out calls; external messaging provider; production deployment target and deployment smoke credentials. |
| Implemented but not live-verified | Real TMS read adapter for the user-verified NDR contract; mocked HTTP tests cover pagination, mapping, retries, rate limits, and failures. |
| Blocked by external services/credentials | The adapter has not been exercised with credentials in this environment; no outbound messaging provider or deployment target is configured. No external deployment was attempted. |

Latest verification after the real-read adapter changes: `npm test` passed 162 tests; 9 PostgreSQL integration tests were skipped because the dedicated test database URL was not configured for this invocation. `npm run typecheck` passed and `npm run build` passed with non-fatal Rollup warnings from Zod dependency comments. The offline evaluation and smoke checks were not rerun for this adapter change; previous results are historical, not part of this verification.

Runtime uses the synthetic `fixtures/demo-ndr-events.jsonl` by default rather than the official NDR dataset. The official pilot files remain read-only evaluation inputs. Development mode defaults to the local simulator; production requires PostgreSQL and operator credentials, rejects simulator mode, and defaults to `TMS_MODE=unconfigured`. Explicit `TMS_MODE=real` enables read-only NDR lookup when server credentials are supplied. The exact evaluator endpoints and schemas are unchanged; evaluator creation returns 503 while TMS remains unconfigured. The synthetic smoke flow runs only against the local test-mode simulator.

`npm run smoke` builds no artifacts itself; it requires prior backend/frontend builds and launches the compiled API plus Vite preview with ephemeral in-memory storage and the synthetic fixture. It checks `/healthz`, `/readyz`, frontend response, evaluator conversation creation and message submission, an unauthenticated operator API rejection, authenticated dashboard API access, and a simulator-confirmed recovery. It does not test PostgreSQL, live TMS, external messaging, or production hosting. CI runs `npm ci`, unit tests, PostgreSQL integration tests on a temporary PostgreSQL 17 service, typecheck, build, offline evaluation, and smoke without production credentials. No lint command exists.

PostgreSQL bootstrap is idempotent SQL executed transactionally on startup, not versioned migrations. PostgreSQL 17.2 and 18.6 Windows services were detected, but their existing databases rejected non-interactive authentication; neither service/database was modified. PostgreSQL 17 command-line binaries were present outside `PATH`. To keep existing instances untouched, a fresh PG17 cluster was initialized under the session-private directory, bound only to `127.0.0.1:55439`, with a new `dellivery_ndr_test` database. `npm run test:postgres` passed all 9 integration tests against it, including process-restart durability; the suite cleaned its synthetic application rows afterward. No production `DATABASE_URL` was configured, and no production or shared database was used. Without `DATABASE_URL`, normal local application state is ephemeral.

Schema review and integration tests verify the repository's primary/unique keys, message/takeover/job foreign keys, selected timeline/due-job indexes, and `FOR UPDATE SKIP LOCKED` worker claiming. Tests exercised repeated bootstrap, conversation/message/timeline/recovery state, brand configuration, opt-out, jobs and worker cursor across a backend restart; competing claims, lease reclaim, retry counts, cancellation, reminder suppression, rollback after transaction/connection failure, and fail-closed startup. The suite uses synthetic rows only and is guarded to loopback URLs for the exact dedicated test database. It does not establish PostgreSQL 18 compatibility, production load/performance, a hosted service, or live TMS/outbound messaging.

**Deployment boundary:** local simulator flow is verified only after the listed smoke command passes. A public production demo that supports evaluator conversation creation requires configured real-read credentials; real write-back and outbound customer messaging remain unsupported. Do not expose the unauthenticated development server publicly. No live adapter request, WhatsApp/SMS, payment, hosted/production PostgreSQL service, or external deployment capability is claimed; local PostgreSQL 17 persistence and worker behavior have been integration-tested.

## Read-only operations dashboard integration

The operations shipment list and metrics now use the real open-NDR feed when supplied by the real adapter. The service follows bounded pagination, deduplicates by AWB using the latest attempt, merges persisted conversation and action information, then filters and paginates the result. The simulator remains the source in simulator mode.

Successful feed snapshots are cached for 15 seconds and concurrent loads are coalesced. A failed page fails the request without returning a partial snapshot. The feed remains subject to the adapter rate limit and the 1,000-page bound. Large feeds may take time to load. Mocked tests cover real-mode mapping, pagination, empty feeds, failures and repeated cursors. No live read or write was performed for this change, and no outreach was enabled.
