import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.ts";

const secret = "a".repeat(32);

/** A complete, valid environment; each test changes one thing. */
function validEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: "development",
    DATABASE_URL: "postgres://user:pass@localhost:5432/crossdrive",
    BETTER_AUTH_SECRET: secret,
    APP_ORIGIN: "http://localhost:3000",
    ...overrides,
  };
}

/** Runs loadConfig and returns the error it throws, so tests can check it. */
function errorFrom(env: Record<string, string | undefined>): unknown {
  try {
    loadConfig(env);
  } catch (error) {
    return error;
  }
  throw new Error("loadConfig did not throw");
}

describe("loadConfig", () => {
  test("reads a valid environment into typed settings", () => {
    const config = loadConfig(validEnv({ PORT: "8080" }));

    expect(config).toEqual({
      nodeEnv: "development",
      databaseUrl: "postgres://user:pass@localhost:5432/crossdrive",
      authSecret: secret,
      appOrigin: "http://localhost:3000",
      port: 8080,
    });
  });

  test("defaults the port to 3000", () => {
    expect(loadConfig(validEnv()).port).toBe(3000);
  });

  test("names DATABASE_URL when it is missing", () => {
    const error = errorFrom(validEnv({ DATABASE_URL: undefined }));

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("DATABASE_URL");
  });

  test("rejects a short secret without printing it", () => {
    const weak = "short-secret-value";
    const error = errorFrom(validEnv({ BETTER_AUTH_SECRET: weak }));

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("BETTER_AUTH_SECRET");
    expect((error as Error).message).not.toContain(weak);
  });

  test("rejects an http origin in production", () => {
    const error = errorFrom(
      validEnv({ NODE_ENV: "production", APP_ORIGIN: "http://api.example.org" }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("APP_ORIGIN");
  });

  test("keeps only the origin, so a trailing slash or path can't break origin checks", () => {
    const config = loadConfig(validEnv({ APP_ORIGIN: "https://api.example.org/some/path/" }));

    expect(config.appOrigin).toBe("https://api.example.org");
  });

  test("accepts an https origin in production", () => {
    const config = loadConfig(
      validEnv({ NODE_ENV: "production", APP_ORIGIN: "https://api.example.org" }),
    );

    expect(config.appOrigin).toBe("https://api.example.org");
  });
});
