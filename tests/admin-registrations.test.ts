import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { anaForm, browser, setUp, withAna } from "./helpers/adminBrowser.ts";
import { ben, fakeBreachCheck, signedIn } from "./helpers/testApp.ts";

const start = new Date("2026-12-01T00:00:00Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  fakeBreachCheck();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const list = "/admin/events/behia/people";
const path = `${list}/r1`;
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const pdf = new TextEncoder().encode("%PDF-1.7 receipt");
const details = { phone: "09175550142", messenger: "Ben Cruz", emergencyName: "Maria Cruz", emergencyPhone: "09175550198", notes: "Allergic to shrimp" };

/** Ana is the admin; Ben registered for a trip with a fee. */
async function admin(registration: Partial<typeof schema.registration.$inferInsert> = {}, trip: Partial<typeof schema.event.$inferInsert> = {}) {
  const { testApp, id: adminId } = await withAna();
  const { web } = await setUp(testApp);
  const { token, id: userId } = await signedIn(testApp, ben);
  const { app, db } = testApp;
  const dates = { startsAt: new Date("2027-01-09T22:00:00Z"), endsAt: new Date("2027-01-12T10:00:00Z") };
  await db.insert(schema.event).values({ id: "behia", kind: "trip", title: "Behia", feeMinor: 150000, publishedAt: start, ...dates, ...trip });
  await db.insert(schema.event).values({ id: "other", kind: "camp", title: "Other", publishedAt: start, ...dates });
  await db.insert(schema.eventRole).values({ eventId: "behia", id: "kids", name: "Kids' camp" });
  await db.insert(schema.registration).values({ id: "r1", eventId: "behia", userId, status: "pending", roleId: "kids", ...registration });
  await db.insert(schema.registrationDetails).values({ registrationId: "r1", ...details });
  const mine = async () => ((await (await app.request("/me/trips", { headers: { Authorization: `Bearer ${token}` } })).json()) as any)[0]?.registration;
  const html = async (at = path) => (await web.get(at)).text();
  const version = async () => /name="version" value="([^"]*)"/.exec(await html())![1]!;
  const act = async (action: string, more: Record<string, string> = {}) => web.submit(path, { action, version: await version(), ...more });
  const row = async () => (await db.select().from(schema.registration).where(eq(schema.registration.id, "r1")))[0]!;
  const receipt = async (bytes: Uint8Array<ArrayBuffer> = jpeg) => {
    const form = new FormData();
    form.set("receipt", new File([bytes], "secret-name.jpg"));
    const sent = await app.request("/me/registrations/r1/payment-sent", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
    expect(sent.status).toBe(200);
  };
  /** Someone else with a place. */
  const other = async (values: Partial<typeof schema.registration.$inferInsert> = {}) => {
    const id = crypto.randomUUID();
    await db.insert(schema.user).values({ id, name: "Carlo", email: `${id}@example.com` });
    await db.insert(schema.registration).values({ eventId: "behia", userId: id, status: "going", ...values });
  };
  return { testApp, app, db, web, token, adminId, mine, html, version, act, row, receipt, other };
}

describe("the list", () => {
  test("puts receipts to check first and shows each person's team and payment", async () => {
    const { html, receipt, other } = await admin();
    await other({ status: "waitlisted" });
    await receipt();
    const page = await html(list);
    for (const each of ["Receipts to check", "Ben", "Kids&#39; camp", "Waiting list", "Carlo", "1 place taken"]) expect(page).toContain(each);
    expect(page.indexOf("Receipts to check")).toBeLessThan(page.indexOf("Waiting list"));
    // Contacts and notes are one step further in.
    for (const secret of Object.values(details)) expect(page).not.toContain(secret);
    expect(await html("/admin/events")).toContain("1 receipt to check");
    expect(await html("/admin/events/behia")).toContain(`href="${list}"`);
  });

  test("the waiting list is in the order people joined", async () => {
    const { html, other } = await admin({ status: "waitlisted", createdAt: new Date("2026-11-20T00:00:00Z") });
    await other({ status: "waitlisted", createdAt: new Date("2026-11-10T00:00:00Z") });
    const page = await html(list);
    expect(page.indexOf("Carlo")).toBeLessThan(page.indexOf("Ben"));
  });

  test("a trip nobody registered for says so", async () => {
    const { html } = await admin();
    expect(await html("/admin/events/other/people")).toContain("Nobody has registered yet.");
  });
});

