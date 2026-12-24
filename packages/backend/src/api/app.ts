
import Fastify, { LogController, type FastifyInstance } from "fastify";
import type { ConversationRepository } from "../persistence/repository.js";
import type {
  ActionOperationRepository,
  OutreachJobRepository
} from "../persistence/repository.js";
import { MemoryConversationRepository } from "../persistence/memory-repository.js";
import type {
  TmsClient,
  NdrFeedClient,
  OpsShipmentFeedClient,
  OpsNdrContextClient
} from "../integrations/tms/client.js";
import { UnconfiguredTmsClient } from "../integrations/tms/client.js";
import type { TmsActionExecutor } from "../integrations/tms/action-executor.js";
import { UnconfiguredTmsActionExecutor } from "../integrations/tms/action-executor.js";
import type { AddressValidator } from "../domain/validation.js";
import type { NdrTmsSimulator } from "../integrations/tms/simulator.js";
import { ConversationService, stableNdrConversationId } from "../application/conversation-service.js";
import { IdempotentActionService } from "../application/action-service.js";
import { OpsFeedLoadingError, OpsService } from "../application/ops-service.js";
import { BrandConfigurationService } from "../application/brand-config-service.js";
import { OutreachWorker } from "../application/outreach-worker.js";
import { registerEvaluationRoutes } from "./routes/evaluation.js";
import { registerOperationsRoutes } from "./routes/operations.js";

export interface BuildAppOptions {
  repository?: ConversationRepository & ActionOperationRepository & OutreachJobRepository;
  tmsClient?: TmsClient;
  opsNdrContextClient?: OpsNdrContextClient;
  tmsActionExecutor?: TmsActionExecutor;
  addressValidator?: AddressValidator;
  simulator?: NdrTmsSimulator;
  demoSimulator?: NdrTmsSimulator;
  ndrFeedClient?: NdrFeedClient;
  opsShipmentFeed?: OpsShipmentFeedClient;
  optOutRecorder?: {
    recordOptOut(customerKey: string): Promise<void>;
    isOptedOut?(customerKey: string): boolean;
  };
  tmsMode?: "simulator" | "real" | "unconfigured";
  opsApiToken?: string;
  opsOperatorId?: string;
  outreachWorker?: {
    enabled: boolean;
    pollIntervalMs: number;
    maxFeedPagesPerPoll: number;
    maxJobsPerPoll: number;
    maxAttempts: number;
    retryBaseMilliseconds: number;
  };
  corsAllowedOrigins?: readonly string[];
  readinessCheck?: () => Promise<void>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const repository = options.repository ?? new MemoryConversationRepository();
  const tmsClient = options.tmsClient ?? new UnconfiguredTmsClient();

  if (process.env.NODE_ENV === "production" && options.tmsMode === "simulator") {
    throw new Error("The TMS simulator is development-only");
  }

  if (
    process.env.NODE_ENV === "production" &&
    (!options.opsApiToken || !options.opsOperatorId)
  ) {
    throw new Error("Production operator authentication is not configured");
  }

  const operatorId = options.opsOperatorId?.trim() || "ops-demo";
  const brandConfigurations = new BrandConfigurationService(repository);

  const actionService = new IdempotentActionService(
    repository,
    options.tmsActionExecutor ?? new UnconfiguredTmsActionExecutor()
  );
  const conversations = new ConversationService(repository, tmsClient, undefined, {
  actions: actionService,
  brandConfigurations,
  ...(options.addressValidator ? { addressValidator: options.addressValidator } : {}),
  ...(options.opsNdrContextClient
    ? { opsNdrContextClient: options.opsNdrContextClient }
    : {}),
  ...(options.optOutRecorder ? { optOutRecorder: options.optOutRecorder } : {})
});


  const demoSimulator = options.demoSimulator;
  const demoConversations = demoSimulator
    ? new ConversationService(repository, {
        getNdrContext: async (awb, key) => ({
          ...await demoSimulator.getNdrContext(awb, key),
          tenantScopeId: "customer-demo"
        })
      }, undefined, {
        actions: new IdempotentActionService(repository, demoSimulator),
        addressValidator: demoSimulator,
        optOutRecorder: demoSimulator,
        brandConfigurations
      })
    : undefined;

