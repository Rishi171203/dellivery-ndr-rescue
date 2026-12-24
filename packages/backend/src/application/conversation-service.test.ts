import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { defaultBrandConfiguration } from "@dellivery/shared";
import type { NdrContext, TmsClient } from "../integrations/tms/client.js";
import { MemoryConversationRepository } from "../persistence/memory-repository.js";
import {
  ConversationOwnershipConflictError,
  ConversationService
} from "./conversation-service.js";
import {
  NdrTmsSimulator,
  type SimulatorFixtureRow
} from "../integrations/tms/simulator.js";
import { IdempotentActionService } from "./action-service.js";
import { BrandConfigurationService } from "./brand-config-service.js";
import { UnconfiguredTmsActionExecutor } from "../integrations/tms/action-executor.js";
import { nextReattemptDate } from "../domain/validation.js";

const fixturePath = fileURLToPath(
  new URL("../../../../fixtures/test/ndr-events.jsonl", import.meta.url)
);

const context: NdrContext = {
  customerKey: "opaque-hash",
  shipment: {
    awb: "TEST-AWB",
    brand: "Test",
    paymentMode: "COD",
    codAmount: 100,
    customer: { preferredLanguage: "en" },
    address: {},
    items: []
  },
  ndrEvent: {
    id: "test-ndr",
    awb: "TEST-AWB",
    reason: "CUSTOMER_NOT_REACHABLE",
    attemptNumber: 1,
    attemptedAt: "2026-03-16T00:00:00.000Z"
  }
};

const tmsClient: TmsClient = {
  getNdrContext: async () => context
};

describe("conversation ownership", () => {
  it("assigns an unowned conversation to one operator idempotently", async () => {
    const repository = new MemoryConversationRepository();
    const service = new ConversationService(repository, tmsClient);
    const created = await service.create("TEST-AWB", "test-key");
    const takeover = await service.takeOverConversation(
      created.conversation_id,
      "operator-1"
    );
    expect(takeover.operatorId).toBe("operator-1");
    expect((await service.getConversation(created.conversation_id))?.ownerOperatorId)
      .toBe("operator-1");
    expect(
      await service.takeOverConversation(created.conversation_id, "operator-1")
    ).toEqual(takeover);
    await expect(
      service.takeOverConversation(created.conversation_id, "operator-2")
    ).rejects.toBeInstanceOf(ConversationOwnershipConflictError);
  });
});

