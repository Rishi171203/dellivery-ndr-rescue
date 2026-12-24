
import pg from "pg";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { buildApp } from "./api/app.js";
import { readConfig } from "./config.js";
import { MemoryConversationRepository } from "./persistence/memory-repository.js";
import { PostgresConversationRepository } from "./persistence/postgres-repository.js";
import { UnconfiguredTmsClient } from "./integrations/tms/client.js";
import { UnconfiguredTmsActionExecutor } from "./integrations/tms/action-executor.js";
import { DelliveryReadClient } from "./integrations/tms/dellivery-read-client.js";
import { NdrTmsSimulator } from "./integrations/tms/simulator.js";

async function main(): Promise<void> {
  const config = readConfig();
  const pool = config.DATABASE_URL
    ? new pg.Pool({ connectionString: config.DATABASE_URL })
    : undefined;

  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  try {
    const repository = pool
      ? new PostgresConversationRepository(pool)
      : new MemoryConversationRepository();

    if (repository instanceof PostgresConversationRepository) {
      await repository.initialize();
    }

    const simulator =
      config.TMS_MODE === "simulator"
        ? await NdrTmsSimulator.fromFile(
            config.SIMULATOR_FIXTURE_PATH
              ? resolve(
                  fileURLToPath(new URL("../../../", import.meta.url)),
                  config.SIMULATOR_FIXTURE_PATH
                )
              : fileURLToPath(
                  new URL("../../../fixtures/demo-ndr-events.jsonl", import.meta.url)
                ),
            {
              pageSize: config.SIMULATOR_PAGE_SIZE,
              requestsPerMinute: config.SIMULATOR_RATE_LIMIT,
              random500Rate: config.SIMULATOR_500_RATE,
              timeoutRate: config.SIMULATOR_TIMEOUT_RATE,
              duplicateRequestRate: config.SIMULATOR_DUPLICATE_RATE,
              loseNextWriteResponse: config.SIMULATOR_LOSE_NEXT_WRITE_RESPONSE
            }
          )
        : undefined;

    const demoSimulator = config.TMS_MODE === "real"
      ? await NdrTmsSimulator.fromFile(fileURLToPath(new URL("../../../fixtures/demo-ndr-events.jsonl", import.meta.url)))
      : undefined;

    let liveTms: DelliveryReadClient | undefined;

    if (config.TMS_MODE === "real") {
      if (!config.TMS_API_KEY || !config.TMS_BASE_URL) {
        throw new Error("Real TMS configuration is incomplete");
      }

      liveTms = new DelliveryReadClient(config.TMS_API_KEY, {
        baseUrl: config.TMS_BASE_URL
      });
    }

    const tmsClient = simulator ?? liveTms ?? new UnconfiguredTmsClient();
    const tmsActionExecutor = simulator ?? new UnconfiguredTmsActionExecutor();
    const ndrFeedClient = simulator ?? liveTms;

    app = await buildApp({
      repository,
      ...(demoSimulator ? { demoSimulator } : {}),
      tmsClient,
      tmsActionExecutor,
      ...(simulator
        ? {
            simulator,
            ndrFeedClient: simulator,
            addressValidator: simulator,
            optOutRecorder: simulator
          }
        : {}),
      ...(ndrFeedClient ? { ndrFeedClient } : {}),
      ...(liveTms
        ? {
            opsShipmentFeed: liveTms,
            opsNdrContextClient: liveTms
          }
        : {}),
      outreachWorker: {
        enabled: config.OUTREACH_WORKER_ENABLED,
        pollIntervalMs: config.OUTREACH_POLL_INTERVAL_MS,
        maxFeedPagesPerPoll: config.OUTREACH_FEED_PAGES_PER_POLL,
        maxJobsPerPoll: config.OUTREACH_MAX_JOBS_PER_POLL,
        maxAttempts: config.OUTREACH_MAX_ATTEMPTS,
        retryBaseMilliseconds: config.OUTREACH_RETRY_BASE_SECONDS * 1_000
      },
      tmsMode: config.TMS_MODE,
      corsAllowedOrigins: config.CORS_ALLOWED_ORIGINS,
      readinessCheck: async () => {
        if (pool) await pool.query("SELECT 1");
      },
      ...(config.OPS_API_TOKEN ? { opsApiToken: config.OPS_API_TOKEN } : {}),
      ...(config.OPS_OPERATOR_ID ? { opsOperatorId: config.OPS_OPERATOR_ID } : {})
    });

    app.addHook("onClose", async () => {
      await pool?.end();
    });

    await app.listen({ port: config.PORT, host: "0.0.0.0" });

    let shuttingDown = false;

    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;

      void app?.close().catch(() => {
        process.stderr.write("Backend shutdown failed.\n");
        process.exitCode = 1;
      });
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    try {
      if (app) await app.close();
      else await pool?.end();
    } catch {
      process.stderr.write("Backend resource cleanup failed.\n");
    }

    throw error;
  }
}

main().catch(() => {
  process.stderr.write(
    "Backend startup failed; check configuration and database availability.\n"
  );
  process.exitCode = 1;
});
