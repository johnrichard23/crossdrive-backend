import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBreachCheck, makeTestApp, post } from "./helpers/testApp.ts";

const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };

beforeEach(() => {
  fakeBreachCheck(["password123"]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /auth/sign-up", () => {
  test("a new email: makes the account, records the agreement, sends a confirm link", async () => {
    const { app, db, outbox } = await makeTestApp();

    const response = await post(app, "/auth/sign-up", ana);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ verificationRequired: true });
    const users = await db.execute(sql`select email, email_verified, agreed_at from "user"`);
    expect(users).toMatchObject({
      rows: [{ email: "ana@example.com", email_verified: false, agreed_at: expect.stringMatching(/^\d{4}-/) }],
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ to: "ana@example.com", subject: "Confirm your email" });
    expect(outbox[0]?.text).toContain("/auth/internal/verify-email?token=");
  });

  test("an email that already has an account: same reply, the owner gets a note", async () => {
    const { app, db, outbox } = await makeTestApp();
    await post(app, "/auth/sign-up", ana);
    await db.execute(sql`update "user" set email_verified = true`);
    outbox.length = 0;
    const printed = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn")];

    const response = await post(app, "/auth/sign-up", { ...ana, name: "Someone else" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ verificationRequired: true });
    const users = await db.execute(sql`select name from "user"`);
    expect(users).toMatchObject({ rows: [{ name: "Ana" }] });
    expect(outbox).toEqual([
      expect.objectContaining({ to: "ana@example.com", subject: "Someone tried to sign up with your email" }),
    ]);
    // Logs must never hold personal data (security rules).
    const lines = printed.flatMap((spy) => spy.mock.calls.flat().map(String));
    expect(lines.filter((line) => line.includes("ana@example.com"))).toEqual([]);
  });

  test("signing up again before confirming: a fresh confirm link that works", async () => {
    const { app, db, auth, outbox } = await makeTestApp();
    await post(app, "/auth/sign-up", ana);
    outbox.length = 0;

    const response = await post(app, "/auth/sign-up", ana);

    expect(await response.json()).toEqual({ verificationRequired: true });
    expect(outbox).toEqual([expect.objectContaining({ to: "ana@example.com", subject: "Confirm your email" })]);
    const link = outbox[0]?.text.match(/https?:\/\/\S+/)?.[0] ?? "";
    await auth.handler(new Request(link));
    const users = await db.execute(sql`select email_verified from "user"`);
    expect(users).toMatchObject({ rows: [{ email_verified: true }] });
  });

  test("repeat sign-ups send at most one email an hour to the owner", async () => {
    const { app, db, outbox } = await makeTestApp();
    await post(app, "/auth/sign-up", ana);
    await db.execute(sql`update "user" set email_verified = true`);
    outbox.length = 0;

    for (let i = 0; i < 3; i++) {
      expect((await post(app, "/auth/sign-up", ana)).status).toBe(200);
    }

    expect(outbox).toHaveLength(1);
  });

  test("two sign-ups for the same new email at once: both get the usual reply, no email in the logs", async () => {
    const { app, db } = await makeTestApp();
    const printed = ["log", "info", "warn", "error"].map((name) =>
      vi.spyOn(console, name as "log").mockImplementation(() => {}),
    );

    const replies = await Promise.all([post(app, "/auth/sign-up", ana), post(app, "/auth/sign-up", ana)]);

    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ verificationRequired: true });
    }
    const users = await db.execute(sql`select count(*)::int as n from "user"`);
    expect(users).toMatchObject({ rows: [{ n: 1 }] });
    const lines = printed.flatMap((spy) => spy.mock.calls.flat().map((value) => String(value?.stack ?? value)));
    expect(lines.filter((line) => line.includes("ana@example.com"))).toEqual([]);
  });

  test("the same email in different capitals counts as the same account", async () => {
    const { app, db } = await makeTestApp();
    await post(app, "/auth/sign-up", ana);

    await post(app, "/auth/sign-up", { ...ana, email: " ANA@Example.com " });

    const users = await db.execute(sql`select count(*)::int as n from "user"`);
    expect(users).toMatchObject({ rows: [{ n: 1 }] });
  });

  test.each([
    ["not agreed", { ...ana, hasAgreed: false }, "Agree to continue."],
    ["agreement missing", { name: ana.name, email: ana.email, password: ana.password }, "Agree to continue."],
    ["blank name", { ...ana, name: "   " }, "Enter your name."],
    ["bad email", { ...ana, email: "ana-at-example" }, "Enter a valid email address."],
    ["short password", { ...ana, password: "1234567" }, "Use at least 8 characters."],
    ["huge password", { ...ana, password: "x".repeat(129) }, "Use 128 characters or fewer."],
    ["breached password", { ...ana, password: "password123" }, "This password has appeared in a data leak. Choose a different one."],
  ])("%s: 400 with a message, no account, no email", async (_, body, message) => {
    const { app, db, outbox } = await makeTestApp();

    const response = await post(app, "/auth/sign-up", body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message });
    const users = await db.execute(sql`select count(*)::int as n from "user"`);
    expect(users).toMatchObject({ rows: [{ n: 0 }] });
    expect(outbox).toEqual([]);
  });

  test("agreedAt can't be set from the request body", async () => {
    const { app, db } = await makeTestApp();

    await post(app, "/auth/sign-up", { ...ana, agreedAt: "2000-01-01T00:00:00Z" });

    const users = await db.execute(sql`select agreed_at from "user"`);
    // Raw SQL returns timestamps as text: "2026-12-16 06:51:16.019".
    expect(users).toMatchObject({ rows: [{ agreed_at: expect.stringMatching(/^(?!2000-)\d{4}-/) }] });
  });
});
