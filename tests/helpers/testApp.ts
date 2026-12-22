import { adminRoutes } from "../../src/admin/routes.ts";
import { adminPages } from "../../src/admin/access.ts";
import { deviceRoutes } from "../../src/push/devices.ts";
import type { Push } from "../../src/push/push.ts";
import type { Fetcher } from "../../src/nations/job.ts";
import { prayerRoutes } from "../../src/prayer/routes.ts";
import { photoLinks, photoRoutes } from "../../src/stories/photos.ts";
import { storyRoutes } from "../../src/stories/routes.ts";
import { pledgeRoutes } from "../../src/giving/routes.ts";
import { ministryRoutes } from "../../src/ministries/routes.ts";
import { homeRoutes } from "../../src/home/routes.ts";
import { tripRoutes } from "../../src/trips/routes.ts";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { accountRoutes } from "../../src/account/routes.ts";
import { createApp } from "../../src/app.ts";
import { createAuth, inBackground, type RunInBackground } from "../../src/auth/auth.ts";
import { authRoutes } from "../../src/auth/routes.ts";
import { eventRoutes } from "../../src/events/routes.ts";
import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";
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
  adminEmails: ["admin@example.com"],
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
export async function emailsSent(app: TestApp) {
  const background = backgroundOf.get(app) ?? new Set();
  while (background.size > 0) await Promise.all([...background]);
}

/**
 * The whole app on a fresh test database. Emails land in `outbox` instead of
 * being sent; pass `sendEmail` to replace that, for example with one that fails,
 * `config` to change a setting, and `db` to use a real Postgres instead.
 */
export async function makeTestApp({
  sendEmail,
  config = testConfig,
  db: givenDb,
  joshuaFetcher,
  push = {},
}: { sendEmail?: SendEmail; config?: Config; db?: Db; joshuaFetcher?: Fetcher; push?: Push } = {}) {
  const db = givenDb ?? (await makeTestDb());
  const outbox: Parameters<SendEmail>[0][] = [];
  const toOutbox: SendEmail = async (message) => {
    outbox.push(message);
  };
  const background = new Set<Promise<void>>();
  // The server's own background runner (it logs failures), plus a note of what's still running.
  const runInBackground: RunInBackground = (work) => {
    const running = new Promise<void>((done) => inBackground(() => work().finally(done)));
    background.add(running);
    running.then(() => background.delete(running));
  };
  const auth = createAuth(config, db, sendEmail ?? toOutbox, runInBackground);
  const app = createApp();
  backgroundOf.set(app, background);
  const links = photoLinks(config);
  app.route("/auth", authRoutes(auth, db, config.adminEmails));
  app.route("/me", accountRoutes(auth, db));
  app.route("/me", tripRoutes(auth, db, links));
  app.route("/me", deviceRoutes(auth, db));
  app.route("/events", eventRoutes(auth, db, links));
  app.route("/home", homeRoutes(auth, db, links));
  app.route("/ministries", ministryRoutes(auth, db, links));
  app.route("/pledges", pledgeRoutes(auth, db));
  app.route("/stories", storyRoutes(db, links));
  app.route("/photos", photoRoutes(db, links));
  const prayer = prayerRoutes(auth, db);
  app.route("/prayer", prayer.feed);
  app.route("/prayers", prayer.prayers);
  app.route("/admin", adminPages(auth, db, config, sendEmail ?? toOutbox, runInBackground));
  app.route("/admin", adminRoutes(db, config, push, joshuaFetcher));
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

export const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };
export const ben = { name: "Ben", email: "ben@example.com", password: "another-test-password", hasAgreed: true };

/** Signs a person up, confirms the email, signs in, and returns their token and id. */
export async function signedIn({ app, db }: Awaited<ReturnType<typeof makeTestApp>>, person = ana) {
  await post(app, "/auth/sign-up", person);
  await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.email, person.email));
  const response = await post(app, "/auth/sign-in", { email: person.email, password: person.password });
  const { accessToken, user } = (await response.json()) as { accessToken: string; user: { id: string } };
  return { token: accessToken, id: user.id };
}
