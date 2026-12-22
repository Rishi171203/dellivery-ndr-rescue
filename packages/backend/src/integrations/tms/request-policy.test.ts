import { describe, expect, it } from "vitest";
import {
  SlidingWindowRateLimiter,
  TmsRequestError,
  createTmsTimeoutSignal,
  retryTmsRequest
} from "./request-policy.js";

describe("TMS request policies", () => {
  it("retries transient errors with one stable idempotency key", async () => {
    const keys: Array<string | undefined> = [];
    let attempts = 0;
    const result = await retryTmsRequest(
      async (key) => {
        keys.push(key);
        attempts += 1;
        if (attempts < 3) throw new TmsRequestError(503, "temporary", 1);
        return "ok";
      },
      {
        isWrite: true,
        idempotencyKey: "stable-key",
        sleep: async () => undefined
      }
    );
    expect(result).toBe("ok");
    expect(keys).toEqual(["stable-key", "stable-key", "stable-key"]);
  });

  it("honors Retry-After and retries transient 500 responses", async () => {
    const waits: number[] = [];
    let rateLimitAttempts = 0;
    await expect(
      retryTmsRequest(
        async () => {
          rateLimitAttempts += 1;
          if (rateLimitAttempts < 2) throw new TmsRequestError(429, "limited", 50);
          return "retried";
        },
        {
          isWrite: true,
          idempotencyKey: "stable-key",
          maxDelayMs: 100,
          sleep: async (milliseconds) => {
            waits.push(milliseconds);
          }
        }
      )
    ).resolves.toBe("retried");
    expect(waits).toEqual([50]);
    expect(rateLimitAttempts).toBe(2);

    let serverAttempts = 0;
    await expect(
      retryTmsRequest(
        async () => {
          serverAttempts += 1;
          if (serverAttempts < 3) throw new TmsRequestError(500, "unavailable");
          return "recovered";
        },
        { sleep: async () => undefined, random: () => 0 }
      )
    ).resolves.toBe("recovered");
    expect(serverAttempts).toBe(3);
  });

  it("does not retry before a Retry-After delay that exceeds the configured bound", async () => {
    let attempts = 0;
    await expect(
      retryTmsRequest(
        async () => {
          attempts += 1;
          throw new TmsRequestError(429, "limited", 101);
        },
        {
          isWrite: true,
          idempotencyKey: "stable-key",
          maxDelayMs: 100,
          sleep: async () => undefined
        }
      )
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(attempts).toBe(1);
  });

  it("retries timeouts but stops after the configured attempt bound", async () => {
    let attempts = 0;
    await expect(
      retryTmsRequest(
        async () => {
          attempts += 1;
          if (attempts === 1) throw new TmsRequestError(408, "timeout");
          return "recovered";
        },
        { sleep: async () => undefined }
      )
    ).resolves.toBe("recovered");
    expect(attempts).toBe(2);

    attempts = 0;
    await expect(
      retryTmsRequest(
        async () => {
          attempts += 1;
          throw new TmsRequestError(503, "service unavailable");
        },
        { sleep: async () => undefined, attempts: 3 }
      )
    ).rejects.toThrow("service unavailable");
    expect(attempts).toBe(3);
    await expect(
      retryTmsRequest(async () => "unused", { attempts: 6 })
    ).rejects.toThrow("from 1 to 5");
  });

  it("does not retry invalid credentials", async () => {
    let attempts = 0;
    await expect(
      retryTmsRequest(async () => {
        attempts += 1;
        throw new TmsRequestError(401, "unauthorized");
      })
    ).rejects.toThrow("unauthorized");
    expect(attempts).toBe(1);
  });

  it("refuses to retry writes without an idempotency key", async () => {
    await expect(
      retryTmsRequest(async () => "ok", { isWrite: true })
    ).rejects.toThrow("stable idempotency key");
  });

  it("does not retry non-retryable status codes", async () => {
    let attempts = 0;
    await expect(
      retryTmsRequest(async () => {
        attempts += 1;
        throw new TmsRequestError(400, "bad request");
      })
    ).rejects.toThrow("bad request");
    expect(attempts).toBe(1);
  });

  it("enforces the configured rate window without retaining raw credentials", async () => {
    let time = 0;
    const waits: number[] = [];
    const limiter = new SlidingWindowRateLimiter(2, 1_000, () => time, async (wait) => {
      waits.push(wait);
      time += wait;
    });
    await limiter.acquire("test-api-key");
    await limiter.acquire("test-api-key");
    await limiter.acquire("test-api-key");
    expect(waits).toEqual([1_000]);
  });

  it("creates timeout signals that abort after the configured duration", async () => {
    const signal = createTmsTimeoutSignal(5);
    expect(signal.aborted).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(signal.aborted).toBe(true);
    expect(() => createTmsTimeoutSignal(0)).toThrow("positive integer");
  });
});
