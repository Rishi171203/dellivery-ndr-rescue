import { describe, expect, it } from "vitest";
import { readConfig } from "./config.js";

describe("environment config", () => {
  it("allows blank local DATABASE_URL to select ephemeral development storage", () => {
    expect(
      readConfig({
        NODE_ENV: "development",
        PORT: "3000",
        DATABASE_URL: ""
      })
    ).toMatchObject({
      NODE_ENV: "development",
      PORT: 3000,
      DATABASE_URL: undefined
    });
  });

  it("requires persistent storage in production", () => {
    expect(() =>
      readConfig({
        NODE_ENV: "production",
        PORT: "3000"
      })
    ).toThrow("DATABASE_URL is required in production");
  });

  it("uses the simulator by default only in development", () => {
    expect(readConfig({ NODE_ENV: "development" }).TMS_MODE).toBe("simulator");
    expect(
      readConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://example.invalid/database",
        OPS_API_TOKEN: "x".repeat(32),
        OPS_OPERATOR_ID: "server-operator"
      }).TMS_MODE
    ).toBe("unconfigured");
  });

  it("requires a complete official HTTPS configuration for real TMS mode", () => {
    const base = {
      NODE_ENV: "development",
      TMS_MODE: "real",
      TMS_BASE_URL: "https://d2fx6o52qv8n2b.cloudfront.net",
      TMS_API_KEY: "synthetic-config-key"
    };
    expect(readConfig(base)).toMatchObject({
      TMS_MODE: "real",
      TMS_BASE_URL: base.TMS_BASE_URL,
      TMS_API_KEY: base.TMS_API_KEY
    });
    expect(() => readConfig({ ...base, TMS_BASE_URL: "https://other.example" }))
      .toThrow("documented HTTPS origin");
    expect(() => readConfig({ ...base, TMS_API_KEY: "Bearer synthetic-config-key" }))
      .toThrow("raw API key");
    expect(() => readConfig({
      NODE_ENV: "development",
      TMS_MODE: "real",
      TMS_BASE_URL: base.TMS_BASE_URL
    })).toThrow("TMS_BASE_URL and TMS_API_KEY are required");
    expect(() => readConfig({
      NODE_ENV: "development",
      TMS_MODE: "simulator",
      TMS_BASE_URL: base.TMS_BASE_URL,
      TMS_API_KEY: base.TMS_API_KEY
    })).toThrow("require TMS_MODE=real");
  });

  it("validates and normalizes CORS origins", () => {
    expect(
      readConfig({
        NODE_ENV: "development",
        CORS_ALLOWED_ORIGINS: "https://demo.example, https://demo.example"
      }).CORS_ALLOWED_ORIGINS
    ).toEqual(["https://demo.example"]);
    expect(() =>
      readConfig({
        NODE_ENV: "development",
        CORS_ALLOWED_ORIGINS: "https://demo.example/path"
      })
    ).toThrow("CORS_ALLOWED_ORIGINS");
  });

  it("rejects simulator mode in production and requires operator authentication", () => {
    const base = {
      NODE_ENV: "production",
      PORT: "3000",
      DATABASE_URL: "postgres://example.invalid/database",
      OPS_API_TOKEN: "x".repeat(32),
      OPS_OPERATOR_ID: "server-operator"
    };
    expect(() => readConfig({ ...base, TMS_MODE: "simulator" })).toThrow(
      "development-only"
    );
    expect(readConfig({ ...base, TMS_MODE: "unconfigured" }).TMS_MODE)
      .toBe("unconfigured");
    expect(() =>
      readConfig({
        NODE_ENV: "production",
        PORT: "3000",
        DATABASE_URL: "postgres://example.invalid/database"
      })
    ).toThrow("OPS_API_TOKEN is required");
    expect(() =>
      readConfig({
        ...base,
        OPS_OPERATOR_ID: ""
      })
    ).toThrow("OPS_OPERATOR_ID is required");
  });
});
