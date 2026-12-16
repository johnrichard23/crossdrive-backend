import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeBreachCheck, makeTestApp, post } from "./helpers/testApp.ts";

const tooMany = { message: "Too many tries. Try again later." };
const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };

/** A wrong sign-in for a different person each time, so only the IP limit counts. */
const wrongSignIn = (n: number) => ({ email: `person${n}@example.com`, password: "not-the-password" });

/** The proxy in front of the server adds the caller's IP at the right of X-Forwarded-For. */
const from = (forwardedFor: string) => ({ "X-Forwarded-For": forwardedFor });

beforeEach(() => {
  fakeBreachCheck();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// These tests make 30+ sign-ins, each with the deliberately slow password hash.
const slow = { timeout: 30_000 };

describe("per-IP limits", slow, () => {
  test("sign-in: 30 tries a minute from one IP, then 429 with Retry-After", async () => {
    const { app } = await makeTestApp();

    for (let i = 0; i < 30; i++) {
      expect((await post(app, "/auth/sign-in", wrongSignIn(i), from("203.0.113.7"))).status).toBe(401);
    }
    const blocked = await post(app, "/auth/sign-in", wrongSignIn(30), from("203.0.113.7"));

    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual(tooMany);
    const retryAfter = Number(blocked.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  test("sign-in: another IP still gets through", async () => {
    const { app } = await makeTestApp();
    for (let i = 0; i < 31; i++) await post(app, "/auth/sign-in", wrongSignIn(i), from("203.0.113.7"));

    const other = await post(app, "/auth/sign-in", wrongSignIn(99), from("198.51.100.2"));

    expect(other.status).toBe(401);
  });

  test("sign-in: a made-up IP on the left of X-Forwarded-For doesn't reset the count", async () => {
    const { app } = await makeTestApp();

    for (let i = 0; i < 30; i++) {
      await post(app, "/auth/sign-in", wrongSignIn(i), from(`10.0.0.${i}, 203.0.113.7`));
    }
    const blocked = await post(app, "/auth/sign-in", wrongSignIn(30), from("10.0.0.99, 203.0.113.7"));

    expect(blocked.status).toBe(429);
  });

  test("sign-up: a crowd on one Wi-Fi gets through, up to 30 a minute", async () => {
    const { app } = await makeTestApp();
    const signUp = (n: number) =>
      post(app, "/auth/sign-up", { ...ana, email: `ana${n}@example.com` }, from("203.0.113.7"));

    for (let i = 0; i < 30; i++) expect((await signUp(i)).status).toBe(200);
    const blocked = await signUp(30);

    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual(tooMany);
  });
});

describe("per-account limit on sign-in", slow, () => {
  /** Signs Ana up and marks her email confirmed. */
  async function withAna() {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);
    await testApp.db.execute(sql`update "user" set email_verified = true`);
    return testApp;
  }
  const guess = { email: ana.email, password: "a-wrong-guess" };
  const right = { email: ana.email, password: ana.password };

  test("10 wrong passwords in an hour, even from 10 IPs: the next try is 429, right password or not", async () => {
    const { app } = await withAna();
    for (let i = 0; i < 10; i++) {
      expect((await post(app, "/auth/sign-in", guess, from(`198.51.100.${i}`))).status).toBe(401);
    }

    const blocked = await post(app, "/auth/sign-in", right, from("198.51.100.200"));

    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual(tooMany);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(60);
  });

  test("a successful sign-in starts the count again", async () => {
    const { app } = await withAna();
    for (let i = 0; i < 9; i++) await post(app, "/auth/sign-in", guess, from(`198.51.100.${i}`));
    expect((await post(app, "/auth/sign-in", right, from("198.51.100.50"))).status).toBe(200);

    const replies = [];
    for (let i = 0; i < 2; i++) replies.push((await post(app, "/auth/sign-in", guess, from("198.51.100.60"))).status);

    expect(replies).toEqual([401, 401]);
  });

  test("an email with no account is limited the same way, so the limit reveals nothing", async () => {
    const { app } = await makeTestApp();
    const nobody = { email: "nobody@example.com", password: "a-wrong-guess" };
    for (let i = 0; i < 10; i++) await post(app, "/auth/sign-in", nobody, from(`198.51.100.${i}`));

    expect((await post(app, "/auth/sign-in", nobody, from("198.51.100.200"))).status).toBe(429);
  });
});
