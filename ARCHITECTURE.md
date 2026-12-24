# Architecture

## Runtime shape

The project is a TypeScript modular monolith: a Fastify backend, React operations UI, shared domain/contracts package, and PostgreSQL repository. It runs on Node.js without Docker. Application routes and services depend on TMS/repository interfaces rather than the concrete simulator or HTTP client.

## TMS modes

- **`simulator`** uses the local synthetic fixture and retains simulator reads, writes, validation, opt-out behavior, and test controls.
- **`real`** selects `DelliveryReadClient` for authenticated NDR reads only. It is explicitly configured with server-side `TMS_BASE_URL` and `TMS_API_KEY`. The base URL is restricted to `https://d2fx6o52qv8n2b.cloudfront.net`.
- **`unconfigured`** fails closed when evaluator shipment lookup is requested. Production defaults to this mode; it never silently chooses the simulator.

The evaluator's `tms_api_key` must match the configured key. The server compares keys without timing-sensitive string equality, sends only the configured key upstream, returns a generic rejection on mismatch, and scopes conversation IDs to a one-way hash of that credential. Keys are not logged, returned, or persisted.

## Read adapter

The adapter issues `GET /v1/ndr?status=open&page=N&per_page=50`, with an optional AWB filter for lookup. Authentication uses `Authorization: Bearer <key>`. It validates the user-reported response schema, follows numeric `next_page` values sequentially, limits pagination, rejects malformed or conflicting duplicate records, and deduplicates stable `ndr_id` values. It maps only verified fields into existing domain types and hashes normalized phone digits for customer identity.

Requests are limited to at most 30 per minute per adapter instance, time out after 10 seconds by default, and use bounded retries for retryable failures. `Retry-After` is respected; an interval beyond the configured retry bound is surfaced instead of shortened. Errors exposed to callers contain no credential or customer payload.

The existing outreach worker consumes feed pages and persists a cursor only after the page succeeds. A failure is surfaced, not converted into an empty feed; the next poll resumes from the last successful cursor. Stable job idempotency protects repeated event delivery.

## Explicitly unsupported in real mode

The real adapter does not implement shipment mutations, real STOP/opt-out requests, pincode/serviceability validation, or write reconciliation. Its action executor remains unconfigured, so no successful write is claimed. The simulator retains those behaviors for local development and regression testing. Do not enable real outbound outreach until a supported customer channel and its consent/safety workflow are implemented.

No external LLM provider is connected; customer messages and PII are not sent to one. The exact evaluator endpoints remain `POST /api/eval/conversations` and `POST /api/eval/conversations/:id/messages`.

## Configuration and validation

Set `TMS_MODE=real`, `TMS_BASE_URL=https://d2fx6o52qv8n2b.cloudfront.net`, and raw `TMS_API_KEY` in the backend process environment. Never place the key in frontend variables, source files, fixtures, logs, or documentation. The adapter's HTTP behavior is covered by local mocked-response tests; no live request through this implementation has been verified.

## Submission scope

The operations console uses the backend for shipment, conversation and brand data. Conversation state and action records can be persisted in PostgreSQL. The real TMS adapter reads NDR data. Simulator actions exercise the recovery workflow locally.

Real TMS write operations require official endpoint, payload, response and idempotency specifications. No real write success or customer contact is implied by a simulator result. Offline evaluation uses an unconfigured action executor and reports confirmed rescues separately from matching proposals.

The local walkthrough and verification commands are in README.md.

## Customer demo isolation

In real TMS mode, the backend loads a separate simulator from the bundled
synthetic fixture. A separate conversation service uses that simulator for
lookups, validation and actions. Demo conversation IDs use their own scope and
history is stored in the configured conversation repository. The live read
adapter and its action executor remain separate. Simulator state is held in
process memory, and no external customer messages are sent.
