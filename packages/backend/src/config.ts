import { z } from "zod";

const EnvironmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TMS_MODE: z.enum(["simulator", "real", "unconfigured"]).optional(),
  TMS_BASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional()
  ),
  TMS_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional()
  ),
  DATABASE_URL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().url().optional()
  ),
  CORS_ALLOWED_ORIGINS: z.string().default(""),
  OPS_API_TOKEN: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional()
  ),
  OPS_OPERATOR_ID: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().trim().min(1).max(100).optional()
  ),
  SIMULATOR_FIXTURE_PATH: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional()
  ),
  SIMULATOR_PAGE_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  SIMULATOR_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(30),
  SIMULATOR_500_RATE: z.coerce.number().min(0).max(1).default(0),
  SIMULATOR_TIMEOUT_RATE: z.coerce.number().min(0).max(1).default(0),
  SIMULATOR_DUPLICATE_RATE: z.coerce.number().min(0).max(1).default(0),
  SIMULATOR_LOSE_NEXT_WRITE_RESPONSE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  OUTREACH_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  OUTREACH_POLL_INTERVAL_MS: z.coerce.number().int().min(5_000).max(300_000).default(60_000),
  OUTREACH_FEED_PAGES_PER_POLL: z.coerce.number().int().min(1).max(25).default(20),
  OUTREACH_MAX_JOBS_PER_POLL: z.coerce.number().int().min(1).max(100).default(10),
  OUTREACH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  OUTREACH_RETRY_BASE_SECONDS: z.coerce.number().int().min(1).max(300).default(5)
});

export type AppConfig = Omit<
  z.infer<typeof EnvironmentSchema>,
  "TMS_MODE" | "CORS_ALLOWED_ORIGINS"
> & {
  TMS_MODE: "simulator" | "real" | "unconfigured";
  CORS_ALLOWED_ORIGINS: string[];
};

export function readConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvironmentSchema.safeParse(environment);
  if (!parsed.success) throw new Error("Invalid environment configuration");
  const allowedOrigins = parsed.data.CORS_ALLOWED_ORIGINS
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (
    allowedOrigins.some((origin) => {
      try {
        const parsedOrigin = new URL(origin);
        return (
          !["http:", "https:"].includes(parsedOrigin.protocol) ||
          parsedOrigin.origin !== origin
        );
      } catch {
        return true;
      }
    })
  ) {
    throw new Error("CORS_ALLOWED_ORIGINS must contain only HTTP(S) origins");
  }
  const tmsMode =
    parsed.data.TMS_MODE ??
    (parsed.data.NODE_ENV === "development" ? "simulator" : "unconfigured");
  const hasTmsConfiguration = Boolean(
    parsed.data.TMS_BASE_URL || parsed.data.TMS_API_KEY
  );
  if (tmsMode === "real") {
    if (!parsed.data.TMS_BASE_URL || !parsed.data.TMS_API_KEY) {
      throw new Error("TMS_BASE_URL and TMS_API_KEY are required in real mode");
    }
    const baseUrl = new URL(parsed.data.TMS_BASE_URL);
    if (
      baseUrl.protocol !== "https:" ||
      baseUrl.hostname !== "d2fx6o52qv8n2b.cloudfront.net" ||
      baseUrl.pathname !== "/" ||
      baseUrl.search ||
      baseUrl.hash ||
      baseUrl.username ||
      baseUrl.password
    ) {
      throw new Error("TMS_BASE_URL must be the documented HTTPS origin");
    }
    if (
      parsed.data.TMS_API_KEY !== parsed.data.TMS_API_KEY.trim() ||
      /^Bearer\s/i.test(parsed.data.TMS_API_KEY) ||
      parsed.data.TMS_API_KEY.length === 0
    ) {
      throw new Error("TMS_API_KEY must contain the raw API key");
    }
  } else if (hasTmsConfiguration) {
    throw new Error("TMS_BASE_URL and TMS_API_KEY require TMS_MODE=real");
  }
  if (parsed.data.NODE_ENV === "production" && !parsed.data.DATABASE_URL) {
    throw new Error("DATABASE_URL is required in production");
  }
  if (parsed.data.NODE_ENV === "production" && tmsMode === "simulator") {
    throw new Error("The TMS simulator is development-only");
  }
  if (parsed.data.OUTREACH_WORKER_ENABLED && tmsMode !== "simulator") {
    throw new Error("The outreach worker currently requires simulator mode");
  }
  if (parsed.data.NODE_ENV === "production" && !parsed.data.OPS_API_TOKEN) {
    throw new Error("OPS_API_TOKEN is required in production");
  }
  if (parsed.data.NODE_ENV === "production" && !parsed.data.OPS_OPERATOR_ID) {
    throw new Error("OPS_OPERATOR_ID is required in production");
  }
  if (
    parsed.data.NODE_ENV === "production" &&
    (parsed.data.OPS_API_TOKEN?.length ?? 0) < 32
  ) {
    throw new Error("OPS_API_TOKEN must contain at least 32 characters in production");
  }
  return {
    ...parsed.data,
    CORS_ALLOWED_ORIGINS: [...new Set(allowedOrigins)],
    TMS_MODE: tmsMode
  };
}
