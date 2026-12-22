import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { codeAt } from "../src/admin/totp.ts";
import { clearCount, hashedKey } from "../src/auth/throttle.ts";
import * as schema from "../src/db/schema.ts";
import { ana as member, ben, fakeBreachCheck, makeTestApp, post, signedIn, testConfig } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;
const start = new Date("2026-12-01T00:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  fakeBreachCheck();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A browser: keeps the cookie, sends forms the way a page on our own site does. */
function browser({ app }: TestApp) {
  let cookie = "";
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await app.request(path, { ...init, headers: { Cookie: cookie, ...init.headers } });
    const set = response.headers.get("Set-Cookie");
    if (set) cookie = set.split(";")[0] ?? "";
    return response;
  };
  return {
    get: (path: string) => send(path),
    submit: (path: string, form: Record<string, string>, origin = testConfig.appOrigin) =>
      send(path, { method: "POST", headers: { Origin: origin }, body: new URLSearchParams(form) }),
    get cookie() {
      return cookie;
    },
    set cookie(value) {
      cookie = value;
    },
  };
}

const ana = { ...member, email: "admin@example.com" };
const anaForm = { email: ana.email, password: ana.password };
const code = (secret: string) => codeAt(secret, Math.floor(Date.now() / 30_000));
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Ana's account, which `testConfig` lists as an admin's. */
async function withAna() {
  const testApp = await makeTestApp();
  const { token, id } = await signedIn(testApp, ana);
  return { testApp, token, id };
}

/** Signs Ana in with her password and sets up her authenticator app. */
async function setUp(testApp: TestApp) {
  const web = browser(testApp);
  await web.submit("/admin/sign-in", anaForm);
  const secret = /name="secret" value="([A-Z2-7]{32})"/.exec(await (await web.get("/admin/code")).text())![1]!;
  const done = await web.submit("/admin/set-up", { secret, code: code(secret) });
  const backupCodes = (await done.text()).match(/[A-Z2-7]{4}(-[A-Z2-7]{4}){3}/g) ?? [];
  return { web, secret, done, backupCodes };
}

/** Whether the browser sees the admin home. */
const isIn = async (web: ReturnType<typeof browser>) => (await web.get("/admin")).status === 200;

