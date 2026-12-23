import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import type { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it
} from "vitest";
import {
  defaultBrandConfiguration,
  type Conversation,
  type OutreachJob,
  type ShipmentTimelineEvent
} from "@dellivery/shared";
import { BrandConfigurationService } from "../application/brand-config-service.js";
import { ConversationService } from "../application/conversation-service.js";
import { OutreachWorker } from "../application/outreach-worker.js";
import { UnconfiguredTmsClient } from "../integrations/tms/client.js";
import { PostgresConversationRepository } from "./postgres-repository.js";
import type { EnqueueOutreachJob } from "./repository.js";

const databaseUrl = process.env.POSTGRES_TEST_DATABASE_URL;
const postgresDescribe = describe.skipIf(!databaseUrl);
const repositoryRoot = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const operatorToken = "postgres-integration-test-token-32-characters";
const runId = randomUUID();
const now = "2026-12-22T07:00:00.000Z";
const outstandingChildren: ChildProcess[] = [];
let pool: Pool | undefined;
let repository: PostgresConversationRepository | undefined;

function assertDedicatedLoopbackDatabase(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("POSTGRES_TEST_DATABASE_URL is invalid");
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "::1"].includes(url.hostname) ||
    database !== "dellivery_ndr_test"
  ) {
    throw new Error("PostgreSQL integration tests require the dedicated local test database");
  }
}

function getRepository(): PostgresConversationRepository {
  if (!repository) throw new Error("PostgreSQL test repository is not initialized");
  return repository;
}

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local port assigned");
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  return address.port;
}

function startBackend(port: number, dbUrl: string): ChildProcess {
  const child = spawn(
    process.execPath,
    [resolve(repositoryRoot, "packages/backend/dist/index.js")],
    {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        PORT: String(port),
        DATABASE_URL: dbUrl,
        TMS_MODE: "simulator",
        SIMULATOR_FIXTURE_PATH: "fixtures/demo-ndr-events.jsonl",
        OPS_API_TOKEN: operatorToken,
        OPS_OPERATOR_ID: "postgres-integration-operator",
        OUTREACH_WORKER_ENABLED: "false"
      },
      stdio: "ignore",
      windowsHide: true
    }
  );
  outstandingChildren.push(child);
  return child;
}

async function waitForBackend(child: ChildProcess, port: number): Promise<string> {
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Backend process exited before readiness");
    try {
      const response = await fetch(`${baseUrl}/readyz`, {
        signal: AbortSignal.timeout(1_000)
      });
      if (response.ok && (await response.json()).status === "ready") return baseUrl;
    } catch {
      await delay(100);
    }
  }
  throw new Error("Backend did not become ready against PostgreSQL");
}

async function stopBackend(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  child.kill("SIGTERM");
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, delay(2_000)]);
  }
}

function conversationFixture(
  awb: string,
  state: Conversation["state"] = "active"
): Conversation {
  const createdAt = now;
  return {
    id: randomUUID(),
    awb,
    brand: "PostgreSQL Test Brand",
    customerKey: `synthetic-customer-${randomUUID()}`,
    state,
    language: "en",
    failureReason: "CUSTOMER_NOT_REACHABLE",
    messages: [{
      id: randomUUID(),
      role: "assistant",
      text: "Synthetic test message",
      createdAt
    }],
    reminderCount: 0,
    version: 0,
    createdAt,
    updatedAt: createdAt
  };
}

function timelineEvent(awb: string, type: string): ShipmentTimelineEvent {
  return {
    id: randomUUID(),
    awb,
    type,
    occurredAt: now,
    summary: "Synthetic PostgreSQL integration event"
  };
}

function outreachJob(
  idempotencyKey: string,
  awb: string,
  conversationId?: string,
  type: OutreachJob["type"] = "initial_outreach",
  scheduledAt = "2099-01-01T00:00:00.000Z"
): EnqueueOutreachJob {
  return {
    idempotencyKey,
    type,
    awb,
    ndrEventId: `event-${idempotencyKey}`,
    ...(conversationId ? { conversationId } : {}),
    scheduledAt
  };
}

