import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { personalTables } from "../src/account/personalData.ts";
import { emailKey } from "../src/auth/throttle.ts";
import * as schema from "../src/db/schema.ts";
import { fakeBreachCheck, makeTestApp, post } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };
const ben = { name: "Ben", email: "ben@example.com", password: "another-test-password", hasAgreed: true };
const signInAgain = { message: "Sign in again." };

const fullProfile = {
  name: "Ana Santos",
  mobile: "+63 917 555 0142",
  emergencyContact: { name: "Maria Santos", mobile: "0917-555-0198" },
};

/** Signs a person up, confirms the email, signs in, and returns their token and id. */
async function signedIn({ app, db }: TestApp, person = ana) {
  await post(app, "/auth/sign-up", person);
  await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.email, person.email));
  const response = await post(app, "/auth/sign-in", { email: person.email, password: person.password });
  const { accessToken, user } = (await response.json()) as { accessToken: string; user: { id: string } };
  return { token: accessToken, id: user.id };
}

/** A request the way the app makes it: JSON, with the bearer token when there is one. */
function call(app: TestApp["app"], method: string, path: string, token?: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

const getMe = (app: TestApp["app"], token?: string) => call(app, "GET", "/me", token);
const patchMe = (app: TestApp["app"], token: string | undefined, body: unknown) => call(app, "PATCH", "/me", token, body);
const deleteUser = (app: TestApp["app"], token?: string) => call(app, "POST", "/auth/delete-user", token);

beforeEach(() => fakeBreachCheck());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Signed-in routes", () => {
  test.each([
    ["GET /me", (app: TestApp["app"], token?: string) => getMe(app, token)],
    ["PATCH /me", (app: TestApp["app"], token?: string) => patchMe(app, token, fullProfile)],
    ["GET /me/export", (app: TestApp["app"], token?: string) => call(app, "GET", "/me/export", token)],
    ["POST /auth/delete-user", (app: TestApp["app"], token?: string) => deleteUser(app, token)],
  ])("%s needs a session: none or a made-up one is a 401", async (_, send) => {
    const { app } = await makeTestApp();

    for (const token of [undefined, "made-up-token"]) {
      const response = await send(app, token);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(signInAgain);
    }
  });
});

describe("When the session can't be checked", () => {
  test("a database error is a 500, not a 401 that would sign the person out", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);
    vi.spyOn(testApp.auth.api, "getSession").mockRejectedValue(new Error("connection lost"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await getMe(testApp.app, token);

    expect(response.status).toBe(500);
  });
});

describe("GET /me", () => {
  test("a new account: name and email, the rest empty", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);

    const response = await getMe(testApp.app, token);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      name: "Ana",
      email: "ana@example.com",
      mobile: "",
      emergencyContact: { name: "", mobile: "" },
    });
  });
});

