import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { facebookAccessToken, fakeProviders, identityToken } from "./helpers/fakeProviders.ts";
import * as schema from "../src/db/schema.ts";
import { hashedKey } from "../src/auth/throttle.ts";
import { makeTestApp, post, testConfig } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

// One message for "confirm your new account" and "this email has an account":
// two would tell a stranger which emails have accounts.
const checkEmailOrSignIn = "Check your email for a link from us, or sign in the way you did before.";

const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };

const signInSocial = (app: TestApp["app"], provider: string, idToken: Record<string, unknown>) =>
  post(app, "/auth/sign-in/social", { provider, idToken });

const usersIn = ({ db }: TestApp) =>
  db.select({ id: schema.user.id, email: schema.user.email, emailVerified: schema.user.emailVerified }).from(schema.user);

beforeEach(() => fakeProviders());
afterEach(() => vi.unstubAllGlobals());

describe("Sign in with Apple", () => {
  const apple = (claims = {}, options = {}) =>
    identityToken("apple", { email: "ana@example.com", email_verified: "true", nonce: "n1", ...claims }, options);

  test("a valid token signs a new person in, with the app's reply shape", async () => {
    const testApp = await makeTestApp();

    const response = await signInSocial(testApp.app, "apple", { token: await apple(), nonce: "n1" });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      accessToken: expect.any(String),
      refreshToken: body.accessToken,
      expiresIn: 60 * 60 * 24 * 7,
      user: { id: expect.any(String), name: "" },
    });
    expect(await usersIn(testApp)).toEqual([expect.objectContaining({ email: "ana@example.com", emailVerified: true })]);
  });

  test("accepts tokens for the debug build's bundle id too", async () => {
    const { app } = await makeTestApp();

    const response = await signInSocial(app, "apple", { token: await apple({ aud: "org.crossdrive.test.debug" }), nonce: "n1" });

    expect(response.status).toBe(200);
  });

  test("the session it gives works for refresh", async () => {
    const { app } = await makeTestApp();
    const { refreshToken } = await (await signInSocial(app, "apple", { token: await apple(), nonce: "n1" })).json();

    const response = await post(app, "/auth/refresh", { refreshToken });

    expect(response.status).toBe(200);
  });

  test.each([
    ["a forged signature", {}, { forged: true }],
    ["another app's token", { aud: "com.someone.else" }, {}],
    ["an expired token", { iat: 1_700_000_000, exp: 1_700_000_600 }, {}],
    ["a token from another issuer", { iss: "https://evil.example.com" }, {}],
  ])("%s is refused and creates nobody", async (_, claims, options) => {
    const testApp = await makeTestApp();

    const response = await signInSocial(testApp.app, "apple", { token: await apple(claims, options), nonce: "n1" });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: "We couldn't sign you in with that account. Try again." });
    expect(await usersIn(testApp)).toEqual([]);
  });

  test("a nonce that doesn't match the token is refused", async () => {
    const { app } = await makeTestApp();

    const response = await signInSocial(app, "apple", { token: await apple(), nonce: "another-nonce" });

    expect(response.status).toBe(401);
  });

  test("the same token can't sign in twice", async () => {
    const { app } = await makeTestApp();
    const token = await apple();
    await signInSocial(app, "apple", { token, nonce: "n1" });

    const replay = await signInSocial(app, "apple", { token, nonce: "n1" });

    expect(replay.status).toBe(401);
  });

  test("joins the existing account when both emails are confirmed", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);
    await testApp.db.execute(sql`update "user" set email_verified = true`);
    const [existing] = await usersIn(testApp);

    const response = await signInSocial(testApp.app, "apple", { token: await apple(), nonce: "n1" });

    expect(response.status).toBe(200);
    expect((await response.json()).user.id).toBe(existing?.id);
    expect(await usersIn(testApp)).toHaveLength(1);
  });

  test("doesn't join an account whose email was never confirmed", async () => {
    // Someone may have signed up with Ana's email to wait for her (pre-hijacking).
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);

    const response = await signInSocial(testApp.app, "apple", { token: await apple(), nonce: "n1" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: checkEmailOrSignIn });
  });
});

