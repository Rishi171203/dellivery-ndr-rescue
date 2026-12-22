# Implementation log

## Delivered

- Added a fixture-backed, development-only TMS simulator for the 2,000 NDR records. It supports paginated reads, shipment state changes, address/pincode validation, opt-out state, rate limiting, injected 500/timeouts, duplicate requests, and lost write responses.
- Connected the deterministic conversation service to simulator actions, persistent action records, idempotency/reconciliation, message deduplication, and shipment timeline events.
- Added authenticated operator APIs for shipment filtering/search, metrics, conversations, timelines, takeover/resume/close, reminders, operator messages, and outcome review. Added simulator-only customer chat APIs.
- Replaced the readiness screen with a shipment operations console and customer chat demo. Displayed metrics come from application data; simulator actions are explicitly identified as local-only.
- Kept evaluation endpoint request/response contracts unchanged and blocked simulator/customer-demo routes when TMS mode is unconfigured.
- Added conditional shared-package exports so development uses TypeScript sources while the built Node service resolves compiled package output.
- Added `npm run eval`, which evaluates the official sample through the existing conversation service with an unconfigured, no-write action adapter. It emits PII-free JSON and Markdown reports under `docs/`.

## Verification

- `npm test`: 70 tests passed across 14 files.
- `npm run typecheck`: passed.
- `npm run build`: passed.
- `npm run eval`: processed all 300 records; 0 excluded, 0 failed, 0 unsupported.
- Evaluation results: exact structured outcome accuracy 129/244 (52.87%); overall scorable gold-action matches 154/279 (55.20%); 21 no-reply cases are unscored for reminder timing.
- Evaluation safety results: opt-out 15/15; polite closure 0/20; false RTO confirmations 0.
- Rescue analysis: 183 labeled rescue opportunities, 108 matching but unconfirmed proposals, 75 missed proposals, and 0 confirmed rescues. Gross avoided RTO cost is ₹0 at each scenario; net savings are omitted because implementation costs are unavailable.
- Runtime smoke tests: built and development APIs both started; `/healthz` returned `ok`; the development API listed 2,000 simulator shipments.

## Requirement status

| Requirement | Status | Evidence / limitation |
|---|---|---|
| M1 Discovery note | Complete | `docs/discovery.md`; pilot data remains unchanged. |
| M2 TMS integration | Partial / blocked | Simulator works locally. Official TMS hostname is unresolved; real adapter has no verified routes and returns an explicit unavailable result. |
| M3 Conversation agent | Partial | Deterministic English, Hindi, Hinglish, and Tamil flows; no LLM or production messaging provider. |
| M4 Write-back and timeline | Partial | Idempotent simulator writes, ambiguous-result reconciliation, action records, and timelines work; no real TMS write-back. |
| M5 Ops console | Partial | Functional simulator queue, filters/search, detail, timeline, takeover, review, and customer demo; no live provider integration or multi-user identity system. |
| M6 Safety | Partial | STOP suppression, address/pincode checks, no premature action confirmation, and PII-safe logs are covered; production identity and external-channel safeguards remain. |
| G1 Evaluation harness and rescue cost | Complete (offline) | `npm run eval` processes all 300 official sample rows and writes reproducible, PII-free JSON/Markdown reports. It does not claim live rescues; action proposals remain unconfirmed without a TMS. |
| G2 Brand configuration | Partial | Fixture brand labels are displayed; configurable brand policies/settings are not implemented. |

## Remaining blockers

- No verified production TMS contract, live write-back, webhook/polling worker, or payment-link integration.
- Real external outreach is not implemented. A simulator-only automatic outreach/reminder worker is documented in the latest implementation entry; PostgreSQL persistence is not integration-tested.
- Simulator and development conversation state are in memory and reset on restart. PostgreSQL repositories/configuration exist, but no live database integration test was run.
- Operator authorization uses a shared bearer token and request-supplied operator ID; a real multi-user identity provider is needed before production use.
- No actual WhatsApp integration or editable brand configuration. Offline avoided-cost estimates remain zero because no action is confirmed without a TMS; net savings cannot be calculated without implementation costs.

## TMS integration readiness — 2026-12-22

