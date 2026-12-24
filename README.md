# Dellivery NDR rescue: pilot pack (India AI Open, Round 2, FDE Build)

- client_brief.md: what Dellivery wants and the constraints.
- kickoff_transcript.md: the kick-off call. Messy, like real ones.
- ndr_events.jsonl: 2,000 NDR events as the TMS sandbox seeds them.
- sample_conversations.jsonl: 300 customer conversations (English, Hindi, Hinglish, Tamil) with the gold outcome for each, for your eval harness. customer_turns are what the customer writes, in order; an empty list means the customer never replies.

The current TMS sandbox base URL is `https://d2fx6o52qv8n2b.cloudfront.net`. The authenticated read-only NDR contract and response fields were confirmed by a user-reported live request to `GET /v1/ndr?status=open&page=1&per_page=50`. The backend includes a separate real read adapter for that NDR feed and evaluator shipment lookup. Mocked HTTP tests cover its mapping and request policies; this repository has not performed a live authenticated request with the configured adapter.

**Real TMS writes are not implemented.** The real adapter is read-only: action execution, TMS opt-out, and pincode serviceability checks remain unavailable. Simulator mode and its writes are preserved. In real mode, the application does not silently fall back to the simulator, and unsupported writes remain unconfirmed. See [`docs/implementation-status.md`](docs/implementation-status.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md) for boundaries and setup.

To select real read mode, configure `TMS_MODE=real`, `TMS_BASE_URL=https://d2fx6o52qv8n2b.cloudfront.net`, and the server-side raw `TMS_API_KEY`. The evaluator's `tms_api_key` must match this configured key; it is never used to switch tenants or forwarded independently. Keep credentials out of frontend variables and source control.

## Offline evaluation

From the repository root, run:

```powershell
npm run eval
```

The command evaluates every usable row in `sample_conversations.jsonl` through the existing conversation service with an unconfigured, no-write action adapter. It creates `docs/evaluation-report.json` and `docs/evaluation-report.md`; reports contain synthetic row IDs and aggregate labels only, never source messages or customer/address data.

Structured outcome accuracy requires the expected action and its available fields to match exactly. No outcome aliases are treated as equivalent, and partial address collection is not scored as a completed address update. `no_promise` and `redirect` are separately checked as behavior labels. No-reply records are excluded from accuracy because the dataset has no elapsed-time or reminder-delivery labels. A rescue requires an exact gold match and an explicitly confirmed action; an unconfirmed proposal is not counted as rescued. Gross avoided RTO cost is calculated only for confirmed rescues at ₹150, ₹175, and ₹200 per shipment. Net savings are omitted because implementation costs are unavailable.

The read adapter's retry, rate-limit, and timeout tests use mocked HTTP responses; write idempotency/reconciliation tests use the local simulator. None are live TMS write tests.

## Safety and brand policies

The deterministic conversation service enforces persistent STOP suppression, configured language/action/reminder/outreach/escalation policies, mandatory pincode and serviceability checks, and confirmation only after an action result is verified. It does not use an LLM or send customer data to an LLM. Simulator behavior is development-only; real TMS mode is read-only and requires explicit server configuration.

Brand policies are managed through the authenticated operator API:

- `GET /api/ops/brands` lists stored configurations.
- `GET /api/ops/brands/:brand/config` creates safe defaults on first access and returns the configuration.
- `PUT /api/ops/brands/:brand/config` validates and persists a complete configuration; the path brand must match the body.

Send `Authorization: Bearer <OPS_API_TOKEN>`. Production also requires `OPS_OPERATOR_ID`, a persistent `DATABASE_URL`, and a 32-character minimum operator token; the server assigns that configured operator identity rather than accepting one from request bodies. This is a single shared operator credential, not a multi-user identity provider. The frontend asks for the token at runtime and keeps it in memory only; it is not compiled into frontend assets. Configure tokens and TMS credentials only on the server/deployment environment.