describe("a payment", () => {
  test("marking it paid also confirms the place, and the app shows both", async () => {
    const { act, mine, receipt } = await admin();
    await receipt();
    const response = await act("paid");
    expect([response.status, response.headers.get("Location")]).toEqual([303, `${path}?done=paid`]);
    expect(await mine()).toMatchObject({ status: "going", paid: true });
  });

  test("the receipt shows as what it is, to admins only and never cached", async () => {
    const { web, html, receipt } = await admin();
    expect((await web.get(`${path}/receipt`)).status).toBe(404);
    await receipt();
    expect(await html()).toContain(`<img src="${path}/receipt"`);
    const image = await web.get(`${path}/receipt`);
    expect([image.headers.get("Content-Type"), image.headers.get("Cache-Control"), image.headers.get("X-Content-Type-Options")]).toEqual(["image/jpeg", "no-store", "nosniff"]);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(jpeg);

    await receipt(pdf);
    expect(await html()).toContain(`<a href="${path}/receipt" target="_blank"`);
    expect((await web.get(`${path}/receipt`)).headers.get("Content-Type")).toBe("application/pdf");
  });

  test("a new receipt after the page was opened asks the admin to look again", async () => {
    const { web, version, receipt, row } = await admin();
    await receipt();
    const opened = await version();
    vi.setSystemTime(start.getTime() + 60_000);
    await receipt(pdf);
    // The database's clock, not the test's, stamps receipts.
    const response = await web.submit(path, { action: "paid", version: opened });
    expect([response.status, (await response.text()).includes("changed after you opened it")]).toEqual([409, true]);
    expect(await row()).toMatchObject({ status: "pending", paid: false });
  });

  test("a receipt from before they registered again doesn't count for the new registration", async () => {
    const { web, html, receipt, db } = await admin();
    await receipt();
    // What registering again after a cancellation clears.
    await db.update(schema.registration).set({ paymentSentAt: null, reference: "CD-9999" });
    expect(await html()).not.toContain("Receipt");
    expect((await web.get(`${path}/receipt`)).status).toBe(404);
  });

  test("once a trip's fee is removed, its receipts no longer wait for a check", async () => {
    const { html, receipt, db } = await admin();
    await receipt();
    await db.update(schema.event).set({ feeMinor: null });
    expect(await html(list)).not.toContain("Receipts to check");
    expect(await html("/admin/events")).not.toContain("to check");
  });

  test("a trip without a fee can't be marked paid", async () => {
    const { act, html, row } = await admin({}, { feeMinor: null });
    expect(await html()).not.toContain('value="paid"');
    expect((await act("paid")).status).toBe(409);
    expect((await row()).paid).toBe(false);
  });
});

describe("a place", () => {
  test("can be confirmed before the payment", async () => {
    const { act, mine } = await admin();
    await act("going");
    expect(await mine()).toMatchObject({ status: "going", paid: false });
  });

  test("confirmed by mistake goes back to waiting and not paid", async () => {
    const { act, mine } = await admin({ status: "going", paid: true });
    await act("undo");
    expect(await mine()).toMatchObject({ status: "pending", paid: false });
  });

  test("ticks and reminders in the app don't get in the way, and a double tap is fine", async () => {
    const { web, version, db, row } = await admin();
    const opened = await version();
    await db.update(schema.registration).set({ packed: ["bible"], remindNightBefore: false });
    const taps = await Promise.all([1, 2].map(() => web.submit(path, { action: "going", version: opened })));
    expect(taps.map((tap) => tap.status)).toEqual([303, 303]);
    expect((await row()).packed).toEqual(["bible"]);
  });

  test("two admins at once: the second sees what changed", async () => {
    const { web, version, row } = await admin();
    const opened = await version();
    await web.submit(path, { action: "cancel", version: opened, note: "The boat is full." });
    const late = await web.submit(path, { action: "paid", version: opened });
    expect([late.status, (await late.text()).includes("The boat is full.")]).toEqual([409, true]);
    expect((await row()).status).toBe("cancelled");
  });
});

describe("cancelling", () => {
  test("shows the reason in the app, frees the place, and says when a fee must go back", async () => {
    const { act, mine, html, app } = await admin({ status: "going", paid: true });
    await act("cancel", { note: "The storm is coming.\r\nWe'll send your fee back." });
    expect(await mine()).toMatchObject({ status: "cancelled", cancelNote: "The storm is coming.\nWe'll send your fee back." });
    expect(((await (await app.request("/events/behia")).json()) as any).event.registeredCount).toBe(0);
    expect(await html()).toContain("They had paid");
  });

  test.each([["", "Write why"], ["x".repeat(301), "300 characters"]])("needs a reason of the right length", async (note, message) => {
    const { act, row } = await admin();
    const response = await act("cancel", { note });
    const page = await response.text();
    expect([response.status, page.includes(message), page.includes("<details open>")]).toEqual([400, true, true]);
    expect((await row()).status).toBe("pending");
  });

  test("by mistake can be undone: a paid person is going again", async () => {
    const { act, mine } = await admin({ status: "cancelled", paid: true, cancelNote: "Oops" });
    await act("place");
    expect(await mine()).toEqual({ id: "r1", status: "going", paid: true });
  });
});

