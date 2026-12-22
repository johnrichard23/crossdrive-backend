import { generateKeyPairSync, type KeyObject } from "node:crypto";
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
    RESEND_API_KEY: "re_test_key",
    EMAIL_FROM: "Crossdrive <hello@example.org>",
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
      resendApiKey: "re_test_key",
      emailFrom: "Crossdrive <hello@example.org>",
      appleBundleIds: [],
      facebookAppId: undefined,
      facebookAppSecret: undefined,
      googleClientIds: [],
      joshuaProjectKey: undefined,
      adminRunToken: undefined,
      adminEmails: [],
      apns: undefined,
      fcm: undefined,
    });
  });

  test("reads comma-separated bundle and client ids, ignoring spaces and blanks", () => {
    const config = loadConfig(validEnv({ APPLE_BUNDLE_IDS: "org.app, org.app.debug,", GOOGLE_CLIENT_IDS: "g1" }));

    expect(config.appleBundleIds).toEqual(["org.app", "org.app.debug"]);
    expect(config.googleClientIds).toEqual(["g1"]);
  });

  test.each([
    ["an app id without its secret", { FACEBOOK_APP_ID: "123" }],
    ["a secret without its app id", { FACEBOOK_APP_SECRET: "s3cret-value" }],
  ])("rejects Facebook with %s, without printing the secret", (_, overrides) => {
    const error = errorFrom(validEnv(overrides));

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("FACEBOOK_APP_SECRET");
    expect((error as Error).message).not.toContain("s3cret-value");
  });

  test("reads the Joshua Project key and the run token, and they are optional", () => {
    const config = loadConfig(validEnv({ JOSHUA_PROJECT_KEY: "abc123def456", ADMIN_RUN_TOKEN: "t".repeat(32) }));

    expect(config.joshuaProjectKey).toBe("abc123def456");
    expect(config.adminRunToken).toBe("t".repeat(32));
    expect(loadConfig(validEnv()).joshuaProjectKey).toBeUndefined();
  });

  test.each([
    ["a key with symbols that could change the web address", { JOSHUA_PROJECT_KEY: "abc&limit=1" }],
    ["a key that is too short", { JOSHUA_PROJECT_KEY: "abc" }],
    ["a run token that is too short", { ADMIN_RUN_TOKEN: "short" }],
  ])("rejects %s, without printing it", (_, overrides) => {
    const error = errorFrom(validEnv(overrides));

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(/JOSHUA_PROJECT_KEY|ADMIN_RUN_TOKEN/);
    for (const value of Object.values(overrides)) expect((error as Error).message).not.toContain(value);
  });

  const pem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();
  const appleKey = pem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
  const googleKey = pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
  const apple = { APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "DEF123GHIJ", APNS_PRIVATE_KEY: appleKey };
  const google = { project_id: "crossdrive-test", client_email: "push@crossdrive-test.iam.gserviceaccount.com", private_key: googleKey };

  test("reads the push keys, with real or written-out line breaks", () => {
    const config = loadConfig(validEnv({ ...apple, APNS_PRIVATE_KEY: appleKey.replaceAll("\n", "\\n"), FCM_SERVICE_ACCOUNT: JSON.stringify(google) }));

    expect(config.apns).toEqual({ keyId: "ABC123DEFG", teamId: "DEF123GHIJ", privateKey: appleKey });
    expect(config.fcm).toEqual({ projectId: "crossdrive-test", clientEmail: google.client_email, privateKey: googleKey });
  });

  test.each([
    ["an Apple key without its ids", { APNS_PRIVATE_KEY: appleKey }],
    ["Apple ids without the key", { ...apple, APNS_PRIVATE_KEY: undefined }],
    ["an Apple key that isn't a key", { ...apple, APNS_PRIVATE_KEY: "nonsense-value" }],
    ["the wrong kind of Apple key", { ...apple, APNS_PRIVATE_KEY: googleKey }],
    ["a Firebase account that isn't JSON", { FCM_SERVICE_ACCOUNT: "nonsense-value" }],
    ["a Firebase account with a missing part", { FCM_SERVICE_ACCOUNT: JSON.stringify({ ...google, private_key: undefined }) }],
  ])("rejects %s, without printing it", (_, overrides) => {
    const error = errorFrom(validEnv(overrides)) as Error;

    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toMatch(/^Missing or invalid settings: (APNS_\w+|FCM_SERVICE_ACCOUNT)$/);
  });

  test("reads the admins' emails in small letters, and refuses one that isn't an email", () => {
    expect(loadConfig(validEnv({ ADMIN_EMAILS: "Ana@Example.com, ben@example.com" })).adminEmails).toEqual(["ana@example.com", "ben@example.com"]);
    expect((errorFrom(validEnv({ ADMIN_EMAILS: "ana" })) as Error).message).toBe("Missing or invalid settings: ADMIN_EMAILS");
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

  test("rejects a missing or wrong-looking Resend key without printing it", () => {
    const wrong = "sk_not_a_resend_key";

    for (const value of [undefined, wrong]) {
      const error = errorFrom(validEnv({ RESEND_API_KEY: value }));
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toContain("RESEND_API_KEY");
      expect((error as Error).message).not.toContain(wrong);
    }
  });

  test("rejects an EMAIL_FROM with no address in it", () => {
    const error = errorFrom(validEnv({ EMAIL_FROM: "Crossdrive" }));

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("EMAIL_FROM");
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
