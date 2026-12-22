import { describe, expect, it } from "vitest";
import type { NdrEvent } from "@dellivery/shared";
import { defaultBrandConfiguration } from "@dellivery/shared";
import { BrandConfigurationService } from "./brand-config-service.js";
import { ConversationService } from "./conversation-service.js";
import { OutreachWorker, computeOutreachSchedule } from "./outreach-worker.js";
import { NdrTmsSimulator } from "../integrations/tms/simulator.js";
import type { SimulatorFixtureRow } from "../integrations/tms/simulator.js";
import type { NdrFeedClient, TmsClient } from "../integrations/tms/client.js";
import { TmsRequestError } from "../integrations/tms/request-policy.js";
import { MemoryConversationRepository } from "../persistence/memory-repository.js";
import type { OutreachJobUpdate } from "../persistence/repository.js";

const startTime = Date.parse("2026-12-22T06:00:00.000Z");
const awb = "SIM-OUTREACH-001";

function fixture(attemptedAt = new Date(startTime - 30_000).toISOString()): SimulatorFixtureRow {
  return {
    ndr_id: "ndr-outreach-001",
    awb,
    brand: "Schedule Test",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    attempt_no: 1,
    attempted_at: attemptedAt,
    payment_mode: "COD",
    cod_amount: 850,
    customer: { preferred_language: "en" },
    address: { line1: "Synthetic fixture address", city: "Bengaluru", pincode: "560001" },
    items: []
  };
}

async function createHarness(options: {
  attemptedAt?: string;
  supportedLanguages?: ("en" | "hi" | "hinglish" | "ta")[];
  reminderDelayMinutes?: number;
  remindersEnabled?: boolean;
  client?: TmsClient;
  feed?: NdrFeedClient;
  repository?: MemoryConversationRepository;
  batchSize?: number;
  maxFeedPagesPerPoll?: number;
  maxAttempts?: number;
  retryBaseMilliseconds?: number;
  leaseMilliseconds?: number;
} = {}) {
  let clock = startTime;
  const now = () => new Date(clock);
  const repository = options.repository ?? new MemoryConversationRepository();
  const simulator = new NdrTmsSimulator([fixture(options.attemptedAt)], {
    now: () => clock
  });
  const brandConfigurations = new BrandConfigurationService(repository);
  const config = defaultBrandConfiguration("Schedule Test");
  await brandConfigurations.save({
    ...config,
    ...(options.supportedLanguages
      ? { supportedLanguages: options.supportedLanguages }
      : {}),
    reminderPolicy: {
      ...config.reminderPolicy,
      enabled: options.remindersEnabled ?? true,
      delayMinutes: options.reminderDelayMinutes ?? 1
    }
  });
  const conversations = new ConversationService(
    repository,
    options.client ?? simulator,
    now,
    { brandConfigurations }
  );
  const worker = new OutreachWorker(
    repository,
    options.feed ?? simulator,
    conversations,
    brandConfigurations,
    {
      now,
      batchSize: options.batchSize ?? 10,
      maxAttempts: options.maxAttempts ?? 3,
      retryBaseMilliseconds: options.retryBaseMilliseconds ?? 1_000,
      leaseMilliseconds: options.leaseMilliseconds ?? 2_000,
      maxFeedPagesPerPoll: options.maxFeedPagesPerPoll ?? 10
    }
  );
  return {
    repository,
    simulator,
    brandConfigurations,
    conversations,
    worker,
    now,
    advance: (milliseconds: number) => {
      clock += milliseconds;
    }
  };
}

describe("outreach scheduling", () => {
  it("calculates a 30-minute target from the event timestamp and schedules immediately when overdue", () => {
    const now = new Date(startTime);
    expect(computeOutreachSchedule(
      new Date(startTime - 30_000).toISOString(),
      now
    )).toEqual({
      valid: true,
      scheduledAt: now.toISOString(),
      targetBy: new Date(startTime + 29.5 * 60_000).toISOString()
    });
    expect(computeOutreachSchedule(
      new Date(startTime + 60_000).toISOString(),
      now
    )).toMatchObject({
      valid: true,
      scheduledAt: new Date(startTime + 60_000).toISOString()
    });
  });

  it.each([undefined, "not-a-timestamp", "2026-12-22T06:00:00"])(
    "records missing or invalid event timestamps without inventing a target (%s)",
    async (attemptedAt) => {
      const harness = await createHarness({
        feed: {
          listNdrEvents: async () => ({
            items: [{
              id: "bad-time-event",
              awb,
              reason: "CUSTOMER_NOT_REACHABLE",
              attemptNumber: 1,
              ...(attemptedAt === undefined ? {} : { attemptedAt })
            } as NdrEvent]
          })
        }
      });
      await harness.worker.runOnce();
      const [job] = await harness.repository.listOutreachJobs();
      expect(job).toMatchObject({
        status: "failed",
        lastError: "invalid_event_timestamp",
        attemptCount: 0
      });
      expect(job?.targetBy).toBeUndefined();
      expect((await harness.repository.list()).length).toBe(0);
    }
  );
});