describe("PATCH /me", () => {
  test("saves the details, with mobiles kept as 09…", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);

    const response = await patchMe(testApp.app, token, fullProfile);

    expect(response.status).toBe(200);
    expect(await (await getMe(testApp.app, token)).json()).toEqual({
      name: "Ana Santos",
      email: "ana@example.com",
      mobile: "09175550142",
      emergencyContact: { name: "Maria Santos", mobile: "09175550198" },
    });
  });

  test("empty strings clear the mobile and the emergency contact", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);
    await patchMe(testApp.app, token, fullProfile);

    await patchMe(testApp.app, token, { name: "Ana", mobile: "", emergencyContact: { name: "", mobile: "" } });

    expect(await (await getMe(testApp.app, token)).json()).toMatchObject({
      mobile: "",
      emergencyContact: { name: "", mobile: "" },
    });
    expect(await testApp.db.select().from(schema.emergencyContact)).toEqual([]);
  });

  test.each([
    ["an empty name", { ...fullProfile, name: "  " }, "Enter your name."],
    ["a name over 100 characters", { ...fullProfile, name: "a".repeat(101) }, "Use 100 characters or fewer for your name."],
    ["a short mobile", { ...fullProfile, mobile: "0917555" }, "This number is too short. Enter all 11 digits, starting with 09."],
    ["a long mobile", { ...fullProfile, mobile: "091755501422" }, "This number is too long. Enter 11 digits, starting with 09."],
    ["a mobile that isn't 09…", { ...fullProfile, mobile: "12345678901" }, "Enter a mobile number that starts with 09."],
    ["an emergency mobile without a name", { ...fullProfile, emergencyContact: { name: "", mobile: "09175550198" } }, "Enter who we should call."],
    ["an emergency name without a mobile", { ...fullProfile, emergencyContact: { name: "Maria", mobile: "" } }, "Enter a mobile number."],
    ["a missing field", { name: "Ana", mobile: "" }, "Check the details and try again."],
  ])("refuses %s with the app's own words", async (_, body, message) => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);

    const response = await patchMe(testApp.app, token, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message });
  });

  test("can't change the email or anything else the app doesn't edit", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);

    await patchMe(testApp.app, token, { ...fullProfile, email: "mallory@example.com", emailVerified: false, role: "admin" });

    const [row] = await testApp.db.select().from(schema.user);
    expect(row).toMatchObject({ email: "ana@example.com", emailVerified: true });
  });

  test("an account deleted while saving: a 401 and nothing left behind", async () => {
    const testApp = await makeTestApp();
    const { token, id } = await signedIn(testApp);
    // The session was read just before delete-user removed the account.
    const session = await testApp.auth.api.getSession({ headers: new Headers({ Authorization: `Bearer ${token}` }) });
    await testApp.db.delete(schema.user).where(eq(schema.user.id, id));
    vi.spyOn(testApp.auth.api, "getSession").mockResolvedValue(session);

    const response = await patchMe(testApp.app, token, fullProfile);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(signInAgain);
    expect(await testApp.db.select().from(schema.emergencyContact)).toEqual([]);
  });

  test("changes only the signed-in person, never anyone else", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp, ana);
    const benSession = await signedIn(testApp, ben);

    await patchMe(testApp.app, token, fullProfile);

    expect(await (await getMe(testApp.app, benSession.token)).json()).toEqual({
      name: "Ben",
      email: "ben@example.com",
      mobile: "",
      emergencyContact: { name: "", mobile: "" },
    });
  });
});

describe("POST /auth/delete-user", () => {
  /** Ana with everything an account can have: details, a reset link, a sign-in counter, two sessions. */
  async function busyAna(testApp: TestApp) {
    const { token, id } = await signedIn(testApp);
    await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password });
    await patchMe(testApp.app, token, fullProfile);
    await post(testApp.app, "/auth/forgot-password", { email: ana.email });
    await post(testApp.app, "/auth/sign-in", { email: ana.email, password: "a-wrong-password" });
    return { token, id };
  }

  test("deletes the account and everything that belongs to it", async () => {
    const testApp = await makeTestApp();
    const { token, id } = await busyAna(testApp);

    const response = await deleteUser(testApp.app, token);

    expect(response.status).toBe(200);
    const { db } = testApp;
    expect(await db.select().from(schema.user)).toEqual([]);
    expect(await db.select().from(schema.session)).toEqual([]);
    expect(await db.select().from(schema.account)).toEqual([]);
    expect(await db.select().from(schema.emergencyContact)).toEqual([]);
    expect(await db.select().from(schema.verification).where(eq(schema.verification.value, id))).toEqual([]);
    expect(
      await db.select().from(schema.throttle).where(eq(schema.throttle.key, emailKey("sign-in-failures", ana.email))),
    ).toEqual([]);
  });

  test("every session ends at once, and the old password no longer works", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp);

    await deleteUser(testApp.app, token);

    expect((await getMe(testApp.app, token)).status).toBe(401);
    expect((await post(testApp.app, "/auth/sign-in", { email: ana.email, password: ana.password })).status).toBe(401);
  });

  test("leaves everyone else alone", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp, ana);
    const benSession = await signedIn(testApp, ben);
    await patchMe(testApp.app, benSession.token, { ...fullProfile, name: "Ben" });

    await deleteUser(testApp.app, token);

    expect((await getMe(testApp.app, benSession.token)).status).toBe(200);
    expect(await testApp.db.select().from(schema.emergencyContact)).toHaveLength(1);
  });

  test("the same email can sign up again afterwards", async () => {
    const testApp = await makeTestApp();
    const { token, id } = await signedIn(testApp);
    await deleteUser(testApp.app, token);

    const response = await post(testApp.app, "/auth/sign-up", ana);

    expect(await response.json()).toEqual({ verificationRequired: true });
    const rows = await testApp.db.select().from(schema.user);
    expect(rows).toEqual([expect.objectContaining({ email: ana.email, emailVerified: false })]);
    expect(rows[0]?.id).not.toBe(id);
  });
});

