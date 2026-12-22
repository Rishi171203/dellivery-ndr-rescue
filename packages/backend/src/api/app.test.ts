import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

describe("API runtime readiness and headers", () => {
  const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("reports healthy by default and emits security headers", async () => {
    const app = await buildApp();
    apps.push(app);
    const response = await app.inject({ method: "GET", url: "/healthz" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect((await app.inject({ method: "GET", url: "/readyz" })).json())
      .toEqual({ status: "ready" });
  });

  it("fails readiness without revealing database error details", async () => {
    const app = await buildApp({
      readinessCheck: async () => {
        throw new Error("sensitive database endpoint");
      }
    });
    apps.push(app);
    const response = await app.inject({ method: "GET", url: "/readyz" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready" });
    expect(response.body).not.toContain("sensitive database endpoint");
  });

  it("returns a generic server error without exposing thrown details", async () => {
    const app = await buildApp();
    apps.push(app);
    app.get("/test-internal-error", async () => {
      throw new Error("sensitive internal details");
    });

    const response = await app.inject({
      method: "GET",
      url: "/test-internal-error"
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal server error" });
    expect(response.body).not.toContain("sensitive internal details");
  });

  it("allows only configured origins and answers preflight requests", async () => {
    const app = await buildApp({
      corsAllowedOrigins: ["https://demo.example"]
    });
    apps.push(app);
    const allowed = await app.inject({
      method: "OPTIONS",
      url: "/api/ops/brands",
      headers: {
        origin: "https://demo.example",
        "access-control-request-method": "GET"
      }
    });
    const blocked = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "https://other.example" }
    });

    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers["access-control-allow-origin"])
      .toBe("https://demo.example");
    expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