describe("the first sign-in", () => {
  test("password, then the authenticator app, then the admin home", async () => {
    const { testApp } = await withAna();
    const web = browser(testApp);

    const home = await web.get("/admin");
    expect([home.status, home.headers.get("Location")]).toEqual([303, "/admin/sign-in"]);
    expect(await (await web.get("/admin/sign-in")).text()).toContain('type="password"');

    const signIn = await web.submit("/admin/sign-in", anaForm);
    expect([signIn.status, signIn.headers.get("Location")]).toEqual([303, "/admin/code"]);
    expect(await isIn(web)).toBe(false);

    const setup = await (await web.get("/admin/code")).text();
    const secret = /name="secret" value="([A-Z2-7]{32})"/.exec(setup)![1]!;
    expect(setup).toContain(`otpauth://totp/Crossdrive:admin%40example.com?secret=${secret}&#38;issuer=Crossdrive`);

    const done = await web.submit("/admin/set-up", { secret, code: code(secret) });
    expect(done.status).toBe(200);
    expect(await isIn(web)).toBe(true);
  });

  test("a wrong code keeps the same secret on the page, and doesn't let them in", async () => {
    const { testApp } = await withAna();
    const web = browser(testApp);
    await web.submit("/admin/sign-in", anaForm);
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    const response = await web.submit("/admin/set-up", { secret, code: "000000" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain(secret);
    expect(await isIn(web)).toBe(false);
  });

  test("someone with only the password can't replace an authenticator that is already set up", async () => {
    const { testApp } = await withAna();
    await setUp(testApp);
    const thief = browser(testApp);
    await thief.submit("/admin/sign-in", anaForm);
    const own = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    const response = await thief.submit("/admin/set-up", { secret: own, code: code(own) });

    expect(response.headers.get("Location")).toBe("/admin/code");
    expect(await isIn(thief)).toBe(false);
    expect(await (await thief.get("/admin/code")).text()).not.toContain("secret");
  });

  test("keeps the secret encrypted and the backup codes hashed", async () => {
    const { testApp } = await withAna();
    const { secret, backupCodes } = await setUp(testApp);

    const stored = JSON.stringify(await testApp.db.select().from(schema.adminKey));

    expect(backupCodes).toHaveLength(8);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(backupCodes[0]!.replaceAll("-", ""));
  });
});

describe("later sign-ins", () => {
  /** Past the password, at the code page, a minute after the set-up. */
  async function atCode() {
    const { testApp, id } = await withAna();
    const { secret, backupCodes } = await setUp(testApp);
    later(60_000);
    const web = browser(testApp);
    await web.submit("/admin/sign-in", anaForm);
    return { testApp, id, secret, backupCodes, web };
  }

  test("a right code opens the admin home", async () => {
    const { web, secret } = await atCode();

    const response = await web.submit("/admin/code", { code: code(secret) });

    expect([response.status, response.headers.get("Location")]).toEqual([303, "/admin"]);
    expect(await isIn(web)).toBe(true);
  });

  test("a code works once: someone who read it over a shoulder can't use it again", async () => {
    const { testApp, web, secret } = await atCode();
    const seen = code(secret);
    await web.submit("/admin/code", { code: seen });
    const thief = browser(testApp);
    await thief.submit("/admin/sign-in", anaForm);

    expect((await thief.submit("/admin/code", { code: seen })).status).toBe(400);
    expect(await isIn(thief)).toBe(false);
  });

  test("a backup code works once, however it's typed", async () => {
    const { testApp, web, backupCodes } = await atCode();
    const typed = ` ${backupCodes[0]!.toLowerCase().replaceAll("-", " ")} `;

    expect((await web.submit("/admin/code", { code: typed })).status).toBe(303);
    expect(await isIn(web)).toBe(true);

    const again = browser(testApp);
    await again.submit("/admin/sign-in", anaForm);
    expect((await again.submit("/admin/code", { code: typed })).status).toBe(400);
  });

  test("five wrong codes, then even the right one waits", async () => {
    const { web, secret } = await atCode();
    for (let n = 0; n < 5; n++) expect((await web.submit("/admin/code", { code: "000000" })).status).toBe(400);

    const response = await web.submit("/admin/code", { code: code(secret) });

    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await isIn(web)).toBe(false);
  });
});

describe("who gets in", () => {
  test("an account that isn't on the list is refused, and its session ends", async () => {
    const testApp = await makeTestApp();
    const { id } = await signedIn(testApp, ben);
    const web = browser(testApp);

    const response = await web.submit("/admin/sign-in", { email: ben.email, password: ben.password });

    expect(response.status).toBe(403);
    expect(web.cookie).toBe("");
    // Only the app's own session is left.
    expect(await testApp.db.select().from(schema.session).where(eq(schema.session.userId, id))).toHaveLength(1);
  });

  test("an app token never opens the admin pages, not even an admin's", async () => {
    const { testApp, token } = await withAna();
    const { web } = await setUp(testApp);
    const name = web.cookie.split("=")[0];
    const app = browser(testApp);

    app.cookie = `${name}=${encodeURIComponent(token)}`;
    expect(await isIn(app)).toBe(false);
    const withHeader = await testApp.app.request("/admin", { headers: { Authorization: `Bearer ${token}` } });
    expect(withHeader.status).toBe(303);
  });

  test("someone taken off the list is out at once", async () => {
    const { testApp } = await withAna();
    const { web } = await setUp(testApp);
    const without = await makeTestApp({ db: testApp.db, config: { ...testConfig, adminEmails: [] } });
    const same = browser(without);
    same.cookie = web.cookie;

    expect(await isIn(web)).toBe(true);
    expect(await isIn(same)).toBe(false);
  });

  test("the sign-in shares the app's limit of ten wrong passwords an hour", async () => {
    const { testApp } = await withAna();
    for (let n = 0; n < 10; n++) await post(testApp.app, "/auth/sign-in", { email: ana.email, password: "wrong-password" });

    expect((await browser(testApp).submit("/admin/sign-in", anaForm)).status).toBe(429);
  });

  test("a wrong password shows the form again with the email kept, safely", async () => {
    const { testApp } = await withAna();

    const wrong = await browser(testApp).submit("/admin/sign-in", { email: ana.email, password: "wrong-password" });
    const html = await wrong.text();
    expect(wrong.status).toBe(401);
    expect(html).toContain(`value="${ana.email}"`);
    expect(html).toContain("match.");

    const nasty = await browser(testApp).submit("/admin/sign-in", { email: '"><script>', password: "x" });
    expect(nasty.status).toBe(400);
    expect(await nasty.text()).not.toContain("<script>");
  });
});

describe("keeping the second step honest", () => {
  const ownSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  test("an admin's account can't be deleted, so nobody can sign up again and set up their own app", async () => {
    const { testApp, token, id } = await withAna();
    await setUp(testApp);

    const response = await post(testApp.app, "/auth/delete-user", {}, { Authorization: `Bearer ${token}` });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { message: string }).message).toContain("admin");
    expect(await testApp.db.select().from(schema.user).where(eq(schema.user.id, id))).toHaveLength(1);
  });

  test("an admin who is in can move to a new phone: the old app, old backup codes and other browsers stop working", async () => {
    const { testApp } = await withAna();
    const { web, secret, backupCodes } = await setUp(testApp);
    later(60_000);
    const other = browser(testApp);
    await other.submit("/admin/sign-in", anaForm);
    await other.submit("/admin/code", { code: code(secret) });
    expect(await isIn(other)).toBe(true);

    expect(await (await web.get("/admin/new-phone")).text()).toContain("otpauth://");
    expect((await web.submit("/admin/set-up", { secret: ownSecret, code: code(ownSecret) })).status).toBe(200);

    expect([await isIn(web), await isIn(other)]).toEqual([true, false]);
    later(60_000);
    expect((await other.submit("/admin/code", { code: code(secret) })).status).toBe(400);
    expect((await other.submit("/admin/code", { code: backupCodes[0]! })).status).toBe(400);
    expect((await other.submit("/admin/code", { code: code(ownSecret) })).status).toBe(303);
  });

  test("the new-phone page needs the code step first", async () => {
    const { testApp } = await withAna();
    await setUp(testApp);
    const thief = browser(testApp);
    await thief.submit("/admin/sign-in", anaForm);

    const response = await thief.get("/admin/new-phone");

    expect([response.status, response.headers.get("Location")]).toEqual([303, "/admin/code"]);
  });

  test("after the server's secret changes, app codes stop but a backup code still gets in", async () => {
    const { testApp } = await withAna();
    const { secret, backupCodes } = await setUp(testApp);
    later(60_000);
    const changed = await makeTestApp({ db: testApp.db, config: { ...testConfig, authSecret: "a-new-secret-that-is-at-least-32-characters" } });
    const web = browser(changed);
    await web.submit("/admin/sign-in", anaForm);

    expect((await web.submit("/admin/code", { code: code(secret) })).status).toBe(400);
    expect((await web.submit("/admin/code", { code: backupCodes[0]! })).status).toBe(303);
    expect(await isIn(web)).toBe(true);
  });

  test("at most 20 codes a day, even when the 15-minute limit has passed", async () => {
    const { testApp, id } = await withAna();
    const { secret } = await setUp(testApp);
    later(60_000);
    const web = browser(testApp);
    await web.submit("/admin/sign-in", anaForm);
    for (let round = 0; round < 4; round++) {
      for (let n = 0; n < 5; n++) expect((await web.submit("/admin/code", { code: "000000" })).status).toBe(400);
      await clearCount(testApp.db, hashedKey("admin-code", id));
    }

    expect((await web.submit("/admin/code", { code: code(secret) })).status).toBe(429);
  });

  test("the admin gets an email when an authenticator is set up", async () => {
    const { testApp } = await withAna();
    const before = testApp.outbox.length;

    const { secret } = await setUp(testApp);

    const sent = testApp.outbox.slice(before);
    expect(sent).toMatchObject([{ to: ana.email, subject: "An authenticator app was set up" }]);
    expect(sent[0]!.text).not.toContain(secret);
  });
});