describe("connected simulator conversation workflow", () => {
  it("executes a reattempt, confirms only after simulator success, and records the timeline", async () => {
    const simulator = await NdrTmsSimulator.fromFile(fixturePath, { pageSize: 1 });
    const event = (await simulator.listNdrEvents()).items[0];
    expect(event).toBeDefined();
    const repository = new MemoryConversationRepository();
    const actions = new IdempotentActionService(repository, simulator);
    const service = new ConversationService(repository, simulator, undefined, {
      actions,
      addressValidator: simulator,
      optOutRecorder: simulator
    });

    const created = await service.create(event?.awb ?? "", "");
    const response = await service.sendMessage(
      created.conversation_id,
      "Please reschedule for " + nextReattemptDate(new Date()) + " morning",
      "customer-message-1"
    );
    const conversation = await service.getConversation(created.conversation_id);

    expect(response.messages[0]?.text).toContain("Simulator:");
    expect(response.messages[0]?.text).toContain("No live TMS update was made");
    expect(conversation?.state).toBe("resolved");
    expect(conversation?.outcome).toMatchObject({
      type: "reattempt_scheduled",
      confirmed: true
    });
    expect(simulator.writesApplied).toBe(1);
    expect((await service.getConversation(created.conversation_id))?.messages)
      .toHaveLength(3);
    const timeline = await repository.getTimeline(event?.awb ?? "");
    expect(timeline.map((item) => item.type)).toContain("shipment_action_succeeded");
    expect(timeline.map((item) => item.type)).toContain("customer_message_received");
  });

  it("returns the original response for a repeated customer message id", async () => {
    const repository = new MemoryConversationRepository();
    const service = new ConversationService(repository, tmsClient);
    const created = await service.create("TEST-AWB", "test-key");

    const first = await service.sendMessage(created.conversation_id, "What time?", "same-id");
    const duplicate = await service.sendMessage(
      created.conversation_id,
      "What time?",
      "same-id"
    );
    const conversation = await service.getConversation(created.conversation_id);

    expect(duplicate).toEqual(first);
    expect(conversation?.messages.filter((message) => message.role === "customer"))
      .toHaveLength(1);
  });

  it("does not promise refunds or payment completion and does not claim an unverified reattempt", async () => {
    const repository = new MemoryConversationRepository();
    const service = new ConversationService(repository, tmsClient, undefined, {
      actions: new IdempotentActionService(
        repository,
        new UnconfiguredTmsActionExecutor()
      )
    });
    const created = await service.create("TEST-AWB", "test-key");
    const refund = await service.sendMessage(
      created.conversation_id,
      "Can you refund me or give me a discount?",
      "refund-question"
    );
    expect(refund.messages.map((message) => message.text).join(" "))
      .not.toMatch(/refund|discount|compensation/i);

    const payment = await service.sendMessage(
      created.conversation_id,
      "Have you received my payment?",
      "payment-question"
    );
    expect(payment.messages.map((message) => message.text).join(" "))
      .not.toMatch(/payment received|payment completed/i);

    const reattempt = await service.sendMessage(
      created.conversation_id,
      "Please reschedule for " + nextReattemptDate(new Date()) + " morning",
      "retry-request"
    );
    const conversation = await service.getConversation(created.conversation_id);
    expect(reattempt.messages.map((message) => message.text).join(" "))
      .toContain("could not confirm");
    expect(reattempt.messages.map((message) => message.text).join(" "))
      .not.toMatch(/reattempt is scheduled/i);
    expect(conversation?.outcome).toMatchObject({
      type: "reattempt_scheduled",
      confirmed: false
    });
    expect(conversation?.state).toBe("human_takeover");
  });

  it("persists STOP suppression across new conversations for the same simulator customer", async () => {
    const repository = new MemoryConversationRepository();
    const simulator = new NdrTmsSimulator(
      [{
        ndr_id: "ndr-1",
        awb: "TEST-AWB",
        brand: "Test",
        reason_code: "CUSTOMER_NOT_REACHABLE",
        attempt_no: 1,
        attempted_at: "2026-03-16T00:00:00.000Z",
        payment_mode: "COD",
        cod_amount: 100,
        customer: { phone: "9000000000" },
        address: { pincode: "560001" },
        items: []
      } satisfies SimulatorFixtureRow]
    );
    const service = new ConversationService(repository, simulator, undefined, {
      actions: new IdempotentActionService(repository, simulator),
      addressValidator: simulator,
      optOutRecorder: simulator
    });
    const first = await service.create("TEST-AWB", "");
    const beforeStop = await service.sendMessage(
      first.conversation_id,
      "What time?",
      "before-stop"
    );
    expect(beforeStop.messages.length).toBeGreaterThan(0);
    await service.sendMessage(first.conversation_id, "STOP", "stop-id");
    expect(await service.sendMessage(first.conversation_id, "STOP", "stop-id"))
      .toEqual({ messages: [] });
    expect(await service.sendMessage(first.conversation_id, "What time?", "before-stop"))
      .toEqual({ messages: [] });
    const next = await service.create("TEST-AWB", "");
    const beforeSuppressedMessage = await service.getConversation(next.conversation_id);
    const suppressed = await service.sendMessage(next.conversation_id, "Please deliver", "msg-2");
    const afterSuppressedMessage = await service.getConversation(next.conversation_id);

    expect(afterSuppressedMessage?.state).toBe("opted_out");
    expect(afterSuppressedMessage?.messages).toEqual(beforeSuppressedMessage?.messages);
    expect(suppressed.messages).toEqual([]);
    expect(simulator.isOptedOut(
      (await simulator.getNdrContext("TEST-AWB", "")).customerKey
    )).toBe(true);
  });

  it("recognizes configured opt-out phrases and permanently suppresses future messages", async () => {
    const repository = new MemoryConversationRepository();
    const brandConfigurations = new BrandConfigurationService(repository);
    await brandConfigurations.save({
      ...defaultBrandConfiguration("Test"),
      optOutPolicy: {
        permanentSuppression: true,
        additionalPhrases: ["cease contact"]
      }
    });
    const service = new ConversationService(repository, tmsClient, undefined, {
      brandConfigurations
    });
    const created = await service.create("TEST-AWB", "test-key");

    const optedOut = await service.sendMessage(
      created.conversation_id,
      "Cease contact",
      "optout-message"
    );
    const next = await service.create("TEST-AWB", "test-key");

    expect(optedOut.messages).toHaveLength(1);
    expect((await service.getConversation(created.conversation_id))?.state)
      .toBe("opted_out");
    expect(next.messages).toEqual([]);
    expect(await service.sendMessage(next.conversation_id, "Hello", "after-optout"))
      .toEqual({ messages: [] });
  });

  it("enforces allowed actions independently for each brand", async () => {
    const rows: SimulatorFixtureRow[] = ["Alpha", "Beta"].map((brand) => ({
      ndr_id: `ndr-${brand}`,
      awb: `AWB-${brand}`,
      brand,
      reason_code: "COD_NOT_READY",
      attempt_no: 1,
      attempted_at: "2026-03-16T00:00:00.000Z",
      payment_mode: "COD",
      cod_amount: 100,
      customer: { preferred_language: "en" },
      address: { pincode: "560001" },
      items: []
    }));
    const simulator = new NdrTmsSimulator(rows);
    const repository = new MemoryConversationRepository();
    const brandConfigurations = new BrandConfigurationService(repository);
    await brandConfigurations.save({
      ...defaultBrandConfiguration("Alpha"),
      allowedRecoveryActions: ["reattempt"]
    });
    await brandConfigurations.save({
      ...defaultBrandConfiguration("Beta"),
      allowedRecoveryActions: ["prepaid"]
    });
    const service = new ConversationService(repository, simulator, undefined, {
      actions: new IdempotentActionService(repository, simulator),
      addressValidator: simulator,
      brandConfigurations
    });

    const alpha = await service.create("AWB-Alpha", "");
    const beta = await service.create("AWB-Beta", "");
    const blocked = await service.sendMessage(
      alpha.conversation_id,
      "Please send a payment link",
      "alpha-prepaid"
    );
    const permitted = await service.sendMessage(
      beta.conversation_id,
      "Please send a payment link",
      "beta-prepaid"
    );

    expect(blocked.messages[0]?.text).toContain("No change has been made");
    expect((await service.getConversation(alpha.conversation_id))?.state)
      .toBe("human_takeover");
    expect((await service.getConversation(alpha.conversation_id))?.outcome)
      .toMatchObject({ type: "human_intervention_required", confirmed: false });
    expect(permitted.messages[0]?.text).toContain("Beta");
    expect((await service.getConversation(beta.conversation_id))?.outcome)
      .toMatchObject({ type: "switch_to_prepaid", confirmed: true });
    expect(simulator.writesApplied).toBe(1);
  });

  it("enforces brand language, reminder, and outreach restrictions", async () => {
    const repository = new MemoryConversationRepository();
    const brandConfigurations = new BrandConfigurationService(repository);
    await brandConfigurations.save({
      ...defaultBrandConfiguration("Test"),
      supportedLanguages: ["en"],
      reminderPolicy: { enabled: false, maxReminders: 1 },
      outreachLimits: { maxAutomatedMessagesPerConversation: 1 }
    });
    const tamilContext: NdrContext = {
      ...context,
      shipment: {
        ...context.shipment,
        customer: { preferredLanguage: "ta" }
      }
    };
    const tamilClient: TmsClient = {
      getNdrContext: async () => tamilContext
    };
    const service = new ConversationService(repository, tamilClient, undefined, {
      brandConfigurations
    });
    const unsupported = await service.create("TEST-AWB", "");

    expect(unsupported.messages).toEqual([]);
    expect((await service.getConversation(unsupported.conversation_id))?.state)
      .toBe("human_takeover");

    const englishClient: TmsClient = {
      getNdrContext: async () => context
    };
    const englishService = new ConversationService(repository, englishClient, undefined, {
      brandConfigurations
    });
    const started = await englishService.create("TEST-AWB", "");
    expect(await englishService.sendReminder(started.conversation_id))
      .toEqual({ messages: [] });
    expect((await englishService.getConversation(started.conversation_id))?.reminderCount)
      .toBe(0);

    const limitRepository = new MemoryConversationRepository();
    const limitConfigs = new BrandConfigurationService(limitRepository);
    await limitConfigs.save({
      ...defaultBrandConfiguration("Test"),
      outreachLimits: { maxAutomatedMessagesPerConversation: 1 }
    });
    const limitedService = new ConversationService(
      limitRepository,
      englishClient,
      undefined,
      { brandConfigurations: limitConfigs }
    );
    const limited = await limitedService.create("TEST-AWB", "");
    expect(await limitedService.sendMessage(limited.conversation_id, "Hello", "limit"))
      .toEqual({ messages: [] });
    expect((await limitedService.getConversation(limited.conversation_id))?.state)
      .toBe("human_takeover");
  });

  it("does not automate during takeover, but resumes after the owner returns control", async () => {
    const repository = new MemoryConversationRepository();
    const service = new ConversationService(repository, tmsClient);
    const created = await service.create("TEST-AWB", "test-key");
    await service.takeOverConversation(created.conversation_id, "operator-1");

    expect(
      await service.sendMessage(created.conversation_id, "Can I reschedule?", "msg-1")
    ).toEqual({ messages: [] });
    await service.sendOperatorMessage(
      created.conversation_id,
      "operator-1",
      "I can help with that."
    );
    const resumed = await service.resumeConversation(
      created.conversation_id,
      "operator-1"
    );
    expect(resumed.state).toBe("active");
    expect(resumed.ownerOperatorId).toBeUndefined();
    expect(
      (await service.sendMessage(created.conversation_id, "Hello", "msg-2")).messages
        .length
    ).toBe(1);
  });

  it("holds an address update when the simulator marks its pincode unserviceable", async () => {
    const firstLine = (await readFile(fixturePath, "utf8"))
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0);
    expect(firstLine).toBeDefined();
    const fixture = JSON.parse(firstLine ?? "{}") as {
      awb: string;
      address: { pincode?: string };
    };
    const pincode = fixture.address.pincode ?? "560001";
    const simulator = await NdrTmsSimulator.fromFile(fixturePath, {
      unserviceablePincodes: [pincode]
    });
    const repository = new MemoryConversationRepository();
    const service = new ConversationService(repository, simulator, undefined, {
      actions: new IdempotentActionService(repository, simulator),
      addressValidator: simulator
    });
    const created = await service.create(fixture.awb, "");
    await service.sendMessage(
      created.conversation_id,
      `house number 12 landmark Near the station pincode ${pincode}`,
      "address-1"
    );

    const confirmed = await service.sendMessage(created.conversation_id, "Yes", "confirm-address");
    expect(confirmed.messages[0]?.text).toContain("not serviceable");
    expect((await service.getConversation(created.conversation_id))?.state)
      .toBe("awaiting_customer");
    expect(simulator.writesApplied).toBe(0);
  });
});