describe("GET /me/export", () => {
  test("everything we keep about the person, and no secrets", async () => {
    const testApp = await makeTestApp();
    const { token, id } = await signedIn(testApp);
    await patchMe(testApp.app, token, fullProfile);

    const response = await call(testApp.app, "GET", "/me/export", token);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="crossdrive-data.json"');
    const data = await response.json();
    expect(data).toEqual({
      exportedAt: expect.any(String),
      account: {
        id,
        name: "Ana Santos",
        email: "ana@example.com",
        emailConfirmed: true,
        mobile: "09175550142",
        agreedAt: expect.any(String),
        createdAt: expect.any(String),
      },
      emergencyContact: { name: "Maria Santos", mobile: "09175550198" },
      signInMethods: [{ method: "credential", addedAt: expect.any(String) }],
      sessions: [{ startedAt: expect.any(String), expiresAt: expect.any(String) }],
      registrations: [],
    });
    const text = JSON.stringify(data);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/scrypt|password/i);
    // Every table in personalData.ts has its place in the export.
    expect(Object.keys(data)).toEqual(expect.arrayContaining(Object.values(personalTables)));
  });

  test("only the signed-in person's data", async () => {
    const testApp = await makeTestApp();
    const { token } = await signedIn(testApp, ana);
    await signedIn(testApp, ben);

    const data = await (await call(testApp.app, "GET", "/me/export", token)).json();

    expect(JSON.stringify(data)).not.toContain("ben@example.com");
    expect(data.sessions).toHaveLength(1);
  });
});

describe("Personal data coverage", () => {
  test("every table that points at a person is listed, so delete and export cover it", async () => {
    // A new table with a user_id must be added to personalData.ts, or this fails.
    const { db } = await makeTestApp();
    const result = (await db.execute(sql`
      select distinct tc.table_name as name
      from information_schema.table_constraints tc
      join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name
      where tc.constraint_type = 'FOREIGN KEY' and ccu.table_name = 'user'`)) as { rows: unknown[] };
    const pointing = (result.rows as { name: string }[]).map((row) => row.name).sort();

    expect(pointing).toEqual(Object.keys(personalTables).sort());
  });

  test("every listed table deletes with the person", async () => {
    const { db } = await makeTestApp();
    const result = (await db.execute(sql`
      select tc.table_name as name, rc.delete_rule as rule
      from information_schema.table_constraints tc
      join information_schema.referential_constraints rc on rc.constraint_name = tc.constraint_name
      join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name
      where tc.constraint_type = 'FOREIGN KEY' and ccu.table_name = 'user'`)) as { rows: unknown[] };

    for (const row of result.rows as { name: string; rule: string }[]) expect(row).toEqual({ name: row.name, rule: "CASCADE" });
  });
});