The existing operations dashboard now has **Shipments**, **Conversations**, **Brands**, **Automation**, and **Customer chat demo** navigation. The authenticated Conversations view loads a backend summary list (`GET /api/ops/conversations`) without message text and opens the related shipment for existing operator actions. The Brands section lists persisted policies, creates a new brand from server-side safe defaults, validates edits with the shared strict schema, and saves through `PUT /api/ops/brands/:brand/config`. It covers languages, tone, allowed actions, reminder and outreach limits, escalation reasons, and opt-out phrases. Address pincode and serviceability checks are fixed to required by the existing schema, so the UI shows them as immutable safeguards rather than offering unsupported toggles.

## Simulator outreach scheduler

The opt-in background worker scans the simulator NDR feed, schedules an initial customer-demo message from the event's `attemptedAt` timestamp, and schedules at most one reminder according to the active brand policy. The 30-minute target is recorded as `attemptedAt + 30 minutes`; it is not claimed as met merely because a job was queued. The worker rechecks consent, conversation state, supported language, and brand limits immediately before a reminder.

To enable it locally, set `OUTREACH_WORKER_ENABLED=true` in `.env` and run `npm run dev:api`. The worker runs only in simulator mode, which uses the local customer-demo channel; it cannot send WhatsApp, SMS, or other external messages. **Do not enable it against the bundled historical pilot fixture for a live demo:** those NDR timestamps are historical, so jobs are already overdue. Worker behavior is covered by deterministic simulator tests with synthetic recent events:

```powershell
npm test -- --run packages/backend/src/application/outreach-worker.test.ts
```

The Automation section reads actual jobs from the authenticated `GET /api/ops/outreach/jobs` endpoint, masks shipment/conversation references, shows safe error summaries and last-attempt times, and refreshes from backend storage. Operators can cancel pending jobs through `POST /api/ops/outreach/jobs/:id/cancel` and retry only retry-exhausted failed jobs through `POST /api/ops/outreach/jobs/:id/retry`; the authenticated backend atomically rejects other transitions. A manual retry reuses the same job and preserves its total attempt count. PostgreSQL persistence, restart durability, competing worker claims, lease recovery, retry/cancel transitions, and reminder suppression have been integration-tested against an isolated PostgreSQL 17 database. Without `DATABASE_URL`, local jobs use in-memory storage and are lost on restart. The worker is currently simulator-only and disabled by default; external messaging remains unconfigured.

## Local demo and reset

The simulator now defaults to `fixtures/demo-ndr-events.jsonl`, which contains one fictional shipment and no customer contact details. The official pilot files are used only by the offline evaluation and are not the runtime demo fixture. To run locally, copy `.env.example` to `.env`, leave `DATABASE_URL` blank for ephemeral storage, and run these commands in separate terminals:

```powershell
npm ci
# Terminal 1
npm run dev:api
# Terminal 2
npm run dev:web
```

Open the Vite URL printed by the frontend process. The demo shipment is `DEMO-AWB-001`. Restart the API to reset in-memory demo state; if you configure PostgreSQL, state is persistent and this restart is not a reset. Do not expose development mode publicly: it has no operator authentication unless `OPS_API_TOKEN` is configured and it permits simulator operations only against the selected local fixture.

## Build, start, deployment, and smoke test

Node.js 24 and npm are used by CI. From the repository root:

```powershell
npm ci
npm test
npm run typecheck
npm run build
npm run eval
npm run smoke
```

`npm start` starts the compiled backend; the frontend is a separate static site in `packages/frontend/dist`. Set `VITE_API_BASE_URL` at build time to the public backend URL when hosting the frontend separately. Configure `CORS_ALLOWED_ORIGINS` on the backend as a comma-separated list of exact frontend origins (scheme and host, no paths); same-origin reverse-proxy hosting does not require CORS. Configure `DATABASE_URL`, a random `OPS_API_TOKEN` of at least 32 characters, and `OPS_OPERATOR_ID` in the backend's secret environment. Never put operator or TMS credentials in Vite variables or frontend assets. `.env` files are ignored by Git.