async function waitUntilQueryActive(admin: Pool, backendPid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await admin.query(
      "SELECT state FROM pg_stat_activity WHERE pid=$1",
      [backendPid]
    );
    if (result.rows[0]?.state === "active") return;
    await delay(20);
  }
  throw new Error("PostgreSQL test query did not start");
}

postgresDescribe("PostgreSQL persistence and recovery integration", () => {
  beforeAll(async () => {
    if (!databaseUrl) throw new Error("POSTGRES_TEST_DATABASE_URL is required");
    assertDedicatedLoopbackDatabase(databaseUrl);
    pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 8,
      connectionTimeoutMillis: 3_000
    });
    repository = new PostgresConversationRepository(pool);
    try {
      await repository.initialize();
      const result = await pool.query(`
        SELECT
          (SELECT count(*) FROM conversations) +
          (SELECT count(*) FROM conversation_messages) +
          (SELECT count(*) FROM customer_opt_outs) +
          (SELECT count(*) FROM action_operations) +
          (SELECT count(*) FROM shipment_timeline_events) +
          (SELECT count(*) FROM human_takeovers) +
          (SELECT count(*) FROM brand_configurations) +
          (SELECT count(*) FROM outreach_jobs) +
          (SELECT count(*) FROM outreach_worker_state) AS records
      `);
      if (Number(result.rows[0]?.records) !== 0) {
        throw new Error("Dedicated PostgreSQL test database must contain no application records");
      }
    } catch (error) {
      await pool.end();
      pool = undefined;
      repository = undefined;
      throw error;
    }
  }, 20_000);

  afterAll(async () => {
    await Promise.all(outstandingChildren.map(stopBackend));
    await pool?.query(`
      TRUNCATE TABLE
        outreach_worker_state,
        outreach_jobs,
        human_takeovers,
        shipment_timeline_events,
        action_operations,
        customer_opt_outs,
        conversation_messages,
        conversations,
        brand_configurations
      CASCADE
    `);
    await pool?.end();
  });

  it("repeats schema bootstrap and creates the required constraints and indexes", async () => {
    const repo = getRepository();
    await repo.initialize();
    const result = await pool?.query(
      "SELECT indexname FROM pg_indexes WHERE schemaname=current_schema()"
    );
    const indexes = new Set(result?.rows.map((row) => String(row.indexname)));
    expect(indexes).toContain("conversations_pkey");
    expect(indexes).toContain("conversation_messages_source_idx");
    expect(indexes).toContain("shipment_timeline_awb_idx");
    expect(indexes).toContain("outreach_jobs_idempotency_key_key");
    expect(indexes).toContain("outreach_jobs_due_idx");
  });

  it("creates one conversation, message set and timeline under concurrent inserts", async () => {
    const repo = getRepository();
    const candidate = conversationFixture(`PGTEST-RACE-${runId}`);
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      repo.create(
        { ...candidate, messages: candidate.messages.map(message => ({ ...message, id: randomUUID() })) },
        [timelineEvent(candidate.awb, "concurrent_create")]
      )
    ));
    expect(results.filter(result => result.created)).toHaveLength(1);
    expect(new Set(results.map(result => result.conversation.id)).size).toBe(1);
    const persisted = await repo.get(candidate.id);
    expect(persisted?.messages).toHaveLength(1);
    for (const result of results) expect(result.conversation.messages).toEqual(persisted?.messages);
    expect(await repo.getTimeline(candidate.awb)).toHaveLength(1);
  });

  it("persists application recovery and policy state across a backend process restart", async () => {
    const repo = getRepository();
    const dbUrl = databaseUrl as string;
    let firstProcess: ChildProcess | undefined;
    let secondProcess: ChildProcess | undefined;
    let savedConversationId = "";
    let savedCustomerKey = "";
    const initialJobKey = `initial:${runId}`;
    const reminderJobKey = `reminder:${runId}`;
    try {
      const firstPort = await findFreePort();
      firstProcess = startBackend(firstPort, dbUrl);
      const firstBaseUrl = await waitForBackend(firstProcess, firstPort);
      const createdResponse = await fetch(`${firstBaseUrl}/api/eval/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          awb: "DEMO-AWB-001",
          tms_api_key: "synthetic-postgres-test-key"
        })
      });
      expect(createdResponse.status).toBe(200);
      const created = await createdResponse.json();
      savedConversationId = created.conversation_id;

      const messageResponse = await fetch(
        `${firstBaseUrl}/api/eval/conversations/${savedConversationId}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Please try again at the next available morning slot" })
        }
      );
      expect(messageResponse.status).toBe(200);
      expect(JSON.stringify(await messageResponse.json()).toLowerCase())
        .toContain("simulator");

      const conversation = await repo.get(savedConversationId);
      expect(conversation).toMatchObject({
        awb: "DEMO-AWB-001",
        state: "resolved",
        outcome: { type: "reattempt_scheduled", confirmed: true }
      });
      if (!conversation) throw new Error("Synthetic conversation was not persisted");
      savedCustomerKey = conversation.customerKey;

      const brand = {
        ...defaultBrandConfiguration("Dellivery Demo"),
        displayName: "Persistent Synthetic Brand"
      };
      await repo.saveBrandConfiguration(brand);
      await repo.recordOptOut(savedCustomerKey, savedConversationId, now);
      await repo.appendTimelineEvent(
        timelineEvent(conversation.awb, "postgres_restart_checkpoint")
      );
      const initialJob = await repo.enqueueOutreachJob(
        outreachJob(initialJobKey, conversation.awb, savedConversationId),
        now
      );
      const reminderJob = await repo.enqueueOutreachJob(
        outreachJob(
          reminderJobKey,
          conversation.awb,
          savedConversationId,
          "reminder"
        ),
        now
      );
      await repo.setOutreachFeedCursor(`cursor-${runId}`, now);

      const duplicateJob = await repo.enqueueOutreachJob(
        outreachJob(initialJobKey, "SHOULD-NOT-REPLACE-ORIGINAL"),
        now
      );
      expect(duplicateJob.id).toBe(initialJob.id);
      expect(duplicateJob.awb).toBe(conversation.awb);
      expect(reminderJob.type).toBe("reminder");

      await pool?.end();
      pool = undefined;
      repository = undefined;
      await stopBackend(firstProcess);
      firstProcess = undefined;

      const secondPort = await findFreePort();
      secondProcess = startBackend(secondPort, dbUrl);
      const secondBaseUrl = await waitForBackend(secondProcess, secondPort);
      const unauthenticated = await fetch(`${secondBaseUrl}/api/ops/brands`);
      expect(unauthenticated.status).toBe(401);

      const headers = { Authorization: `Bearer ${operatorToken}` };
      const brandsResponse = await fetch(`${secondBaseUrl}/api/ops/brands`, { headers });
      const brands = await brandsResponse.json();
      expect(brands.configurations).toContainEqual(
        expect.objectContaining({ brand: "Dellivery Demo", displayName: "Persistent Synthetic Brand" })
      );
      const jobsResponse = await fetch(`${secondBaseUrl}/api/ops/outreach/jobs`, { headers });
      const jobs = await jobsResponse.json();
      expect(jobs.jobs.map((job: OutreachJob) => job.idempotencyKey))
        .toEqual(expect.arrayContaining([initialJobKey, reminderJobKey]));
      const conversationsResponse = await fetch(
        `${secondBaseUrl}/api/ops/conversations`,
        { headers }
      );
      const conversations = await conversationsResponse.json();
      expect(conversations.conversations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: savedConversationId, state: "resolved" })
        ])
      );
      const repeatedCreate = await fetch(
        `${secondBaseUrl}/api/eval/conversations`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            awb: "DEMO-AWB-001",
            tms_api_key: "synthetic-postgres-test-key"
          })
        }
      );
      expect((await repeatedCreate.json()).messages).toEqual([]);

      pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
      repository = new PostgresConversationRepository(pool);
      const restored = await repository.get(savedConversationId);
      expect(restored?.messages.length).toBeGreaterThanOrEqual(3);
      expect(restored?.outcome).toMatchObject({
        type: "reattempt_scheduled",
        confirmed: true
      });
      expect(await repository.isOptedOut(savedCustomerKey)).toBe(true);
      expect(await repository.getBrandConfiguration("dellivery demo"))
        .toMatchObject({ displayName: "Persistent Synthetic Brand" });
      expect((await repository.listOutreachJobs()).map((job) => job.idempotencyKey))
        .toEqual(expect.arrayContaining([initialJobKey, reminderJobKey]));
      expect(await repository.getOutreachFeedCursor()).toBe(`cursor-${runId}`);
      expect((await repository.getTimeline("DEMO-AWB-001")).map((event) => event.type))
        .toContain("postgres_restart_checkpoint");
      expect((await repository.listOperations()).some(
        (operation) =>
          operation.awb === "DEMO-AWB-001" &&
          operation.status === "succeeded" &&
          operation.mode === "simulator"
      )).toBe(true);
    } finally {
      await stopBackend(secondProcess);
      await stopBackend(firstProcess);
    }
  }, 45_000);

  it("claims jobs once across two workers and reclaims an expired processing lease", async () => {
    const repo = getRepository();
    const secondRepo = new PostgresConversationRepository(pool as Pool);
    const dueAt = new Date(Date.parse(now) - 60_000).toISOString();
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        repo.enqueueOutreachJob(
          outreachJob(`concurrent:${runId}:${index}`, `PGTEST-${index}`, undefined, "initial_outreach", dueAt),
          now
        )
      )
    );
    const [claimedA, claimedB] = await Promise.all([
      repo.claimDueOutreachJobs(now, 5_000, 4),
      secondRepo.claimDueOutreachJobs(now, 5_000, 4)
    ]);
    const claimed = [...claimedA, ...claimedB];
    expect(claimed).toHaveLength(8);
    expect(new Set(claimed.map((job) => job.id)).size).toBe(8);
    expect(claimed.every((job) => job.attemptCount === 1)).toBe(true);

    for (const job of claimed) {
      await repo.updateOutreachJob(job.id, { status: "sent", at: now, sentAt: now });
    }

    const leaseJob = await repo.enqueueOutreachJob(
      outreachJob(`lease:${runId}`, "PGTEST-LEASE", undefined, "initial_outreach", dueAt),
      now
    );
    const firstClaim = await repo.claimDueOutreachJobs(now, 1_000, 1);
    expect(firstClaim.map((job) => job.id)).toContain(leaseJob.id);
    expect(await repo.claimDueOutreachJobs(
      new Date(Date.parse(now) + 500).toISOString(),
      1_000,
      1
    )).toEqual([]);
    const recovered = await repo.claimDueOutreachJobs(
      new Date(Date.parse(now) + 1_001).toISOString(),
      1_000,
      1
    );
    expect(recovered[0]).toMatchObject({
      id: leaseJob.id,
      status: "processing",
      attemptCount: 2
    });
    await repo.updateOutreachJob(leaseJob.id, {
      status: "sent",
      at: new Date(Date.parse(now) + 1_001).toISOString(),
      sentAt: new Date(Date.parse(now) + 1_001).toISOString()
    });
  });

  it("persists retry counts and prevents cancelled or duplicate jobs from being sent", async () => {
    const repo = getRepository();
    const dueAt = new Date(Date.parse(now) - 1_000).toISOString();
    const job = await repo.enqueueOutreachJob(
      outreachJob(`retry:${runId}`, "PGTEST-RETRY", undefined, "initial_outreach", dueAt),
      now
    );
    const firstClaim = (await repo.claimDueOutreachJobs(now, 1_000, 1))[0];
    expect(firstClaim?.id).toBe(job.id);
    await repo.updateOutreachJob(job.id, {
      status: "failed",
      at: now,
      lastError: "retry_exhausted"
    });
    expect(await repo.retryExhaustedOutreachJob(job.id, now)).toBe(true);
    expect(await repo.retryExhaustedOutreachJob(job.id, now)).toBe(false);
    const secondClaim = (await repo.claimDueOutreachJobs(now, 1_000, 1))[0];
    expect(secondClaim).toMatchObject({ id: job.id, attemptCount: 2 });
    await repo.updateOutreachJob(job.id, { status: "sent", at: now, sentAt: now });

    const cancelled = await repo.enqueueOutreachJob(
      outreachJob(`cancel:${runId}`, "PGTEST-CANCEL", undefined, "initial_outreach", dueAt),
      now
    );
    expect(await repo.cancelPendingOutreachJob(cancelled.id, now)).toBe(true);
    expect(await repo.cancelPendingOutreachJob(cancelled.id, now)).toBe(false);
    expect(await repo.claimDueOutreachJobs(now, 1_000, 10))
      .not.toContainEqual(expect.objectContaining({ id: cancelled.id }));
    const duplicate = await repo.enqueueOutreachJob(
      outreachJob(`retry:${runId}`, "PGTEST-REPLACEMENT"),
      now
    );
    expect(duplicate.id).toBe(job.id);
    expect(duplicate.awb).toBe("PGTEST-RETRY");
  });

  it("suppresses PostgreSQL-backed reminders after STOP, takeover, closure, or resolution", async () => {
    const repo = getRepository();
    const brandConfigurations = new BrandConfigurationService(repo);
    await brandConfigurations.save(defaultBrandConfiguration("PostgreSQL Test Brand"));
    const scenarios: Array<{
      name: string;
      state: Conversation["state"];
      optedOut: boolean;
    }> = [
      { name: "stop", state: "active", optedOut: true },
      { name: "takeover", state: "human_takeover", optedOut: false },
      { name: "closed", state: "closed", optedOut: false },
      { name: "resolved", state: "resolved", optedOut: false }
    ];
    const dueAt = new Date(Date.parse(now) - 1_000).toISOString();
    const jobs = [];
    const conversations = [];
    for (const scenario of scenarios) {
      const conversation = conversationFixture(
        `PGTEST-${scenario.name}-${runId.slice(0, 8)}`,
        scenario.state
      );
      await repo.create(conversation);
      if (scenario.optedOut) {
        await repo.recordOptOut(conversation.customerKey, conversation.id, now);
      }
      const job = await repo.enqueueOutreachJob(
        outreachJob(
          `suppression:${runId}:${scenario.name}`,
          conversation.awb,
          conversation.id,
          "reminder",
          dueAt
        ),
        now
      );
      jobs.push(job);
      conversations.push(conversation);
    }

    const service = new ConversationService(
      repo,
      new UnconfiguredTmsClient(),
      () => new Date(now),
      { brandConfigurations }
    );
    const worker = new OutreachWorker(
      repo,
      { listNdrEvents: async () => ({ items: [] }) },
      service,
      brandConfigurations,
      { now: () => new Date(now), batchSize: 10 }
    );
    const result = await worker.runOnce();
    expect(result.cancelled).toBe(4);
    for (const [index, job] of jobs.entries()) {
      expect((await repo.getOutreachJob(job.id))?.status).toBe("cancelled");
      expect((await repo.get(conversations[index]?.id ?? ""))?.messages).toHaveLength(1);
    }
  });

  it("rolls back partial conversation and takeover writes on constraint or transaction errors", async () => {
    const repo = getRepository();
    const invalidConversation = conversationFixture(`PGTEST-ROLLBACK-${runId}`);
    await expect(
      repo.create(invalidConversation, [{
        ...timelineEvent(invalidConversation.awb, "invalid-time"),
        occurredAt: "not-a-timestamp"
      }])
    ).rejects.toBeDefined();
    expect(await repo.get(invalidConversation.id)).toBeUndefined();

    const conversation = conversationFixture(`PGTEST-TAKEOVER-${runId}`);
    await repo.create(conversation);
    const takeoverConversation = {
      ...conversation,
      state: "human_takeover" as const,
      ownerOperatorId: "synthetic-operator",
      updatedAt: now
    };
    await expect(
      repo.takeOver(
        takeoverConversation,
        {
          conversationId: conversation.id,
          operatorId: "synthetic-operator",
          takenAt: now,
          active: true
        },
        0,
        [{
          ...timelineEvent(conversation.awb, "invalid-takeover-time"),
          occurredAt: "not-a-timestamp"
        }]
      )
    ).rejects.toBeDefined();
    expect(await repo.get(conversation.id)).toMatchObject({
      state: "active",
      version: 0
    });
    expect(await repo.getTakeover(conversation.id)).toBeUndefined();

    await expect(
      repo.recordOptOut("synthetic-orphan-customer", randomUUID(), now)
    ).rejects.toMatchObject({ code: "23503" });
    expect(await repo.isOptedOut("synthetic-orphan-customer")).toBe(false);
  });

  it("rolls back a transaction when PostgreSQL terminates its connection", async () => {
    const admin = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    const victim = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const client = await victim.connect();
    const stateKey = `interrupted:${runId}`;
    let clientReleased = false;
    try {
      await client.query("BEGIN");
      const backendPid = Number((await client.query("SELECT pg_backend_pid()")).rows[0]?.pg_backend_pid);
      await client.query(
        `INSERT INTO outreach_worker_state (state_key, state_value, updated_at)
         VALUES ($1, 'uncommitted', $2)`,
        [stateKey, now]
      );
      const pendingQuery = client.query("SELECT pg_sleep(30)");
      await waitUntilQueryActive(admin, backendPid);
      const terminated = await admin.query(
        "SELECT pg_terminate_backend($1) AS terminated",
        [backendPid]
      );
      expect(terminated.rows[0]?.terminated).toBe(true);
      await expect(pendingQuery).rejects.toBeDefined();
      client.release(true);
      clientReleased = true;
      const persisted = await admin.query(
        "SELECT 1 FROM outreach_worker_state WHERE state_key=$1",
        [stateKey]
      );
      expect(persisted.rowCount).toBe(0);
    } finally {
      if (!clientReleased) client.release(true);
      await Promise.all([victim.end(), admin.end()]);
    }
  }, 15_000);

  it("fails application startup instead of falling back when PostgreSQL is unavailable", async () => {
    const closedPort = await findFreePort();
    const invalidUrl = new URL(databaseUrl as string);
    invalidUrl.port = String(closedPort);
    const child = spawn(
      process.execPath,
      [resolve(repositoryRoot, "packages/backend/dist/index.js")],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(await findFreePort()),
          DATABASE_URL: invalidUrl.toString(),
          TMS_MODE: "unconfigured",
          OPS_API_TOKEN: operatorToken,
          OPS_OPERATOR_ID: "postgres-integration-operator"
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      }
    );
    outstandingChildren.push(child);
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      const timeout = setTimeout(() => reject(new Error("Unavailable database startup did not exit")), 10_000);
      child.once("exit", (code) => {
        clearTimeout(timeout);
        resolveExit(code);
      });
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    expect(exitCode).not.toBe(0);
    expect(output).toContain("Backend startup failed");
    expect(output).not.toContain(operatorToken);
    expect(output).not.toContain(databaseUrl);
  }, 15_000);

  it("fails operations after the repository pool is closed rather than masking the outage", async () => {
    const closedPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    await closedPool.end();
    const closedRepository = new PostgresConversationRepository(closedPool);
    await expect(closedRepository.list()).rejects.toThrow();
  });
});
