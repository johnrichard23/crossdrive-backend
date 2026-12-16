import { createHash } from "node:crypto";
import { vi } from "vitest";
import { createApp } from "../../src/app.ts";
import { createAuth } from "../../src/auth/auth.ts";
import { authRoutes } from "../../src/auth/routes.ts";
import type { Config } from "../../src/config.ts";
import type { SendEmail } from "../../src/email.ts";
import { makeTestDb } from "./testDb.ts";

export const testConfig: Config = {
  nodeEnv: "test",
  databaseUrl: "postgres://unused",
  authSecret: "test-secret-that-is-at-least-32-characters",
  appOrigin: "http://localhost:3000",
  port: 3000,
  resendApiKey: "re_unused",
  emailFrom: "hello@example.org",
};

/**
 * Answers the breach check (api.pwnedpasswords.com) without the internet.
 * Passwords in `breached` count as leaked; every other password is clean.
 * Undo with `vi.unstubAllGlobals()`.
 */
export function fakeBreachCheck(breached: string[] = []) {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    const prefix = url.slice(-5);
    const lines = breached
      .map((password) => createHash("sha1").update(password).digest("hex").toUpperCase())
      .filter((hash) => hash.startsWith(prefix))
      .map((hash) => `${hash.slice(5)}:12`);
    return new Response(lines.join("\r\n"));
  });
}

/** The whole app on a fresh test database. Emails land in `outbox` instead of being sent. */
export async function makeTestApp() {
  const db = await makeTestDb();
  const outbox: Parameters<SendEmail>[0][] = [];
  const auth = createAuth(testConfig, db, async (message) => {
    outbox.push(message);
  });
  const app = createApp();
  app.route("/auth", authRoutes(auth, db));
  return { app, db, auth, outbox };
}

/** Sends a JSON POST to the app, the way the iOS app does. */
export function post(
  app: Awaited<ReturnType<typeof makeTestApp>>["app"],
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