describe("the waiting list", () => {
  test("someone gets a place when there is one", async () => {
    const { act, mine } = await admin({ status: "waitlisted" }, { capacity: 1 });
    expect((await act("place")).status).toBe(303);
    expect(await mine()).toMatchObject({ status: "pending", paid: false });
  });

  test("not when the trip or their team is full", async () => {
    const { act, row, other, db } = await admin({ status: "waitlisted" }, { capacity: 1 });
    await other();
    const full = await act("place");
    expect([full.status, (await full.text()).includes("No places left")]).toEqual([409, true]);
    await db.update(schema.event).set({ capacity: 5 });
    await db.update(schema.eventRole).set({ slots: 0 });
    const team = await act("place");
    expect([team.status, (await team.text()).includes("Their team is full")]).toEqual([409, true]);
    expect((await row()).status).toBe("waitlisted");
  });

  test("can't be marked paid or going while waiting", async () => {
    const { act, row } = await admin({ status: "waitlisted" });
    for (const action of ["paid", "going", "undo", "nonsense"]) expect((await act(action)).status, action).toBe(409);
    expect(await row()).toMatchObject({ status: "waitlisted", paid: false });
  });
});

describe("the emergency contact and health notes", () => {
  test("stay hidden until an admin opens them, and each opening is recorded", async () => {
    const { web, html, db, adminId } = await admin();
    const page = await html();
    expect(page).toContain(details.phone);
    for (const secret of ["Maria Cruz", "09175550198", "Allergic to shrimp"]) expect(page).not.toContain(secret);

    const opened = await (await web.submit(`${path}/details`, {})).text();
    for (const each of ["Maria Cruz", "09175550198", "Allergic to shrimp", "Ana", "Dec 1"]) expect(opened).toContain(each);
    expect(await db.select().from(schema.detailsOpened)).toMatchObject([{ registrationId: "r1", openedBy: adminId, openedAt: start }]);
    // Opening it by its address shows nothing.
    expect((await web.get(`${path}/details`)).status).toBe(404);
  });

  test("the record outlives the admin's account and goes with the person's", async () => {
    const { web, db, adminId } = await admin();
    await web.submit(`${path}/details`, {});
    await db.delete(schema.user).where(eq(schema.user.id, adminId));
    expect(await db.select({ by: schema.detailsOpened.openedBy }).from(schema.detailsOpened)).toEqual([{ by: null }]);
    await db.delete(schema.user);
    expect(await db.select().from(schema.detailsOpened)).toEqual([]);
  });
});

describe("who gets in", () => {
  test("every page needs the password and the code", async () => {
    const { testApp, web, db, receipt, row } = await admin();
    await receipt();
    const passwordOnly = browser(testApp);
    await passwordOnly.submit("/admin/sign-in", anaForm);
    for (const visitor of [browser(testApp), passwordOnly]) {
      for (const each of [list, path, `${path}/receipt`]) expect((await visitor.get(each)).status, each).toBe(303);
      for (const each of [path, `${path}/details`]) expect((await visitor.submit(each, { action: "going" })).status, each).toBe(401);
    }
    expect((await web.submit(path, { action: "going" }, "https://evil.example")).status).toBe(403);
    expect((await row()).status).toBe("pending");
    expect(await db.select().from(schema.detailsOpened)).toEqual([]);
  });

  test("a person is only found under their own trip", async () => {
    const { web, version, db, receipt } = await admin();
    await receipt();
    const wrong = "/admin/events/other/people/r1";
    for (const each of [wrong, `${wrong}/receipt`, `${list}/nope`, "/admin/events/nope/people"]) expect((await web.get(each)).status, each).toBe(404);
    expect((await web.submit(wrong, { action: "going", version: await version() })).status).toBe(404);
    expect((await web.submit(`${wrong}/details`, {})).status).toBe(404);
    expect(await db.select().from(schema.detailsOpened)).toEqual([]);
  });

  test("names and notes can't add code to the page", async () => {
    const { html, db, web } = await admin();
    await db.update(schema.user).set({ name: "<script>x</script>" });
    await db.update(schema.registrationDetails).set({ messenger: "<b>m</b>", notes: "<i>n</i>" });
    const pages = [await html(list), await html(), await (await web.submit(`${path}/details`, {})).text()].join();
    for (const each of ["<script>x", "<b>m", "<i>n"]) expect(pages).not.toContain(each);
  });
});