  const demoShipments: Array<{ awb: string; reason: string }> = [];
  const demoConversationIds = new Set<string>();
  if (demoSimulator) {
    let cursor: string | undefined;
    do {
      const page = await demoSimulator.listNdrEvents(cursor);
      for (const event of page.items) {
        demoShipments.push({ awb: event.awb, reason: event.reason });
        demoConversationIds.add(stableNdrConversationId(event.awb, event.id, "customer-demo"));
      }
      cursor = page.nextCursor;
    } while (cursor);
  }

  const operations = new OpsService(
    conversations,
    repository,
    options.simulator,
    options.opsShipmentFeed
  );

  if (options.outreachWorker?.enabled && !options.ndrFeedClient) {
    throw new Error("The outreach worker requires an NDR feed client");
  }

  const app = Fastify({
    logger: {
      level: process.env.NODE_ENV === "test" ? "silent" : "info",
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "req.body",
          "req.query",
          "req.params",
          "res.headers.set-cookie"
        ],
        censor: "[REDACTED]"
      }
    },
    logController: new LogController({
      disableRequestLogging: true
    }),
    bodyLimit: 16 * 1024
  });

  const allowedOrigins = new Set(options.corsAllowedOrigins ?? []);

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

    const origin = request.headers.origin;

    if (origin && allowedOrigins.has(origin)) {
      reply.header("Access-Control-Allow-Origin", origin);
      reply.header("Vary", "Origin");
      reply.header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
      reply.header(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Idempotency-Key"
      );
    }
  });

  app.options("/*", async (_request, reply) => reply.code(204).send());

  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : undefined;

    if (error instanceof OpsFeedLoadingError) {
      return reply
        .code(503)
        .header("Retry-After", "5")
        .send({ error: "Shipment feed is loading. Retry shortly." });
    }

    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: "Request failed" });
    }

    request.log.error({ event: "unhandled_request_error" });
    return reply.code(500).send({ error: "Internal server error" });
  });

  app.setNotFoundHandler(async (_request, reply) =>
    reply.code(404).send({ error: "Not found" })
  );

  app.get("/healthz", async () => ({ status: "ok" }));

  app.get("/readyz", async (_request, reply) => {
    try {
      await options.readinessCheck?.();
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "not_ready" });
    }
  });

  app.get("/api/ops/status", async () => ({
    service: "available",
    storage: repository instanceof MemoryConversationRepository ? "ephemeral" : "postgres",
    tms: options.tmsMode ??
      (tmsClient instanceof UnconfiguredTmsClient ? "unconfigured" : "configured"),
    simulatorShipments: options.simulator?.size ?? 0,
    outreachWorkerEnabled: Boolean(options.outreachWorker?.enabled),
    opsAuthRequired: Boolean(options.opsApiToken),
    operatorId
  }));

  await registerEvaluationRoutes(app, { conversations });

  await registerOperationsRoutes(app, {
    operations,
    conversations,
    ...(demoSimulator && demoConversations ? { demoConversations, demoShipments, demoConversationIds } : {}),
    actions: actionService,
    brandConfigurations,
    operatorId,
    tmsMode: options.tmsMode ?? "unconfigured",
    ...(options.opsApiToken ? { opsApiToken: options.opsApiToken } : {})
  });

  if (options.outreachWorker?.enabled && options.ndrFeedClient) {
    const worker = new OutreachWorker(
      repository,
      options.ndrFeedClient,
      conversations,
      brandConfigurations,
      {
        maxFeedPagesPerPoll: options.outreachWorker.maxFeedPagesPerPoll,
        batchSize: options.outreachWorker.maxJobsPerPoll,
        maxAttempts: options.outreachWorker.maxAttempts,
        retryBaseMilliseconds: options.outreachWorker.retryBaseMilliseconds
      }
    );

    const runWorker = () => {
      void worker.runOnce().catch(() => {
        app.log.error({ event: "outreach_worker_cycle_failed" });
      });
    };

    runWorker();

    const timer = setInterval(runWorker, options.outreachWorker.pollIntervalMs);
    timer.unref();

    app.addHook("onClose", async () => clearInterval(timer));
  }

  return app;
}