- The official documentation hostname returned no A/AAAA records. TCP 443 failed and one read-only HTTPS GET failed during DNS resolution; no retry was made. No tenant, key, authenticated request, or TMS write was made.
- Confirmed there is no real TMS adapter. Production uses `TMS_MODE=unconfigured`; the simulator remains development-only. Shipment lookup fails explicitly, while writes and reconciliation remain `unknown`.
- Tightened the shared retry policy to a maximum of five attempts and capped server-provided retry delays. Added synthetic policy tests for 429, 500, 408, 401, and aborting timeout signals, plus tests that the unconfigured adapter cannot report success.
- Existing simulator tests cover pagination, lost write responses, duplicate prevention, and reconciliation. These are local-only tests, not live API verification.
- Added `docs/implementation-status.md` to distinguish assignment notes from verified official contracts and enumerate the outstanding requirements.
- Verification: `npm test` passed 111 tests; `npm run typecheck`, `npm run build`, and `npm run eval` passed. Evaluation remained 300/300 processed, 0 excluded/failed, 71.33% overall, and 0 confirmed rescues.

## M6 safety and G2 brand policies

- Added strict brand configuration validation, safe defaults, repository persistence, and authenticated list/get/update routes. Runtime policy is selected from the shipment's persisted brand and applies supported-language restrictions, allowed action categories, reminders, outreach limits, NDR escalation rules, configured opt-out phrases, and mandatory address/pincode validation.
- Brand routes require operator authentication, reject path/body brand mismatches and invalid policies, and now register independently of the metrics handler. Unknown-language conversations are handed to a human without sending an unsupported-language automated greeting.
- Removed request-supplied operator identity from operator action contracts. The server derives ownership from `OPS_OPERATOR_ID`; production fails closed without `OPS_API_TOKEN`, `OPS_OPERATOR_ID`, persistent storage, or when simulator mode is selected. This remains a single shared operator credential, not a multi-user identity provider.
- Opt-out suppression is checked before duplicate-message replay and is persisted in the repository; duplicate STOP messages cannot re-enter normal automation. No automatic re-consent path is provided.
- Disabled Fastify request logging and configured redaction for request bodies, query/route parameters, cookies, authorization headers, and sensitive fields. PII masking tests cover names, AWBs, addresses, contact data, pincodes, and credentials. There is no LLM integration or prompt path.
- Added tests for brand defaults, validation, persistence, isolation, action restrictions, supported languages, reminder/outreach limits, authenticated configuration routes, unconfirmed action wording, payment/refund promises, duplicate STOP handling, and PII redaction.
- At the M6 safety/G2 policy milestone, brand editing was API-only; the later control-center entry below adds the dashboard editor. Production identity remains single-credential; automated PostgreSQL integration tests were not run; existing legacy conversations with an empty brand need reviewed backfill before automated processing. Communication tone currently affects brand sign-off formatting, not the underlying language templates.
- Verification: `npm test` passed 119 tests; `npm run typecheck` passed; `npm run build` passed; `npm run eval` processed 300/300 records with 0 excluded and 0 failed. Offline overall gold-action accuracy was 199/279 (71.33%), exact structured matches were 164/244 (67.21%), opt-out was 15/15, polite closure was 10/20, and confirmed rescues were 0 because the runner has no write executor.
- Real TMS remains unconfigured. No live TMS request or write was made.

## Automatic simulator outreach and reminders

- Added PostgreSQL-backed `outreach_jobs` and worker-state persistence for initial outreach and reminders, with idempotency keys, scheduled/target timestamps, status, attempt count, safe error codes, conversation/shipment references, a persisted feed cursor, `FOR UPDATE SKIP LOCKED` claims, expiring leases, and abandoned-job recovery. The in-memory implementation follows the same interface but loses jobs/cursor on restart.
- The opt-in worker scans paginated NDR events, computes the 30-minute target from `NdrEvent.attemptedAt`, and schedules delivery immediately for already-due events. Missing, invalid, and timezone-less timestamps produce failed jobs without inventing target times. Persisted end-of-feed cursors are retained so later appended simulator events can be found after a poll cap.
- Initial outreach and one reminder run through the existing conversation service and local simulator/customer-demo channel only. Reminders use the brand-configured delay and recheck opt-out, replies, human takeover, closure/resolution, language, outreach limits, and reminder policy immediately before delivery. Stable conversation IDs and source-message IDs recover after lost acknowledgements without sending duplicate messages.
- Added authenticated operations job listing/cancellation for pending jobs and queue status visibility in the existing dashboard. Worker configuration is disabled by default, configurable via `.env`, and rejected outside simulator mode. No WhatsApp/SMS provider or live customer outreach was used.
- Tests use synthetic recent events in the existing simulator; the scheduling case sent one local initial message with a recorded 30-minute target and no simulator TMS write. Additional cases cover pagination across polls, invalid timestamps, idempotency, job recovery, duplicate prevention, STOP, policy restrictions, reply/takeover/closure/resolution suppression, retry exhaustion, concurrent claims, and lost acknowledgement recovery. This is not a PostgreSQL integration test.
- PostgreSQL could not be exercised because neither `DATABASE_URL` nor an isolated test database was configured. Production cannot run this simulator-only worker; actual durable production scheduling requires a verified real TMS feed and an approved outbound provider. The bundled fixture timestamps are historical and do not demonstrate the 30-minute SLA.
- Final verification: `npm test` passed 136 tests; `npm run typecheck` and `npm run build` passed; `npm run eval` processed 300/300 conversations, with 0 excluded and 0 failed. Evaluation reported 67.21% outcome accuracy and 0 confirmed rescues; conversation/evaluation logic was not tuned for this task.

