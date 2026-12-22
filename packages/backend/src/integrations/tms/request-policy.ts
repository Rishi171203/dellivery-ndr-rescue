import { createHash } from "node:crypto";

const MAX_RETRY_ATTEMPTS = 5;

export class TmsRequestError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly statusCode: number,
    message: string,
    readonly retryAfterMs?: number,
    retryable?: boolean
  ) {
    super(message);
    this.name = "TmsRequestError";
    this.retryable = retryable ??
      (statusCode === 408 || statusCode === 429 || statusCode >= 500);
  }
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  isWrite?: boolean;
  idempotencyKey?: string;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}

export async function retryTmsRequest<T>(
  operation: (idempotencyKey?: string) => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 4_000;
  const sleep = options.sleep ?? ((milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const random = options.random ?? Math.random;
  if (
    !Number.isInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_RETRY_ATTEMPTS
  ) {
    throw new Error(`Retry attempts must be an integer from 1 to ${MAX_RETRY_ATTEMPTS}`);
  }
  if (
    !Number.isFinite(baseDelayMs) ||
    baseDelayMs < 0 ||
    !Number.isFinite(maxDelayMs) ||
    maxDelayMs < 1
  ) {
    throw new Error("Retry delays must be non-negative with a positive maximum");
  }
  if (options.isWrite && !options.idempotencyKey) {
    throw new Error("TMS writes require a stable idempotency key before retry");
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(options.idempotencyKey);
    } catch (error) {
      if (
        !(error instanceof TmsRequestError) ||
        !error.retryable ||
        attempt === attempts
      ) {
        throw error;
      }
      if (error.retryAfterMs !== undefined && error.retryAfterMs > maxDelayMs) {
        throw error;
      }
      const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitteredDelay = Math.floor(exponentialDelay * (0.5 + random()));
      const delay = Math.min(
        maxDelayMs,
        Math.max(0, error.retryAfterMs ?? jitteredDelay)
      );
      await sleep(delay);
    }
  }
  throw new Error("Retry loop exited unexpectedly");
}

export class SlidingWindowRateLimiter {
  private readonly requests = new Map<string, number[]>();

  constructor(
    private readonly limit = 30,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly sleep: (milliseconds: number) => Promise<void> = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds))
  ) {
    if (!Number.isInteger(limit) || limit < 1 || windowMs < 1) {
      throw new Error("Rate limit and window must be positive");
    }
  }

  async acquire(credentialScope: string): Promise<void> {
    const scope = createHash("sha256").update(credentialScope).digest("hex");
    while (true) {
      const timestamp = this.now();
      const recent = (this.requests.get(scope) ?? []).filter(
        (requestAt) => timestamp - requestAt < this.windowMs
      );
      if (recent.length < this.limit) {
        recent.push(timestamp);
        this.requests.set(scope, recent);
        return;
      }
      const earliest = recent[0];
      if (earliest === undefined) throw new Error("Rate limiter window is inconsistent");
      const waitMs = Math.max(1, earliest + this.windowMs - timestamp);
      this.requests.set(scope, recent);
      await this.sleep(waitMs);
    }
  }
}

export function createTmsTimeoutSignal(timeoutMs: number): AbortSignal {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Timeout must be a positive integer");
  }
  return AbortSignal.timeout(timeoutMs);
}
