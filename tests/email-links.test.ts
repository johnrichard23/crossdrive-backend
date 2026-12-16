import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBreachCheck, makeTestApp, post } from "./helpers/testApp.ts";

const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };
const newPassword = "a-brand-new-password";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

/** Signs Ana up, marks her email confirmed and empties the outbox. */
async function withAna(confirmed = true) {
  const testApp = await makeTestApp();
  await post(testApp.app, "/auth/sign-up", ana);
  if (confirmed) await testApp.db.execute(sql`update "user" set email_verified = true`);
  testApp.outbox.length = 0;
  return testApp;
}

/** The first link in the newest email. */
function lastLink({ outbox }: TestApp) {
  return outbox.at(-1)?.text.match(/https?:\/\/\S+/)?.[0] ?? "";
}

const signIn = (app: TestApp["app"], password: string) =>
  post(app, "/auth/sign-in", { email: ana.email, password });

/** Sends the reset form the way a browser does. */
const submitReset = (app: TestApp["app"], token: string, password: string) =>
  app.request("/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, password }).toString(),
  });

async function expectPage(response: Response, status: number, heading: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const html = await response.text();
  expect(html).toContain(`<h1>${heading}</h1>`);
  expect(html).not.toContain("<script");
  return html;
}

beforeEach(() => {
  fakeBreachCheck(["password123"]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /auth/forgot-password", () => {
  test("an account: {} and an email with a reset link", async () => {
    const testApp = await withAna();

    const response = await post(testApp.app, "/auth/forgot-password", { email: ana.email });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(testApp.outbox).toEqual([expect.objectContaining({ to: ana.email, subject: "Reset your password" })]);
    expect(lastLink(testApp)).toMatch(/^http:\/\/localhost:3000\/auth\/reset-password\?token=/);
  });

  test("no account: the same {} and no email", async () => {
    const { app, outbox } = await makeTestApp();

    const response = await post(app, "/auth/forgot-password", { email: "nobody@example.com" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(outbox).toEqual([]);
  });

  test("a bad email: 400 with a message", async () => {
    const { app } = await makeTestApp();

    const response = await post(app, "/auth/forgot-password", { email: "ana-at-example" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Enter a valid email address." });
  });

  test("at most 3 reset emails an hour to one person, and no unsent links kept", async () => {
    const testApp = await withAna();

    for (let i = 0; i < 5; i++) {
      expect((await post(testApp.app, "/auth/forgot-password", { email: ana.email })).status).toBe(200);
    }

    expect(testApp.outbox).toHaveLength(3);
    const links = await testApp.db.execute(sql`select count(*)::int as n from verification where identifier like 'reset-password:%'`);
    expect(links).toMatchObject({ rows: [{ n: 3 }] });
  });
});

describe("the reply never tells whether the email has an account", () => {
  // A reply that waits for the email is slower only for real accounts.
  test.each(["/auth/forgot-password", "/auth/send-verification"])(
    "%s answers without waiting for the email",
    async (path) => {
      const never = new Promise<void>(() => {});
      const { app, db } = await makeTestApp({ sendEmail: () => never });
      await app.request("/auth/sign-up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ana),
      });
      if (path === "/auth/forgot-password") await db.execute(sql`update "user" set email_verified = true`);

      const response = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: ana.email }),
      });

      expect(response.status).toBe(200);
    },
    5_000,
  );

  test.each(["/auth/forgot-password", "/auth/send-verification"])(
    "%s: a failing email service still gets {}, and the address stays out of the logs",
    async (path) => {
      const printed: unknown[] = [];
      vi.spyOn(console, "error").mockImplementation((...args) => printed.push(...args));
      vi.spyOn(console, "warn").mockImplementation((...args) => printed.push(...args));
      const failing = await makeTestApp({
        sendEmail: async () => {
          throw new Error("Resend refused the email (500)");
        },
      });
      await post(failing.app, "/auth/sign-up", ana);
      if (path === "/auth/forgot-password") await failing.db.execute(sql`update "user" set email_verified = true`);

      const response = await post(failing.app, path, { email: ana.email });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
      expect(printed.join(" ")).not.toContain(ana.email);
      vi.restoreAllMocks();
    },
  );
});