Production startup requires PostgreSQL and operator credentials, rejects simulator mode, and defaults TMS mode to `unconfigured`. Evaluator conversation creation returns an explicit 503 until read-only real mode is explicitly configured with server credentials; do not switch production to the simulator to bypass this. There is no Docker requirement or provider-specific deployment artifact. Deploy the backend as a Node.js service and `packages/frontend/dist` to static hosting, with TLS termination and the appropriate CORS allowlist.

The backend runs transactional, idempotent PostgreSQL bootstrap SQL at startup; it does not yet use versioned migrations. The integration suite has been run against an isolated PostgreSQL 17.2 cluster on loopback and covers schema re-bootstrap, application-state restart durability, concurrent claims and leases, retries, cancellation, reminder suppression, transaction rollback, and fail-closed startup. It does not verify PostgreSQL 18, production-scale load, or a hosted deployment.

### PostgreSQL integration tests (Windows)

Use a fresh, isolated PostgreSQL test database only. Never point `POSTGRES_TEST_DATABASE_URL` at a production or shared database. The test command accepts only loopback URLs for the exact database name `dellivery_ndr_test`, refuses to run when its application tables contain records, and cleans its synthetic rows after a run. It does not create, drop, or overwrite databases.

To create a private PostgreSQL 17 cluster when PostgreSQL 17 is installed in the default location (choose an unused local port; `55439` is the port used in this project verification):

```powershell
$pgBin = "C:\Program Files\PostgreSQL\17\bin"
$pgRoot = Join-Path $env:LOCALAPPDATA "Dellivery-NDR-Rescue\pg-test"
if (Test-Path $pgRoot) { throw "Refusing to overwrite an existing cluster directory" }
New-Item -ItemType Directory -Path $pgRoot | Out-Null
$data = Join-Path $pgRoot "data"
& "$pgBin\initdb.exe" -D $data -U postgres --auth-local=trust --auth-host=trust --no-instructions
if ($LASTEXITCODE -ne 0) { throw "initdb failed" }
& "$pgBin\pg_ctl.exe" -D $data -l (Join-Path $pgRoot "postgres.log") -o "-h 127.0.0.1 -p 55439" -w start
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL failed to start" }
& "$pgBin\createdb.exe" -h 127.0.0.1 -p 55439 -U postgres dellivery_ndr_test
if ($LASTEXITCODE -ne 0) { throw "Test database creation failed" }
$env:POSTGRES_TEST_DATABASE_URL = "postgres://postgres@127.0.0.1:55439/dellivery_ndr_test"
npm run test:postgres
Remove-Item Env:POSTGRES_TEST_DATABASE_URL
```

For cleanup, stop only this standalone cluster and remove only the exact `$pgRoot` directory created above; do not stop the installed PostgreSQL Windows services:

```powershell
& "$pgBin\pg_ctl.exe" -D $data -m fast -w stop
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL did not stop; refusing to remove its data directory" }
if (Test-Path $pgRoot) { Remove-Item -LiteralPath $pgRoot -Recurse }
```

On another local PostgreSQL installation, create an empty dedicated database named `dellivery_ndr_test` through the approved local administrative process, set `POSTGRES_TEST_DATABASE_URL` to its loopback URL, and run `npm run test:postgres`. Test credentials belong only in the local process environment, not source control. The `DATABASE_URL` used by the application is separate and is not changed by this test command.

`npm run smoke` uses the synthetic fixture and in-memory storage; it checks health, readiness, built frontend availability, evaluator create/message routes, operator-auth enforcement, and one simulator recovery flow. It is not a PostgreSQL or live TMS test.