describe("Sign in with Facebook", () => {
  const facebook = (claims = {}) =>
    identityToken("facebook", { email: "ana@example.com", name: "Ana Santos", nonce: "n1", ...claims });

  test("a new person must confirm the email first: no session, a confirm link instead", async () => {
    const testApp = await makeTestApp();

    const response = await signInSocial(testApp.app, "facebook", { token: await facebook(), nonce: "n1" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: checkEmailOrSignIn });
    expect(testApp.outbox).toEqual([expect.objectContaining({ to: "ana@example.com", subject: "Confirm your email" })]);
    expect(await testApp.db.select().from(schema.session)).toEqual([]);
  });

  test("after the link is tapped, Facebook signs the person in", async () => {
    const testApp = await makeTestApp();
    await signInSocial(testApp.app, "facebook", { token: await facebook(), nonce: "n1" });
    const link = new URL(testApp.outbox[0]?.text.match(/https?:\/\/\S+/)?.[0] ?? "");
    await testApp.app.request(`${link.pathname}${link.search}`);

    const response = await signInSocial(testApp.app, "facebook", { token: await facebook(), nonce: "n1" });

    expect(response.status).toBe(200);
    expect((await response.json()).user.name).toBe("Ana Santos");
  });

  test("never joins an existing account, even a confirmed one", async () => {
    const testApp = await makeTestApp();
    await post(testApp.app, "/auth/sign-up", ana);
    await testApp.db.execute(sql`update "user" set email_verified = true`);

    const response = await signInSocial(testApp.app, "facebook", { token: await facebook(), nonce: "n1" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: checkEmailOrSignIn });
    expect(await testApp.db.select().from(schema.account).where(eq(schema.account.providerId, "facebook"))).toEqual([]);
  });

  test("a classic access token is checked with Facebook and must belong to our app", async () => {
    const { app } = await makeTestApp();
    const othersToken = facebookAccessToken({ id: "fb-9", email: "ana@example.com", name: "Ana" }, "another-app");

    const response = await signInSocial(app, "facebook", { token: othersToken, accessToken: othersToken });

    expect(response.status).toBe(401);
  });

  test("a classic access token for our app reaches the confirm-email step", async () => {
    const testApp = await makeTestApp();
    const token = facebookAccessToken({ id: "fb-9", email: "ana@example.com", name: "Ana" });

    const response = await signInSocial(testApp.app, "facebook", { token, accessToken: token });

    expect(response.status).toBe(400);
    expect(testApp.outbox).toHaveLength(1);
  });

  test("an account with no email gets told to sign up with email", async () => {
    const { app } = await makeTestApp();

    const response = await signInSocial(app, "facebook", { token: await facebook({ email: undefined }), nonce: "n1" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "That account didn't share an email. Sign up with your email instead." });
  });
});

describe("Sign in with Google", () => {
  test("a valid token with a confirmed email signs in", async () => {
    const { app } = await makeTestApp();
    const token = await identityToken("google", { email: "ana@example.com", email_verified: true, name: "Ana" });

    const response = await signInSocial(app, "google", { token });

    expect(response.status).toBe(200);
  });
});

describe("Social sign-in requests", () => {
  test("a provider without settings isn't available", async () => {
    const { app } = await makeTestApp({ config: { ...testConfig, appleBundleIds: [] } });

    const response = await signInSocial(app, "apple", { token: await identityToken("apple"), nonce: "n1" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "This sign-in option isn't available yet." });
  });

  test.each([
    ["an unknown provider", { provider: "github", idToken: { token: "t" } }],
    ["no token", { provider: "apple", idToken: {} }],
    ["no idToken at all", { provider: "apple" }],
  ])("%s is a 400", async (_, body) => {
    const { app } = await makeTestApp();

    const response = await post(app, "/auth/sign-in/social", body);

    expect(response.status).toBe(400);
  });
});

