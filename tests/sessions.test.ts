import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBreachCheck, makeTestApp, post } from "./helpers/testApp.ts";

const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };
const sevenDays = 7 * 24 * 60 * 60;
const wrongCredentials = { message: "That email and password don't match." };

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;
type Tokens = { accessToken: string; refreshToken: string; expiresIn: number; user: { id: string; name: string } };

/** Signs Ana up and marks her email confirmed, as if she tapped the link. */
async function verifiedAna({ app, db }: TestApp) {
  await post(app, "/auth/sign-up", ana);
  await db.execute(sql`update "user" set email_verified = true`);
}

async function signIn(testApp: TestApp): Promise<Tokens> {
  const response = await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password });
  return (await response.json()) as Tokens;
}

beforeEach(() => {
  fakeBreachCheck();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /auth/sign-in", () => {
  test("a confirmed account: tokens that last 7 days, and the user", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);

    const response = await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Tokens;
    expect(body).toEqual({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
      expiresIn: sevenDays,
      user: { id: expect.any(String), name: "Ana" },
    });
    expect(body.accessToken.length).toBeGreaterThan(20);
  });

  test("the email is matched without caring about capitals or spaces", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);

    const response = await post(testApp.app, "/auth/sign-in", { email: " ANA@Example.com ", password: ana.password });

    expect(response.status).toBe(200);
  });

  test("a wrong password and an unknown email get the same 401", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);

    const wrongPassword = await post(testApp.app, "/auth/sign-in", { email: ana.email, password: "not-her-password" });
    const unknownEmail = await post(testApp.app, "/auth/sign-in", { email: "nobody@example.com", password: ana.password });

    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual(wrongCredentials);
    expect(unknownEmail.status).toBe(401);
    expect(await unknownEmail.json()).toEqual(wrongCredentials);
  });

  test("an email not yet confirmed: 403, and no session is made", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);

    const response = await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ message: "Confirm your email first. Check your inbox for the link." });
    const sessions = await testApp.db.execute(sql`select count(*)::int as n from session`);
    expect(sessions).toMatchObject({ rows: [{ n: 0 }] });
  });

  test("an unconfirmed account with the wrong password gets the plain 401", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);

    const response = await post(testApp.app, "/auth/sign-in", { email: ana.email, password: "not-her-password" });

    expect(response.status).toBe(401);
  });

  test("missing fields: 400 with a message", async () => {
    const { app } = await makeTestApp();

    const response = await post(app, "/auth/sign-in", { email: ana.email });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Enter your password." });
  });
});

test("sessions don't store the IP address", async () => {
  const testApp = await makeTestApp();
  await verifiedAna(testApp);

  await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password }, { "X-Forwarded-For": "203.0.113.7" });

  const sessions = await testApp.db.execute(sql`select ip_address from session`);
  expect(sessions).toMatchObject({ rows: [{ ip_address: null }] });
});

describe("POST /auth/refresh", () => {
  test("a live session: the same shape again, still 7 days", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);
    const tokens = await signIn(testApp);

    const response = await post(testApp.app, "/auth/refresh", { refreshToken: tokens.refreshToken });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
      expiresIn: expect.closeTo(sevenDays, -1),
      user: { id: tokens.user.id, name: "Ana" },
    });
  });

  test("a session in use is pushed forward again", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);
    const tokens = await signIn(testApp);
    // Pretend the session was made 6 days 23 hours ago: one hour left.
    await testApp.db.execute(
      sql`update session set expires_at = now() + interval '1 hour', updated_at = now() - interval '6 days 23 hours'`,
    );

    const response = await post(testApp.app, "/auth/refresh", { refreshToken: tokens.refreshToken });

    expect(response.status).toBe(200);
    expect(((await response.json()) as Tokens).expiresIn).toBeGreaterThan(sevenDays - 60);
  });

  test("an expired session: 401", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);
    const tokens = await signIn(testApp);
    await testApp.db.execute(sql`update session set expires_at = now() - interval '1 minute'`);

    const response = await post(testApp.app, "/auth/refresh", { refreshToken: tokens.refreshToken });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: "Sign in again." });
  });

  test("a made-up token: 401", async () => {
    const { app } = await makeTestApp();

    const response = await post(app, "/auth/refresh", { refreshToken: "made-up.token" });

    expect(response.status).toBe(401);
  });

  test("no token: 400", async () => {
    const { app } = await makeTestApp();

    const response = await post(app, "/auth/refresh", {});

    expect(response.status).toBe(400);
  });
});

describe("POST /auth/sign-out", () => {
  test("ends the session at once: the token stops working", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);
    const tokens = await signIn(testApp);

    const response = await testApp.app.request("/auth/sign-out", {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });

    expect(response.status).toBe(200);
    const sessions = await testApp.db.execute(sql`select count(*)::int as n from session`);
    expect(sessions).toMatchObject({ rows: [{ n: 0 }] });
    const refresh = await post(testApp.app, "/auth/refresh", { refreshToken: tokens.refreshToken });
    expect(refresh.status).toBe(401);
  });

  test("signing out one phone leaves the other signed in", async () => {
    const testApp = await makeTestApp();
    await verifiedAna(testApp);
    const phone = await signIn(testApp);
    const tablet = await signIn(testApp);

    await testApp.app.request("/auth/sign-out", {
      method: "POST",
      headers: { Authorization: `Bearer ${phone.accessToken}` },
    });

    const refresh = await post(testApp.app, "/auth/refresh", { refreshToken: tablet.refreshToken });
    expect(refresh.status).toBe(200);
  });

  test("without a token: still 200, nothing to do", async () => {
    const { app } = await makeTestApp();

    const response = await app.request("/auth/sign-out", { method: "POST" });

    expect(response.status).toBe(200);
  });
});
