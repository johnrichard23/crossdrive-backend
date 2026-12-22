import { desc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { ana, anaForm, browser, setUp } from "./helpers/adminBrowser.ts";
import { emailsSent, fakeBreachCheck, makeTestApp, signedIn, testConfig } from "./helpers/testApp.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  fakeBreachCheck();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const home = "/admin/giving";
const gcash = { number: "+63 917-123-4567", accountName: "CrossDrive Missions" };
const bank = { number: "1234-5678 90", accountName: "CrossDrive Missions", bankName: "BPI" };

async function admin() {
  const testApp = await makeTestApp({ config: { ...testConfig, adminEmails: [ana.email, "ruth@example.com"] } });
  const { id: adminId } = await signedIn(testApp, ana);
  const { web } = await setUp(testApp);
  const { app, db, outbox } = testApp;
  await db.insert(schema.event).values({ id: "behia", kind: "trip", title: "Behia", feeMinor: 150000, publishedAt: new Date("2026-01-01"), startsAt: new Date("2030-01-01") });
  await emailsSent(app);
  outbox.length = 0;
  const html = async (path = home) => (await web.get(path)).text();
  /** Adds one and gives its page. */
  const add = async (kind: "gcash" | "bank", form: Record<string, string> = kind === "gcash" ? gcash : bank) => {
    const response = await web.submit(`${home}/new/${kind}`, form);
    expect(response.status).toBe(303);
    return response.headers.get("Location")!.split("?")[0]!;
  };
  const version = async (path: string) => /name="version" value="([^"]*)"/.exec(await html(path))![1]!;
  const verify = async (path: string, number: string) => web.submit(`${path}/verify`, { number, version: await version(path) });
  const inApp = async () => ((await (await app.request("/events/behia")).json()) as any).pay?.gcash;
  const rows = () => db.select().from(schema.givingChannel).orderBy(schema.givingChannel.id);
  const emails = async () => (await emailsSent(app), outbox.splice(0));
  return { testApp, db, web, adminId, html, add, version, verify, inApp, rows, emails };
}

describe("adding", () => {
  test("a new number is saved tidy, waits for a check and isn't in the app", async () => {
    const { add, rows, inApp, html, emails } = await admin();
    const path = await add("gcash");
    expect(await rows()).toMatchObject([{ kind: "gcash", number: "0917 123 4567", accountName: "CrossDrive Missions", bankName: null, status: "pending", lastCheckedAt: null }]);
    expect(await inApp()).toBeUndefined();
    const page = await html(path);
    expect(page).toContain("ending in 4567");
    // Typing it again only proves something if it isn't there to copy.
    for (const each of [page, await html()]) expect(each).not.toContain("0917 123 4567");
    expect((await emails()).map((each) => each.to)).toEqual([ana.email, "ruth@example.com"]);
  });

  test("a bank account keeps its bank and number as typed", async () => {
    const { add, rows } = await admin();
    await add("bank");
    expect(await rows()).toMatchObject([{ kind: "bank", number: "1234-5678 90", bankName: "BPI" }]);
  });

  test("tapping twice adds it once, and a hidden one comes back to be checked", async () => {
    const { web, rows, emails } = await admin();
    const taps = await Promise.all([1, 2].map(() => web.submit(`${home}/new/gcash`, gcash)));
    expect(new Set(taps.map((tap) => tap.headers.get("Location"))).size).toBe(1);
    expect(await rows()).toHaveLength(1);
    expect(await emails()).toHaveLength(2);
    const path = taps[0]!.headers.get("Location")!.split("?")[0]!;
    await web.submit(`${path}/hide`, {});
    await web.submit(`${home}/new/gcash`, gcash);
    expect(await rows()).toMatchObject([{ status: "pending" }]);
  });

  test.each([
    ["gcash", { ...gcash, number: "0917 123" }, "too short"],
    ["gcash", { ...gcash, accountName: " " }, "Enter the account name"],
    ["bank", { ...bank, number: "12345" }, "Enter the account number"],
    ["bank", { ...bank, number: "call 0917 123 4567" }, "Enter the account number"],
    ["bank", { ...bank, bankName: "" }, "Enter the bank"],
  ])("refuses a wrong %s and keeps what was typed", async (kind, form, message) => {
    const { web, rows } = await admin();
    const response = await web.submit(`${home}/new/${kind}`, form);
    const page = await response.text();
    expect([response.status, page.includes(message), page.includes(`value="${form.number}"`)]).toEqual([400, true, true]);
    expect(await rows()).toEqual([]);
  });

  test("only these two kinds exist", async () => {
    const { web } = await admin();
    expect((await web.get(`${home}/new/paypal`)).status).toBe(404);
    expect((await web.submit(`${home}/new/paypal`, gcash)).status).toBe(404);
  });
});