| Variable | Purpose |
|---|---|
| `NODE_ENV`, `PORT` | Runtime environment and backend listen port. |
| `DATABASE_URL` | PostgreSQL connection; required in production, blank selects ephemeral memory storage locally. |
| `POSTGRES_TEST_DATABASE_URL` | Loopback-only connection for the dedicated `dellivery_ndr_test` database; used only by `npm run test:postgres`. |
| `OPS_API_TOKEN`, `OPS_OPERATOR_ID` | Required in production; shared operator bearer credential and server-assigned operator identity. |
| `CORS_ALLOWED_ORIGINS` | Optional comma-separated exact browser origins for a separately hosted frontend. |
| `TMS_MODE` | `simulator` (local development), `real` (read-only sandbox integration), or `unconfigured` (production default). |
| `TMS_BASE_URL`, `TMS_API_KEY` | Required only for `TMS_MODE=real`; use the official HTTPS origin and raw key, configured server-side only. |
| `SIMULATOR_FIXTURE_PATH` | Optional path relative to the workspace root; default is the safe synthetic fixture. |
| `OUTREACH_WORKER_ENABLED` and `OUTREACH_*` | Opt-in simulator-only worker and polling/retry settings; disabled by default. |
| `VITE_API_BASE_URL` | Frontend build-time backend URL; blank uses same-origin API paths. |
| `VITE_DEV_API_URL` | Local Vite proxy target, default `http://127.0.0.1:3000`. |

GitHub Actions runs dependency installation, unit tests, PostgreSQL integration tests against a temporary PostgreSQL 17 service, typecheck, build, offline evaluation, and smoke checks without production credentials. No lint script is configured. The real adapter's authenticated live read has not been tested by this application; TMS writes, real outbound messaging, an external identity provider, and an external deployment have not been verified or configured.

## Read-only operations dashboard

In real mode, the operations shipment list and metrics read the open NDR feed through the configured read-only TMS adapter. The dashboard identifies this mode as TMS READ-ONLY. Shipment filters and pagination apply after the feed is collected and deduplicated by AWB, keeping the latest attempt. Conversation and action details come from application storage.

The backend coalesces concurrent feed loads and caches successful results for 15 seconds. A failed or incomplete feed load returns an error and is retried on a later request. Collection is bounded to 1,000 pages and remains subject to the adapter rate limit. Large feeds may take time to load. Real mode does not enable outreach or TMS writes. Live connectivity requires verification with an authorized deployment.

## 20-minute competition walkthrough

1. Minutes 0-3: Start the backend and frontend using the local demo instructions above. Explain the NDR desk workflow.
2. Minutes 3-6: Open Shipments, filter by reason and status, and inspect a shipment timeline.
3. Minutes 6-10: Start a rescue conversation. Demonstrate a customer reply and the resulting structured outcome.
4. Minutes 10-13: Take over the conversation, reply as an operator, then demonstrate resume or close.
5. Minutes 13-16: Show brand policies, automation and operational metrics. Explain STOP and the single-reminder limit.
6. Minutes 16-18: Run the offline evaluation and explain the difference between an exact proposal match and a confirmed rescue.
7. Minutes 18-20: Explain real read-only TMS support, simulator execution and the missing official write contracts.

For verification run npm test, npm run typecheck and npm run build. Run npm run test:postgres only with the dedicated isolated test database described above.

## Customer chat demo in real TMS mode

The Customer chat demo uses the synthetic shipment in
`fixtures/demo-ndr-events.jsonl` when the live TMS adapter is active.
Select the listed demo shipment, start the chat, and send a message.
Operator controls in the chat panel support takeover, replies, resume and close.
The demo displays **SIMULATED DEMO — NO LIVE TMS UPDATE**. Its action executor
uses the simulator only. Real shipments remain in the Shipments view.

Conversation history uses the configured repository. Simulator state is local
to the backend process. Real TMS writes and customer message delivery remain
unsupported. The bundled demo fixture currently contains one English shipment.