describe("outreach worker", () => {
  it("persists feed pagination across polls and resumes at newly appended events", async () => {
    const events: NdrEvent[] = [1, 2, 3].map((number) => ({
      id: `ndr-pagination-${number}`,
      awb,
      reason: "CUSTOMER_NOT_REACHABLE",
      attemptNumber: 1,
      attemptedAt: new Date(startTime - 30_000).toISOString()
    }));
    const requestedCursors: (string | undefined)[] = [];
    const harness = await createHarness({
      batchSize: 0,
      maxFeedPagesPerPoll: 1,
      feed: {
        listNdrEvents: async (cursor) => {
          requestedCursors.push(cursor);
          const offset = Number(cursor ?? 0);
          const items = events.slice(offset, offset + 1);
          const nextOffset = offset + items.length;
          return {
            items,
            ...(nextOffset < events.length ? { nextCursor: String(nextOffset) } : {})
          };
        }
      }
    });

    await harness.worker.runOnce();
    expect(await harness.repository.getOutreachFeedCursor()).toBe("1");
    await harness.worker.runOnce();
    expect(await harness.repository.getOutreachFeedCursor()).toBe("2");
    await harness.worker.runOnce();
    expect(await harness.repository.getOutreachFeedCursor()).toBe("2");
    events.push({
      id: "ndr-pagination-4",
      awb,
      reason: "CUSTOMER_NOT_REACHABLE",
      attemptNumber: 1,
      attemptedAt: new Date(startTime - 30_000).toISOString()
    });
    await harness.worker.runOnce();
    await harness.worker.runOnce();

    expect((await harness.repository.listOutreachJobs()).map((job) => job.ndrEventId).sort())
      .toEqual([
        "ndr-pagination-1",
        "ndr-pagination-2",
        "ndr-pagination-3",
        "ndr-pagination-4"
      ]);
    expect(requestedCursors).toEqual([undefined, "1", "2", "2", "3"]);
  });

  it("deduplicates repeated event IDs across pages", async () => {
    const firstEvent: NdrEvent = {
      id: "ndr-duplicate",
      awb: "SYNTH-DUPLICATE-AWB",
      reason: "CUSTOMER_NOT_REACHABLE",
      attemptNumber: 1,
      attemptedAt: new Date(startTime - 30_000).toISOString()
    };
    const secondEvent: NdrEvent = {
      ...firstEvent,
      id: "ndr-unique"
    };
    const harness = await createHarness({
      batchSize: 0,
      maxFeedPagesPerPoll: 3,
      feed: {
        listNdrEvents: async (cursor) =>
          cursor === undefined
            ? { items: [firstEvent, firstEvent], nextCursor: "2" }
            : { items: [firstEvent, secondEvent] }
      }
    });

    const result = await harness.worker.runOnce();

    expect(result.eventsScanned).toBe(2);
    expect((await harness.repository.listOutreachJobs()).map((job) => job.ndrEventId).sort())
      .toEqual(["ndr-duplicate", "ndr-unique"]);
  });

  it("does not advance past a failed page or treat a partial feed as empty", async () => {
    let failPageTwo = true;
    const firstEvent: NdrEvent = {
      id: "ndr-before-failure",
      awb: "SYNTH-PARTIAL-AWB-1",
      reason: "CUSTOMER_NOT_REACHABLE",
      attemptNumber: 1,
      attemptedAt: new Date(startTime - 30_000).toISOString()
    };
    const secondEvent: NdrEvent = {
      ...firstEvent,
      id: "ndr-after-failure",
      awb: "SYNTH-PARTIAL-AWB-2"
    };
    const harness = await createHarness({
      batchSize: 0,
      feed: {
        listNdrEvents: async (cursor) => {
          if (cursor === undefined) return { items: [firstEvent], nextCursor: "2" };
          if (failPageTwo) throw new Error("synthetic feed page failure");
          return { items: [secondEvent] };
        }
      }
    });

    await expect(harness.worker.runOnce()).rejects.toThrow("synthetic feed page failure");
    expect(await harness.repository.getOutreachFeedCursor()).toBe("2");
    expect((await harness.repository.listOutreachJobs()).map((job) => job.ndrEventId))
      .toEqual(["ndr-before-failure"]);

    failPageTwo = false;
    const recovered = await harness.worker.runOnce();
    expect(recovered.eventsScanned).toBe(1);
    expect((await harness.repository.listOutreachJobs()).map((job) => job.ndrEventId).sort())
      .toEqual(["ndr-after-failure", "ndr-before-failure"]);
  });

  it("schedules and sends one simulator-only initial message with an observable target", async () => {
    const harness = await createHarness();
    const result = await harness.worker.runOnce();
    const jobs = await harness.repository.listOutreachJobs();
    const initial = jobs.find((job) => job.type === "initial_outreach");
    const reminder = jobs.find((job) => job.type === "reminder");
    const conversations = await harness.repository.list();

    expect(result).toMatchObject({
      eventsScanned: 1,
      jobsClaimed: 1,
      sent: 1,
      failed: 0
    });
    expect(initial).toMatchObject({
      status: "sent",
      awb,
      ndrEventId: "ndr-outreach-001",
      targetBy: new Date(startTime + 29.5 * 60_000).toISOString()
    });
    expect(initial?.sentAt).toBe(harness.now().toISOString());
    expect(reminder).toMatchObject({
      type: "reminder",
      status: "pending",
      conversationId: initial?.conversationId
    });
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(1);
    expect(harness.simulator.writesApplied).toBe(0);
  });

  it("reuses the same event job and conversation instead of duplicating an outreach message", async () => {
    const harness = await createHarness();
    await harness.worker.runOnce();
    await harness.worker.runOnce();

    const jobs = await harness.repository.listOutreachJobs();
    const conversations = await harness.repository.list();
    expect(jobs.filter((job) => job.type === "initial_outreach")).toHaveLength(1);
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(1);
  });

  it("recovers an abandoned processing job after its lease expires", async () => {
    const harness = await createHarness({ batchSize: 0, leaseMilliseconds: 1_000 });
    await harness.worker.runOnce();
    const [queued] = await harness.repository.listOutreachJobs();
    const [abandoned] = await harness.repository.claimDueOutreachJobs(
      harness.now().toISOString(),
      1_000,
      1
    );
    expect(abandoned?.status).toBe("processing");

    harness.advance(1_001);
    const restarted = new OutreachWorker(
      harness.repository,
      harness.simulator,
      harness.conversations,
      harness.brandConfigurations,
      { now: harness.now, batchSize: 1, leaseMilliseconds: 1_000 }
    );
    const result = await restarted.runOnce();
    const recovered = await harness.repository.getOutreachJob(queued?.id ?? "");
    const conversations = await harness.repository.list();

    expect(result.sent).toBe(1);
    expect(recovered).toMatchObject({ status: "sent", attemptCount: 2 });
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(1);
  });

  it("does not deliver an initial message after STOP is already persisted", async () => {
    const secondAwb = "SIM-OUTREACH-002";
    const stopSimulator = new NdrTmsSimulator([
      { ...fixture(), awb: secondAwb, ndr_id: "ndr-outreach-002" }
    ], { now: () => startTime });
    const stopRepository = new MemoryConversationRepository();
    const stopBrandConfigurations = new BrandConfigurationService(stopRepository);
    await stopBrandConfigurations.save(defaultBrandConfiguration("Schedule Test"));
    const stopConversations = new ConversationService(
      stopRepository,
      stopSimulator,
      () => new Date(startTime),
      { brandConfigurations: stopBrandConfigurations }
    );
    const stopWorker = new OutreachWorker(
      stopRepository,
      stopSimulator,
      stopConversations,
      stopBrandConfigurations,
      { now: () => new Date(startTime) }
    );
    const stopCustomerKey = stopSimulator.getShipment(secondAwb)?.customerKey;
    if (!stopCustomerKey) throw new Error("Synthetic STOP customer key unavailable");
    await stopRepository.recordOptOut(
      stopCustomerKey,
      "synthetic-conversation",
      new Date(startTime).toISOString()
    );
    await stopWorker.runOnce();
    const stopJobs = await stopRepository.listOutreachJobs();
    const stopConversation = (await stopRepository.list())[0];

    expect(stopJobs.find((job) => job.type === "initial_outreach")?.status)
      .toBe("cancelled");
    expect(stopConversation?.state).toBe("opted_out");
    expect(stopConversation?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(0);
  });

  it("suppresses a due reminder after a customer reply or persisted STOP", async () => {
    const replyHarness = await createHarness({ reminderDelayMinutes: 1 });
    await replyHarness.worker.runOnce();
    const conversation = (await replyHarness.repository.list())[0];
    if (!conversation) throw new Error("Synthetic conversation unavailable");
    await replyHarness.conversations.sendMessage(conversation.id, "Thanks", "customer-reply");
    replyHarness.advance(60_000);
    await replyHarness.worker.runOnce();
    expect((await replyHarness.repository.listOutreachJobs())
      .find((job) => job.type === "reminder")?.status).toBe("cancelled");
    expect((await replyHarness.conversations.getConversation(conversation.id))?.reminderCount)
      .toBe(0);

    const stopHarness = await createHarness({ reminderDelayMinutes: 1 });
    await stopHarness.worker.runOnce();
    const stopConversation = (await stopHarness.repository.list())[0];
    const customerKey = stopHarness.simulator.getShipment(awb)?.customerKey;
    if (!stopConversation || !customerKey) throw new Error("Synthetic conversation unavailable");
    await stopHarness.repository.recordOptOut(
      customerKey,
      stopConversation.id,
      stopHarness.now().toISOString()
    );
    stopHarness.advance(60_000);
    await stopHarness.worker.runOnce();
    expect((await stopHarness.repository.listOutreachJobs())
      .find((job) => job.type === "reminder")?.status).toBe("cancelled");

  });

  it("suppresses due reminders after takeover, closure, and resolution", async () => {
    const takeoverHarness = await createHarness({ reminderDelayMinutes: 1 });
    await takeoverHarness.worker.runOnce();
    const takeoverConversation = (await takeoverHarness.repository.list())[0];
    if (!takeoverConversation) throw new Error("Synthetic conversation unavailable");
    await takeoverHarness.conversations.takeOverConversation(
      takeoverConversation.id,
      "operator-test"
    );
    takeoverHarness.advance(60_000);
    await takeoverHarness.worker.runOnce();
    expect((await takeoverHarness.repository.listOutreachJobs())
      .find((job) => job.type === "reminder")?.status).toBe("cancelled");

    const closedHarness = await createHarness({ reminderDelayMinutes: 1 });
    await closedHarness.worker.runOnce();
    const closedConversation = (await closedHarness.repository.list())[0];
    if (!closedConversation) throw new Error("Synthetic conversation unavailable");
    await closedHarness.conversations.takeOverConversation(
      closedConversation.id,
      "operator-test"
    );
    await closedHarness.conversations.closeConversation(
      closedConversation.id,
      "operator-test"
    );
    closedHarness.advance(60_000);
    await closedHarness.worker.runOnce();
    expect((await closedHarness.repository.listOutreachJobs())
      .find((job) => job.type === "reminder")?.status).toBe("cancelled");

    const resolvedHarness = await createHarness({ reminderDelayMinutes: 1 });
    await resolvedHarness.worker.runOnce();
    const unresolved = (await resolvedHarness.repository.list())[0];
    if (!unresolved) throw new Error("Synthetic conversation unavailable");
    await resolvedHarness.repository.save(
      {
        ...unresolved,
        state: "resolved",
        updatedAt: resolvedHarness.now().toISOString()
      },
      unresolved.version
    );
    resolvedHarness.advance(60_000);
    await resolvedHarness.worker.runOnce();
    expect((await resolvedHarness.repository.listOutreachJobs())
      .find((job) => job.type === "reminder")?.status).toBe("cancelled");
  });

  it("enforces the brand reminder delay and sends at most one automatic reminder", async () => {
    const harness = await createHarness({ reminderDelayMinutes: 1 });
    await harness.worker.runOnce();
    let jobs = await harness.repository.listOutreachJobs();
    const reminder = jobs.find((job) => job.type === "reminder");
    expect(reminder?.scheduledAt).toBe(
      new Date(startTime + 60_000).toISOString()
    );
    harness.advance(60_000);
    const first = await harness.worker.runOnce();
    harness.advance(60_000);
    const second = await harness.worker.runOnce();
    jobs = await harness.repository.listOutreachJobs();
    const conversation = (await harness.repository.list())[0];

    expect(first.sent).toBe(1);
    expect(second.jobsClaimed).toBe(0);
    expect(jobs.filter((job) => job.type === "reminder")).toHaveLength(1);
    expect(jobs.find((job) => job.type === "reminder")?.status).toBe("sent");
    expect(conversation?.reminderCount).toBe(1);
    expect(conversation?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(2);
  });

  it("does not send reminders when brand language or reminder policy disallows them", async () => {
    const harness = await createHarness({
      reminderDelayMinutes: 1,
      remindersEnabled: false
    });
    await harness.worker.runOnce();
    expect((await harness.repository.listOutreachJobs())
      .some((job) => job.type === "reminder")).toBe(false);

    const languageHarness = await createHarness({
      supportedLanguages: ["hi"]
    });
    await languageHarness.worker.runOnce();
    const initial = (await languageHarness.repository.listOutreachJobs())
      .find((job) => job.type === "initial_outreach");
    expect(initial?.status).toBe("cancelled");
    expect((await languageHarness.repository.list())[0]?.messages
      .filter((message) => message.role === "assistant")).toHaveLength(0);
  });

  it("retries transient simulator failures with bounded backoff and exhausts attempts", async () => {
    let calls = 0;
    const failingClient: TmsClient = {
      getNdrContext: async () => {
        calls += 1;
        throw new TmsRequestError(500, "synthetic simulator failure");
      }
    };
    const harness = await createHarness({
      client: failingClient,
      maxAttempts: 3,
      retryBaseMilliseconds: 1_000
    });
    const first = await harness.worker.runOnce();
    expect(first.retried).toBe(1);
    let job = (await harness.repository.listOutreachJobs())
      .find((item) => item.type === "initial_outreach");
    expect(job?.status).toBe("pending");
    expect(Date.parse(job?.nextAttemptAt ?? "") - startTime).toBe(1_000);

    harness.advance(1_000);
    await harness.worker.runOnce();
    harness.advance(2_000);
    const last = await harness.worker.runOnce();
    job = (await harness.repository.listOutreachJobs())
      .find((item) => item.type === "initial_outreach");
    expect(last.failed).toBe(1);
    expect(job).toMatchObject({
      status: "failed",
      attemptCount: 3,
      lastError: "retry_exhausted"
    });
    expect(calls).toBe(3);
  });

  it("claims a due job only once across concurrent workers", async () => {
    const harness = await createHarness();
    const secondWorker = new OutreachWorker(
      harness.repository,
      harness.simulator,
      harness.conversations,
      harness.brandConfigurations,
      { now: harness.now, batchSize: 10 }
    );
    const results = await Promise.all([
      harness.worker.runOnce(),
      secondWorker.runOnce()
    ]);
    expect(results.reduce((sum, result) => sum + result.sent, 0)).toBe(1);
    expect((await harness.repository.listOutreachJobs())
      .filter((job) => job.type === "initial_outreach")).toHaveLength(1);
    expect((await harness.repository.list()).flatMap((conversation) =>
      conversation.messages.filter((message) => message.role === "assistant")
    )).toHaveLength(1);
  });

  it("recovers a reminder already saved before worker acknowledgement without duplicating it", async () => {
    class FailFirstReminderAckRepository extends MemoryConversationRepository {
      failNextSentAck = false;

      override async updateOutreachJob(
        id: string,
        update: OutreachJobUpdate
      ) {
        if (this.failNextSentAck && update.status === "sent") {
          this.failNextSentAck = false;
          throw new Error("synthetic acknowledgement failure");
        }
        return super.updateOutreachJob(id, update);
      }
    }
    const repository = new FailFirstReminderAckRepository();
    const harness = await createHarness({
      repository,
      reminderDelayMinutes: 1,
      retryBaseMilliseconds: 1_000
    });
    await harness.worker.runOnce();
    repository.failNextSentAck = true;
    harness.advance(60_000);
    const failedAck = await harness.worker.runOnce();
    expect(failedAck.retried).toBe(1);
    harness.advance(1_000);
    await harness.worker.runOnce();

    const reminder = (await repository.listOutreachJobs())
      .find((job) => job.type === "reminder");
    const conversation = (await repository.list())[0];
    expect(reminder?.status).toBe("sent");
    expect(conversation?.reminderCount).toBe(1);
    expect(conversation?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(2);
  });

  it("does not re-send an initial greeting if the conversation was persisted before job discovery", async () => {
    const harness = await createHarness();
    const manual = await harness.conversations.create(awb, "");
    await harness.worker.runOnce();
    const job = (await harness.repository.listOutreachJobs())
      .find((item) => item.type === "initial_outreach");
    const conversation = await harness.conversations.getConversation(manual.conversation_id);

    expect(job?.status).toBe("sent");
    expect(job?.conversationId).toBe(manual.conversation_id);
    expect(conversation?.messages.filter((message) => message.role === "assistant"))
      .toHaveLength(1);
  });
});