describe("the reset link", () => {
  test("opens a form to choose a new password, without using up the link", async () => {
    const testApp = await withAna();
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });

    const first = await testApp.app.request(lastLink(testApp));
    const again = await testApp.app.request(lastLink(testApp));

    const html = await expectPage(first, 200, "Choose a new password");
    expect(html).toContain('type="password"');
    await expectPage(again, 200, "Choose a new password");
  });

  test("saving: the new password works, the old one doesn't, other phones are signed out", async () => {
    const testApp = await withAna();
    const phone = (await (await signIn(testApp.app, ana.password)).json()) as { refreshToken: string };
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = new URL(lastLink(testApp)).searchParams.get("token") ?? "";

    const response = await submitReset(testApp.app, token, newPassword);

    await expectPage(response, 200, "Password changed");
    expect((await signIn(testApp.app, ana.password)).status).toBe(401);
    expect((await signIn(testApp.app, newPassword)).status).toBe(200);
    expect((await post(testApp.app, "/auth/refresh", { refreshToken: phone.refreshToken })).status).toBe(401);
  });

  test("a used link: 'This link has expired', and the password stays the same", async () => {
    const testApp = await withAna();
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = new URL(lastLink(testApp)).searchParams.get("token") ?? "";
    await submitReset(testApp.app, token, newPassword);

    const reopened = await testApp.app.request(lastLink(testApp));
    const resent = await submitReset(testApp.app, token, "yet-another-password");

    await expectPage(reopened, 400, "This link has expired");
    await expectPage(resent, 400, "This link has expired");
    expect((await signIn(testApp.app, newPassword)).status).toBe(200);
  });

  test("a made-up link: 'This link has expired'", async () => {
    const { app } = await makeTestApp();

    const response = await app.request("/auth/reset-password?token=made-up");

    await expectPage(response, 400, "This link has expired");
  });

  test.each([
    ["too short", "short", "Use at least 8 characters."],
    ["leaked", "password123", "This password has appeared in a data leak. Choose a different one."],
  ])("a %s password: the form again with a message, and the link still works", async (_, password, message) => {
    const testApp = await withAna();
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = new URL(lastLink(testApp)).searchParams.get("token") ?? "";

    const html = await expectPage(await submitReset(testApp.app, token, password), 400, "Choose a new password");

    expect(html).toContain(message);
    await expectPage(await submitReset(testApp.app, token, newPassword), 200, "Password changed");
  });

  test("the token in the address can't inject HTML", async () => {
    const testApp = await withAna();
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = new URL(lastLink(testApp)).searchParams.get("token") ?? "";

    const response = await submitReset(testApp.app, `${token}"><img src=x>`, "short");

    expect(await response.text()).not.toContain("<img");
  });

  test("resetting confirms an email that was never confirmed: the link proves the inbox", async () => {
    const testApp = await withAna(false);
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = new URL(lastLink(testApp)).searchParams.get("token") ?? "";

    await submitReset(testApp.app, token, newPassword);

    expect((await signIn(testApp.app, newPassword)).status).toBe(200);
  });

  test("resetting the password clears the 'too many wrong passwords' lock", async () => {
    const testApp = await withAna();
    for (let i = 0; i < 10; i++) await signIn(testApp.app, "a-wrong-guess");
    expect((await signIn(testApp.app, ana.password)).status).toBe(429);
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = new URL(lastLink(testApp)).searchParams.get("token") ?? "";

    await submitReset(testApp.app, token, newPassword);

    expect((await signIn(testApp.app, newPassword)).status).toBe(200);
  }, 30_000);
});

describe("POST /auth/send-verification", () => {
  test("not confirmed yet: {} and a confirm link that works", async () => {
    const testApp = await withAna(false);

    const response = await post(testApp.app, "/auth/send-verification", { email: ana.email });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(testApp.outbox).toEqual([expect.objectContaining({ to: ana.email, subject: "Confirm your email" })]);
    await expectPage(await testApp.app.request(lastLink(testApp)), 200, "Email confirmed");
    const users = await testApp.db.execute(sql`select email_verified from "user"`);
    expect(users).toMatchObject({ rows: [{ email_verified: true }] });
  });

  test.each([
    ["already confirmed", true, ana.email],
    ["no account", true, "nobody@example.com"],
  ])("%s: the same {} and no email", async (_, confirmed, email) => {
    const testApp = await withAna(confirmed);

    const response = await post(testApp.app, "/auth/send-verification", { email });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(testApp.outbox).toEqual([]);
  });

  test("at most 3 confirm emails an hour, counting the one sent at sign-up", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);

    for (let i = 0; i < 4; i++) await post(testApp.app, "/auth/send-verification", { email: ana.email });

    expect(testApp.outbox).toHaveLength(3);
  });
});

describe("too many tries on a link page", () => {
  test("opening links too fast from one IP: the 'Too many tries' page with Retry-After", async () => {
    const { app } = await makeTestApp();

    let response = await app.request("/auth/verify-email?token=made-up");
    for (let i = 0; i < 120 && response.status !== 429; i++) {
      response = await app.request("/auth/verify-email?token=made-up");
    }

    await expectPage(response, 429, "Too many tries");
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
  }, 30_000);
});

describe("the confirm link", () => {
  test("confirms the email and says so", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);

    const response = await testApp.app.request(lastLink(testApp));

    const html = await expectPage(response, 200, "Email confirmed");
    expect(html).toContain("Go back to the Crossdrive app");
    expect((await signIn(testApp.app, ana.password)).status).toBe(200);
  });

  test("a broken or made-up link: 'This link has expired', nothing confirmed", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);

    const response = await testApp.app.request("/auth/verify-email?token=made-up");

    await expectPage(response, 400, "This link has expired");
    const users = await testApp.db.execute(sql`select email_verified from "user"`);
    expect(users).toMatchObject({ rows: [{ email_verified: false }] });
  });
});