## Brand and automation control center

- Extended the existing dashboard navigation with separate conversation, brand-policy, and automation views. The authenticated conversation summary API returns no message text; the UI masks shipment references and opens existing shipment/operator actions. The brand form lists persisted configurations, creates from the existing safe defaults, exposes every editable field supported by the strict schema, validates before PUT, and shows load/save/error states. Mandatory pincode and serviceability policies are shown as immutable.
- Automation view consumes the authenticated job-list API, masks shipment and conversation references, displays backend status, schedule, target, last attempt, attempt count, and allowlisted error summaries, and supports refresh. Pending cancellation remains available. Added a secure retry API for only `retry_exhausted` failed jobs; the atomic transition reuses the same job, preserves attempt count, and rejects duplicate/invalid transitions.
- Added API and helper tests for persisted policy reload, unauthorized update, invalid policy, backend job state, retry/cancel eligibility, duplicate action calls, masked identifiers, and safe error display. Existing worker tests continue to cover STOP, takeover, closure, and resolution suppression.
- Verification: `npm test` passed 143 tests; typecheck and production build passed; offline evaluation processed 300/300 conversations with 0 excluded and 0 failed, reporting 67.21% outcome accuracy and 0 confirmed rescues. Real TMS, external messaging, and PostgreSQL durability remain unverified; no live customer messages were sent.

## Production readiness and deployment preparation

- Audited runtime startup, environment validation, authentication, simulator boundaries, evaluator routes, frontend build/API configuration, and PostgreSQL schema/repository logic. Production remains fail-closed: PostgreSQL and operator credentials are required, simulator mode is rejected, and TMS defaults to `unconfigured`. The exact evaluator routes and payload schemas were not changed.
- Added `/readyz` with a `SELECT 1` readiness probe when PostgreSQL is configured, exact-origin allowlisted CORS, security response headers, generic safe error responses, and SIGINT/SIGTERM shutdown that closes Fastify and the database pool. PostgreSQL schema bootstrap now runs in a transaction; it is still idempotent bootstrap SQL, not versioned migrations.
- Changed the simulator's default runtime fixture to a new one-row fictional dataset at `fixtures/demo-ndr-events.jsonl`; it contains no customer contact details. The official pilot files remain untouched and are not the runtime default.
- Added `npm start`, Vite preview support, `scripts/smoke.mjs`, and `.github/workflows/ci.yml`. Smoke checks run only against the synthetic simulator and ephemeral in-memory storage. CI has no production secrets and runs install, tests, typecheck, build, offline evaluation, and smoke.
- Updated README and implementation status with local setup/reset, environment variables, static frontend/backend deployment topology, database bootstrap limitations, smoke instructions, and explicit production blockers. No Docker or provider-specific artifacts were added because neither is needed for local use and no hosting target was selected.
- PostgreSQL could not be verified: no `DATABASE_URL` is configured and `psql` is absent. A localhost TCP probe succeeded but a read-only PostgreSQL client connection did not complete; no database was queried or changed. No PostgreSQL integration test ran. This does not establish that a database service is absent, only that a usable test database was not available.
- Verification: `npm test` passed 148 tests; `npm run typecheck` passed; `npm run build` passed with pre-existing non-fatal Rollup annotation warnings from Zod; `npm run eval` processed 300/300 records with 0 excluded/failed and 67.21% outcome accuracy; `npm run smoke` passed health, readiness, frontend, evaluator create/message, operator-auth, dashboard API, and simulator recovery checks. Root `npm start` was also started locally and returned healthy/ready.
- No live TMS request, external customer message, PostgreSQL integration, or external deployment was performed. Public production evaluator conversation creation remains blocked until a verified real TMS contract is configured; the local simulator demo is not production mode.