describe("An unproven Facebook link (pre-hijacking)", () => {
  // Someone signs in with a Facebook account that shows Ana's email. Nobody has
  // proved the email yet, so the account waits unconfirmed, linked to Facebook.
  const strangersFacebook = () =>
    identityToken("facebook", { email: "ana@example.com", name: "Not Ana", sub: "fb-stranger", nonce: "n1" });

  const firstLink = (testApp: TestApp) => new URL(testApp.outbox.at(-1)?.text.match(/https?:\/\/\S+/)?.[0] ?? "");

  async function resetPassword(testApp: TestApp) {
    testApp.outbox.length = 0;
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    const token = firstLink(testApp).searchParams.get("token") ?? "";
    const response = await testApp.app.request("/auth/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, password: "a-brand-new-password" }).toString(),
    });
    expect(response.status).toBe(200);
  }

  test("is dropped when Ana signs up with a password and confirms by link", async () => {
    const testApp = await makeTestApp();
    await signInSocial(testApp.app, "facebook", { token: await strangersFacebook(), nonce: "n1" });
    await post(testApp.app, "/auth/sign-up", ana);
    const link = firstLink(testApp);
    await testApp.app.request(`${link.pathname}${link.search}`);

    const response = await signInSocial(testApp.app, "facebook", { token: await strangersFacebook(), nonce: "n1" });

    expect(response.status).toBe(400);
    expect(await testApp.db.select().from(schema.account).where(eq(schema.account.providerId, "facebook"))).toEqual([]);
  });

  test("is dropped when Ana resets the password from her inbox", async () => {
    const testApp = await makeTestApp();
    await signInSocial(testApp.app, "facebook", { token: await strangersFacebook(), nonce: "n1" });
    await resetPassword(testApp);

    const response = await signInSocial(testApp.app, "facebook", { token: await strangersFacebook(), nonce: "n1" });

    expect(response.status).toBe(400);
  });

  test("a Facebook link Ana proved herself stays after she resets her password", async () => {
    const testApp = await makeTestApp();
    const anasFacebook = () => identityToken("facebook", { email: "ana@example.com", name: "Ana", nonce: "n1" });
    await signInSocial(testApp.app, "facebook", { token: await anasFacebook(), nonce: "n1" });
    const link = firstLink(testApp);
    await testApp.app.request(`${link.pathname}${link.search}`);
    await resetPassword(testApp);

    const response = await signInSocial(testApp.app, "facebook", { token: await anasFacebook(), nonce: "n1" });

    expect(response.status).toBe(200);
  });
});

describe("Replayed and stale identity tokens", () => {
  const now = () => Math.floor(Date.now() / 1000);

  test("a token issued over an hour ago is refused, even if it hasn't expired", async () => {
    // Facebook's own check has no age limit; ours keeps the one-time memory long enough.
    const { app } = await makeTestApp();
    const old = await identityToken("facebook", { email: "ana@example.com", iat: now() - 2 * 60 * 60, exp: now() + 5 * 60 * 60, nonce: "n1" });

    const response = await signInSocial(app, "facebook", { token: old, nonce: "n1" });

    expect(response.status).toBe(401);
  });

  test("a sign-in that failed for a passing reason can be retried with the same token", async () => {
    const { app } = await makeTestApp();
    const token = await identityToken("apple", { email: "ana@example.com", email_verified: "true", nonce: "n1" });
    vi.stubGlobal("fetch", async () => {
      throw new Error("Apple's key page timed out");
    });
    await signInSocial(app, "apple", { token, nonce: "n1" });
    fakeProviders();

    const retry = await signInSocial(app, "apple", { token, nonce: "n1" });

    expect(retry.status).toBe(200);
  });

  test("a replayed token's new session is ended at once", async () => {
    const testApp = await makeTestApp();
    const token = await identityToken("apple", { email: "ana@example.com", email_verified: "true", nonce: "n1" });
    await signInSocial(testApp.app, "apple", { token, nonce: "n1" });

    await signInSocial(testApp.app, "apple", { token, nonce: "n1" });

    expect(await testApp.db.select().from(schema.session)).toHaveLength(1);
  });

  test("made-up tokens leave nothing in the database", async () => {
    const testApp = await makeTestApp();

    const response = await signInSocial(testApp.app, "apple", { token: "made.up.token", nonce: "n1" });

    expect(response.status).toBe(401);
    expect(await testApp.db.select().from(schema.throttle)).toEqual([]);
  });

  test("the replay key keeps the token's exact letters", () => {
    expect(hashedKey("identity-token", "AbC")).not.toBe(hashedKey("identity-token", "abc"));
  });
});

describe("Unexpected social sign-in errors", () => {
  test("a link failure that isn't the person's to fix is a 500, not 'sign in the way you did before'", async () => {
    const testApp = await makeTestApp();
    vi.spyOn(testApp.auth, "handler").mockResolvedValue(
      Response.json({ code: "OAUTH_LINK_ERROR", message: "unable to link account" }, { status: 401 }),
    );

    const response = await signInSocial(testApp.app, "apple", { token: await identityToken("apple"), nonce: "n1" });

    expect(response.status).toBe(500);
  });
});