describe("verifying", () => {
  test("typing the number again puts it in the app", async () => {
    const { add, verify, inApp, html, emails } = await admin();
    const path = await add("gcash");
    await emails();
    expect((await verify(path, "09171234567")).status).toBe(303);
    expect(await inApp()).toBe("0917 123 4567");
    expect(await html()).toContain("0917 123 4567");
    const [email] = await emails();
    expect(email!.text).toContain("Ana");
    expect(email!.text).toContain("ending in 4567");
    expect(email!.text).not.toContain("123 4567");
  });

  test("another number is refused", async () => {
    const { add, verify, rows } = await admin();
    const path = await add("gcash");
    for (const number of ["0917 123 4568", "4567", ""]) {
      const response = await verify(path, number);
      expect([response.status, (await response.text()).includes("isn’t the number that was added")], number).toEqual([400, true]);
    }
    expect(await rows()).toMatchObject([{ status: "pending" }]);
  });

  test("the new one replaces the old one, which stays in the app until then", async () => {
    const { add, verify, inApp, rows } = await admin();
    await verify(await add("gcash"), gcash.number);
    const next = await add("gcash", { ...gcash, number: "0918 765 4321" });
    expect(await inApp()).toBe("0917 123 4567");
    await verify(next, "0918 765 4321");
    expect(await inApp()).toBe("0918 765 4321");
    expect((await rows()).map((row) => row.status)).toEqual(["hidden", "verified"]);
  });

  test("GCash and the bank account don't replace each other", async () => {
    const { add, verify, rows } = await admin();
    await verify(await add("gcash"), gcash.number);
    await verify(await add("bank"), "1234567890");
    expect((await rows()).map((row) => row.status)).toEqual(["verified", "verified"]);
  });

  test("after 90 days it says it's out of the app, and a new check brings it back", async () => {
    const { db, add, verify, inApp, html } = await admin();
    const path = await add("gcash");
    await verify(path, gcash.number);
    await db.update(schema.givingChannel).set({ lastCheckedAt: new Date(Date.now() - 91 * 86_400_000) });
    expect(await inApp()).toBeUndefined();
    expect(await html()).toContain("Not in the app. It was last checked");
    await verify(path, gcash.number);
    expect(await inApp()).toBe("0917 123 4567");
  });

  test("a page opened before someone hid it can't bring it back", async () => {
    const { web, add, version, inApp } = await admin();
    const path = await add("gcash");
    const opened = await version(path);
    await web.submit(`${path}/hide`, {});
    const response = await web.submit(`${path}/verify`, { number: gcash.number, version: opened });
    expect([response.status, (await response.text()).includes("changed after you opened it")]).toEqual([409, true]);
    expect(await inApp()).toBeUndefined();
  });

  test("tapping twice checks it once", async () => {
    const { web, add, version, emails } = await admin();
    const path = await add("gcash");
    const form = { number: gcash.number, version: await version(path) };
    await emails();
    const taps = await Promise.all([1, 2].map(() => web.submit(`${path}/verify`, form)));
    expect(taps.map((tap) => tap.status)).toEqual([303, 303]);
    expect(await emails()).toHaveLength(2);
  });

  test("two different account names get a warning, because the app shows only one", async () => {
    const { add, verify, html } = await admin();
    await verify(await add("gcash"), gcash.number);
    await verify(await add("bank", { ...bank, accountName: "Ruth Cruz" }), bank.number);
    expect(await html()).toContain("The app shows one account name");
  });
});