## Master Prompt 10 — verified TMS integration audit (blocked; no adapter changes)

- Reviewed the supplied pilot-pack README, client brief, kick-off transcript, discovery/architecture/implementation plans, shared evaluator schemas, TMS client/action interfaces, unconfigured adapters, retry/rate-limit utilities, and current tests. No Swagger/OpenAPI file or separate TMS API spec exists in the workspace.
- Verified application contract only: `POST /api/eval/conversations` accepts `{awb,tms_api_key}` and returns `{conversation_id,messages:[{text}]}`; `POST /api/eval/conversations/{id}/messages` accepts `{text}` and returns `{messages:[{text}]}`. Existing schemas and route tests cover these exact paths/contracts. The application key is passed to the TMS client interface; the current unconfigured client makes no outbound request and does not log the key.
- The pilot README only lists `POST /v1/sandbox/tenants`; it supplies no verified auth, payload, response, or key lifecycle. The transcript reports a 50-row page, 30 requests/minute/key, intermittent 500s, `Idempotency-Key` deduplication, and pincode/opt-out/payment operations, but provides no wire schemas or sufficient API semantics. These remain unverified assignment notes. Fixture fields do not prove TMS schemas.
- Used the existing bounded 2026-12-22 connectivity result in `docs/implementation-status.md`: DNS returned no A/AAAA records; TCP 443 failed; one unauthenticated HTTPS GET failed at DNS. TLS certificate validation and HTTP/application responses were not reached. Did not retry the host, create a tenant/key, or make any live request.
- Per the no-guessing requirement, stopped before implementing a real adapter or a mock server with invented endpoints. Existing unit/simulator tests are not official-contract mock integration tests. Production remains fail-closed and evaluator creation returns a safe 503 while TMS is unconfigured; writes/reconciliation remain `unknown`.
- Updated README and implementation status with source-qualified confirmed facts, unverified claims, connectivity results, and exact unblock steps. No evaluator contracts, scoring, code, or pilot data were changed; architecture plan required no change.
- No live sandbox verification occurred. Unblock by restoring official docs DNS/access or obtaining an authoritative sandbox OpenAPI/spec from the TMS owner; then verify auth, lookup/feed pagination, actions, idempotency/reconciliation, rate limits, and error schemas before implementing and testing a separate adapter.

## Master Prompt 11 — PostgreSQL integration, durability, and recovery

- Detected PostgreSQL 17.2 and 18.6 Windows services running. Non-interactive connections to their existing instances could not authenticate; neither service or database was changed. PostgreSQL 17 command-line binaries were installed outside `PATH`.
- Created a separate fresh PostgreSQL 17.2 cluster under the private session directory, bound only to `127.0.0.1:55439`, and created only the dedicated `dellivery_ndr_test` database. The suite is guarded to exact loopback hosts and database name, refuses to start when its application tables are populated, uses synthetic records, and truncates its test rows at completion. No production/shared database, credentials, or pilot data were used.
- Added `scripts/assert-postgres-test-env.mjs`, the root `test:postgres` script, and `packages/backend/src/persistence/postgres.integration.test.ts`. Nine integration tests cover schema re-bootstrap and selected indexes/constraints; application writes surviving an actual backend process restart; concurrent claims and lease recovery; retry counts and cancellation; STOP, takeover, closed, and resolved reminder suppression; transaction rollback after invalid writes and terminated connections; fail-closed startup on unavailable PostgreSQL; and database-operation errors after pool closure.
- Added a PostgreSQL 17 service and dedicated integration-test step to GitHub Actions. This workflow edit has not yet been run on GitHub.
- Updated README setup/cleanup instructions and current PostgreSQL verification notes in implementation status. Normal local mode still uses ephemeral memory without `DATABASE_URL`; production requires PostgreSQL. Database bootstrap remains idempotent SQL rather than versioned migrations.
- Verification: `npm run test:postgres` passed 9/9 against the isolated PostgreSQL 17 cluster; `npm test` passed 148 tests with the opt-in PostgreSQL suite skipped; `npm run typecheck` passed; `npm run build` passed with existing non-fatal Zod/Rollup annotation warnings; `npm run eval` processed 300/300 rows (0 excluded/failed), 67.21% outcome accuracy, 0 confirmed rescues; `npm run smoke` passed.
- Verified scope is local PostgreSQL 17 and synthetic app state only. PostgreSQL 18, production or hosted-database behavior, production load, and external services remain unverified. The evaluator endpoints/scoring and official pilot dataset were unchanged; no live TMS call or customer message was made.
