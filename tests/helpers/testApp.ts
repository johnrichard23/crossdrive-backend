import { createHash } from "node:crypto";
import { vi } from "vitest";
import { accountRoutes } from "../../src/account/routes.ts";
import { createApp } from "../../src/app.ts";
import { createAuth, inBackground } from "../../src/auth/auth.ts";
import { authRoutes } from "../../src/auth/routes.ts";
import { eventRoutes } from "../../src/events/routes.ts";
import type { Config } from "../../src/config.ts";
import type { SendEmail } from "../../src/email.ts";
import { providerSettings } from "./fakeProviders.ts";
import { makeTestDb } from "./testDb.ts";

export const testConfig: Config = {
  nodeEnv: "test",
  databaseUrl: "postgres://unused",
  authSecret: "test-secret-that-is-at-least-32-characters",
  appOrigin: "http://localhost:3000",
  port: 3000,
  resendApiKey: "re_unused",
  emailFrom: "hello@example.org",
  ...providerSettings,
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

type TestApp = ReturnType<typeof createApp>;

/** Each test app's email work that started in the background and hasn't finished. */
const backgroundOf = new WeakMap<TestApp, Set<Promise<void>>>();

/** Waits for the app's background emails, so a test can check the outbox. */
async function emailsSent(app: TestApp) {
  const background = backgroundOf.get(app) ?? new Set();
  while (background.size > 0) await Promise.all([...background]);
}

/**
 * The whole app on a fresh test database. Emails land in `outbox` instead of
 * being sent; pass `sendEmail` to replace that, for example with one that fails,
 * and `config` to change a setting.
 */
export async function makeTestApp({ sendEmail, config = testConfig }: { sendEmail?: SendEmail; config?: Config } = {}) {
  const db = await makeTestDb();
  const outbox: Parameters<SendEmail>[0][] = [];
  const toOutbox: SendEmail = async (message) => {
    outbox.push(message);
  };
  const background = new Set<Promise<void>>();
  // The server's own background runner (it logs failures), plus a note of what's still running.
  const auth = createAuth(config, db, sendEmail ?? toOutbox, (work) => {
    const running = new Promise<void>((done) => inBackground(() => work().finally(done)));
    background.add(running);
    running.then(() => background.delete(running));
  });
  const app = createApp();
  backgroundOf.set(app, background);
  app.route("/auth", authRoutes(auth, db));
  app.route("/me", accountRoutes(auth, db));
  app.route("/events", eventRoutes(auth, db));
  return { app, db, auth, outbox };
}

/** Sends a JSON POST to the app, the way the iOS app does, and waits for any emails it starts. */
export async function post(
  app: Awaited<ReturnType<typeof makeTestApp>>["app"],
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const response = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  await emailsSent(app);
  return response;
}