describe("hiding", () => {
  test("takes it out of the app at once and tells every admin", async () => {
    const { web, add, verify, inApp, emails } = await admin();
    const path = await add("gcash");
    await verify(path, gcash.number);
    await emails();
    await Promise.all([1, 2].map(() => web.submit(`${path}/hide`, {})));
    expect(await inApp()).toBeUndefined();
    expect((await emails()).map((each) => each.subject)).toEqual(["GCash number hidden", "GCash number hidden"]);
  });
});

describe("the history", () => {
  test("says who did what, newest first, also after the admin's account is gone", async () => {
    const { web, db, add, verify, html, adminId } = await admin();
    const path = await add("gcash");
    await verify(path, gcash.number);
    await web.submit(`${path}/hide`, {});
    const page = await html(`${home}/history`);
    const order = ["Hidden", "Verified", "Added"].map((each) => page.indexOf(each));
    expect(order.every((at) => at > 0) && order.toSorted((a, b) => a - b)).toEqual(order);
    expect(page).toContain("0917 123 4567");
    expect(page).toContain("Ana");
    const log = await db.select().from(schema.givingChannelAudit).orderBy(desc(schema.givingChannelAudit.id));
    expect(new Set(log.map((each) => each.actor))).toEqual(new Set([`admin:${adminId}`]));

    await db.update(schema.givingChannel).set({ accountName: "Someone Else" });
    expect(await html(`${home}/history`)).toContain("Outside these pages");
  });

  test("older changes are on the next page", async () => {
    const { db, html } = await admin();
    await db.insert(schema.givingChannel).values({ kind: "gcash", number: "0999 000 0000" });
    for (let each = 0; each < 50; each++) await db.update(schema.givingChannel).set({ accountName: `Name ${each}` });
    const first = await html(`${home}/history`);
    expect(first).not.toContain("Added");
    const older = /href="([^"]*before=\d+)"/.exec(first)![1]!;
    const last = await html(older);
    expect(last).toContain("Added");
    expect(last).not.toContain("before=");
    expect(await html(`${home}/history?before=x`)).toContain("Name 49");
  });
});

describe("who gets in", () => {
  test("every page needs the password and the code", async () => {
    const { testApp, web, add, rows } = await admin();
    const path = await add("gcash");
    const passwordOnly = browser(testApp);
    await passwordOnly.submit("/admin/sign-in", anaForm);
    for (const visitor of [browser(testApp), passwordOnly]) {
      for (const each of [home, path, `${home}/new/gcash`, `${home}/history`]) expect((await visitor.get(each)).status, each).toBe(303);
      for (const each of [`${path}/verify`, `${path}/hide`, `${home}/new/bank`]) expect((await visitor.submit(each, { ...bank, number: gcash.number })).status, each).toBe(401);
    }
    expect((await web.submit(`${path}/hide`, {}, "https://evil.example")).status).toBe(403);
    expect(await rows()).toMatchObject([{ status: "pending" }]);
  });

  test("one that isn't there is a 404", async () => {
    const { web } = await admin();
    for (const id of ["999", "abc", "99999999999999"]) {
      expect((await web.get(`${home}/${id}`)).status, id).toBe(404);
      for (const action of ["verify", "hide"]) expect((await web.submit(`${home}/${id}/${action}`, { number: "1" })).status, id).toBe(404);
    }
  });

  test("names can't add code to the page", async () => {
    const { add, html, db } = await admin();
    const path = await add("bank", { ...bank, accountName: "<b>a</b>", bankName: "<i>b</i>" });
    await db.update(schema.user).set({ name: "<u>n</u>" }).where(eq(schema.user.email, ana.email));
    const pages = [await html(), await html(path), await html(`${home}/history`)].join();
    for (const each of ["<b>a", "<i>b", "<u>n"]) expect(pages).not.toContain(each);
  });
});
