import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, post, signedIn } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

beforeEach(() => fakeBreachCheck());
afterEach(() => vi.unstubAllGlobals());

const release = "com.crossdrivemissions.crossdrive" as const;
const iphone = { token: "ab".repeat(32), platform: "ios", environment: "production", appId: release } as const;
const android = { token: "fcm-token_1:APA91b".padEnd(80, "x"), platform: "android", appId: release };

const call = (testApp: TestApp, method: "POST" | "DELETE", token: string | undefined, body: unknown) =>
  testApp.app.request("/me/devices", {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
const devices = (testApp: TestApp) => testApp.db.select().from(schema.device);

describe("POST /me/devices", () => {
  test("needs a session", async () => {
    const testApp = await makeTestApp();

    expect((await call(testApp, "POST", undefined, iphone)).status).toBe(401);
    expect(await devices(testApp)).toEqual([]);
  });

  test("keeps an iPhone and an Android phone for the person", async () => {
    const testApp = await makeTestApp();
    const session = await signedIn(testApp);

    expect((await call(testApp, "POST", session.token, iphone)).status).toBe(200);
    expect((await call(testApp, "POST", session.token, android)).status).toBe(200);

    expect(await devices(testApp)).toEqual([
      { ...iphone, userId: session.id, sessionId: expect.any(String), updatedAt: expect.any(Date) },
      { ...android, environment: null, userId: session.id, sessionId: expect.any(String), updatedAt: expect.any(Date) },
    ]);
  });

  test("the same phone again is one row, with its newest details", async () => {
    const testApp = await makeTestApp();
    const session = await signedIn(testApp);

    await call(testApp, "POST", session.token, iphone);
    await call(testApp, "POST", session.token, { ...iphone, token: iphone.token.toUpperCase(), environment: "sandbox" });

    expect(await devices(testApp)).toMatchObject([{ token: iphone.token, environment: "sandbox" }]);
  });

  test("a phone belongs to whoever signed in on it last", async () => {
    const testApp = await makeTestApp();
    const first = await signedIn(testApp, ana);
    const second = await signedIn(testApp, ben);

    await call(testApp, "POST", first.token, iphone);
    await call(testApp, "POST", second.token, iphone);

    expect(await devices(testApp)).toMatchObject([{ userId: second.id }]);
  });

  test("keeps only a person's 10 newest phones", async () => {
    const testApp = await makeTestApp();
    const mine = await signedIn(testApp, ana);
    const other = await signedIn(testApp, ben);
    await call(testApp, "POST", other.token, android);
    const token = (n: number) => n.toString(16).padStart(64, "0");
    const [session] = await testApp.db.select().from(schema.session).where(eq(schema.session.userId, mine.id));
    for (let n = 0; n < 10; n++) {
      await testApp.db.insert(schema.device).values({ ...iphone, token: token(n), userId: mine.id, sessionId: session!.id, updatedAt: new Date(2026, 0, n + 1) });
    }

    await call(testApp, "POST", mine.token, { ...iphone, token: token(99) });

    const tokens = (await devices(testApp)).map((device) => device.token);
    expect(tokens).toHaveLength(11);
    expect(tokens).not.toContain(token(0));
    expect(tokens).toEqual(expect.arrayContaining([token(1), token(99), android.token]));
  });

  test.each([
    ["no token", { ...iphone, token: undefined }],
    ["an iPhone token that isn't hex", { ...iphone, token: "../".repeat(30) }],
    ["an iPhone token that is too short", { ...iphone, token: "abcd" }],
    ["an iPhone with no environment", { ...iphone, environment: undefined }],
    ["an unknown environment", { ...iphone, environment: "staging" }],
    ["an unknown platform", { ...iphone, platform: "web" }],
    ["someone else's app", { ...iphone, appId: "com.example.other" }],
    ["an Android token with spaces", { ...android, token: "a b".repeat(20) }],
  ])("refuses %s", async (_, body) => {
    const testApp = await makeTestApp();
    const session = await signedIn(testApp);

    const response = await call(testApp, "POST", session.token, body);

    expect(response.status).toBe(400);
    expect(await devices(testApp)).toEqual([]);
  });
});

describe("a phone goes with its session", () => {
  const signIn = async (testApp: TestApp) =>
    (await (await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password })).json()) as { accessToken: string };

  test("signing out forgets this phone, even if the app never said so, and keeps the person's other phone", async () => {
    const testApp = await makeTestApp();
    const first = await signedIn(testApp);
    const second = await signIn(testApp);
    await call(testApp, "POST", first.token, iphone);
    await call(testApp, "POST", second.accessToken, android);

    await post(testApp.app, "/auth/sign-out", {}, { Authorization: `Bearer ${first.token}` });

    expect(await devices(testApp)).toMatchObject([{ token: android.token }]);
  });

  test("when every session ends, as a password reset does, every phone is forgotten", async () => {
    const testApp = await makeTestApp();
    const session = await signedIn(testApp);
    await call(testApp, "POST", session.token, iphone);

    await testApp.db.delete(schema.session).where(eq(schema.session.userId, session.id));

    expect(await devices(testApp)).toEqual([]);
  });

  test("registering again after a new sign-in moves the phone to the new session", async () => {
    const testApp = await makeTestApp();
    const old = await signedIn(testApp);
    await call(testApp, "POST", old.token, iphone);
    const fresh = await signIn(testApp);
    await call(testApp, "POST", fresh.accessToken, iphone);

    await post(testApp.app, "/auth/sign-out", {}, { Authorization: `Bearer ${old.token}` });

    expect(await devices(testApp)).toHaveLength(1);
  });
});

describe("DELETE /me/devices", () => {
  test("needs a session", async () => {
    const testApp = await makeTestApp();
    expect((await call(testApp, "DELETE", undefined, { token: iphone.token })).status).toBe(401);
  });

  test("stops sending to this phone only, and is safe to repeat", async () => {
    const testApp = await makeTestApp();
    const session = await signedIn(testApp);
    await call(testApp, "POST", session.token, iphone);
    await call(testApp, "POST", session.token, android);

    const first = await call(testApp, "DELETE", session.token, { token: iphone.token.toUpperCase() });
    const again = await call(testApp, "DELETE", session.token, { token: iphone.token });

    expect([first.status, again.status]).toEqual([200, 200]);
    expect(await devices(testApp)).toMatchObject([{ token: android.token }]);
  });

  test("cannot remove someone else's phone", async () => {
    const testApp = await makeTestApp();
    const owner = await signedIn(testApp, ana);
    const other = await signedIn(testApp, ben);
    await call(testApp, "POST", owner.token, iphone);

    await call(testApp, "DELETE", other.token, { token: iphone.token });

    expect(await devices(testApp)).toHaveLength(1);
  });

  test("a body with no token is a 400", async () => {
    const testApp = await makeTestApp();
    const session = await signedIn(testApp);
    expect((await call(testApp, "DELETE", session.token, {})).status).toBe(400);
  });
});

test("the export lists phones without their tokens", async () => {
  const testApp = await makeTestApp();
  const session = await signedIn(testApp);
  await call(testApp, "POST", session.token, iphone);

  const response = await testApp.app.request("/me/export", { headers: { Authorization: `Bearer ${session.token}` } });
  const text = await response.text();

  expect(JSON.parse(text).devices).toEqual([{ platform: "ios", app: release, registeredAt: expect.any(String) }]);
  expect(text).not.toContain(iphone.token);
});