describe("the session", () => {
  test("lasts 12 hours, then asks for a code again", async () => {
    const { testApp } = await withAna();
    const { web } = await setUp(testApp);

    later(12 * 60 * 60 * 1000 - 1000);
    expect(await isIn(web)).toBe(true);
    later(2000);
    expect((await web.get("/admin")).headers.get("Location")).toBe("/admin/code");
  });

  test("sits in a cookie scripts can't read and other sites can't send", async () => {
    const { testApp } = await withAna();
    const response = await browser(testApp).submit("/admin/sign-in", anaForm);
    const cookie = response.headers.get("Set-Cookie");

    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/admin");
    expect(cookie).not.toContain("Secure"); // http://localhost here

    const live = await makeTestApp({ db: testApp.db, config: { ...testConfig, appOrigin: "https://api.example.org" } });
    const secure = await browser(live).submit("/admin/sign-in", anaForm, "https://api.example.org");
    expect(secure.headers.get("Set-Cookie")).toContain("Secure");
  });

  test("signing out ends it on the server too", async () => {
    const { testApp } = await withAna();
    const { web } = await setUp(testApp);
    const copied = web.cookie;

    const response = await web.submit("/admin/sign-out", {});
    expect(response.headers.get("Location")).toBe("/admin/sign-in");

    web.cookie = copied;
    expect(await isIn(web)).toBe(false);
  });

  test.each(["/admin/sign-in", "/admin/set-up", "/admin/code", "/admin/sign-out"])("another site can't submit %s", async (path) => {
    const { testApp } = await withAna();
    const { web } = await setUp(testApp);

    expect((await web.submit(path, anaForm, "https://evil.example")).status).toBe(403);
    expect(await isIn(web)).toBe(true);
  });

  test.each(["/admin", "/admin/sign-in", "/admin/code"])("%s is never cached or framed", async (path) => {
    const { testApp } = await withAna();
    const { web } = await setUp(testApp);
    const response = await web.get(path);

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });
});
