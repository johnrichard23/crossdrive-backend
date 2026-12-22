import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { anaForm, browser, setUp, withAna } from "./helpers/adminBrowser.ts";
import { ben, fakeBreachCheck, post, signedIn } from "./helpers/testApp.ts";

const start = new Date("2026-12-01T00:00:00Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  fakeBreachCheck();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function admin() {
  const { testApp } = await withAna();
  const { web } = await setUp(testApp);
  const json = async (path: string, token?: string) =>
    (await testApp.app.request(path, token ? { headers: { Authorization: `Bearer ${token}` } } : {})).json() as Promise<any>;
  await testApp.db.insert(schema.event).values({ id: "behia", kind: "trip", title: "Behia", startsAt: new Date("2027-01-10T00:00:00Z"), publishedAt: start });
  /** Sends a form for something new and returns where it now lives. */
  const create = async (path: string, form: Record<string, string>) => {
    const response = await web.submit(`${path}/new`, form);
    expect(response.status, await response.clone().text()).toBe(303);
    return response.headers.get("Location")!.split("?")[0]!;
  };
  const versionOf = async (path: string) => /name="version" value="([^"]*)"/.exec(await (await web.get(path)).text())?.[1] ?? "";
  /** Opens the page and sends its form, the way a person does. */
  const edit = async (path: string, form: Record<string, string>) => web.submit(path, { version: await versionOf(path), ...form });
  return { testApp, db: testApp.db, web, json, create, edit, versionOf };
}

const story = { kind: "trip", title: "Songs in Behia", summary: "A weekend.", body: "First.\r\nStill first.\r\n\r\n \r\nSecond." };
const prayer = { body: "Pray for calm seas." };

describe("who gets in", () => {
  const routes = ["/admin/stories", "/admin/stories/new", "/admin/stories/s1", "/admin/prayers", "/admin/prayers/new", "/admin/prayers/p1"];

  test.each(routes)("%s needs the password and the code", async (path) => {
    const { testApp } = await withAna();
    await setUp(testApp);
    await testApp.db.insert(schema.story).values({ id: "s1", kind: "trip", title: "Before" });
    await testApp.db.insert(schema.prayerItem).values({ id: "p1", body: "Before" });
    const passwordOnly = browser(testApp);
    await passwordOnly.submit("/admin/sign-in", anaForm);

    for (const [visitor, next] of [[browser(testApp), "/admin/sign-in"], [passwordOnly, "/admin/code"]] as const) {
      expect((await visitor.get(path)).headers.get("Location")).toBe(next);
      const sent = await visitor.submit(path, { ...story, ...prayer, action: "publish" });
      expect([sent.status, (await sent.text()).includes("Your sign-in ended")]).toEqual([401, true]);
    }

    expect(await testApp.db.select({ title: schema.story.title, at: schema.story.publishedAt }).from(schema.story)).toEqual([{ title: "Before", at: null }]);
    expect(await testApp.db.select({ body: schema.prayerItem.body, at: schema.prayerItem.postedAt }).from(schema.prayerItem)).toEqual([{ body: "Before", at: null }]);
  });

  test("a form on another website can't change anything", async () => {
    const { web, db } = await admin();
    expect((await web.submit("/admin/stories/new", { ...story, action: "publish" }, "https://evil.example")).status).toBe(403);
    expect(await db.select().from(schema.story)).toEqual([]);
  });
});

describe("nothing lost, nothing doubled, nothing overwritten", () => {
  test("Back after taking a team prayer down can't make it one for everyone", async () => {
    const { web, db, create } = await admin();
    const path = await create("/admin/prayers", { ...prayer, eventId: "behia", action: "publish" });
    const version = /name="version" value="([^"]*)"/.exec(await (await web.get(path)).text())![1]!;
    await web.submit(path, { action: "take-down" });

    const response = await web.submit(path, { ...prayer, body: "Edited", version, action: "save" });

    expect(response.status).toBe(409);
    expect(await response.text()).toContain('<option value="behia" selected>');
    expect(await db.select().from(schema.prayerItem)).toMatchObject([{ eventId: "behia", body: "Pray for calm seas." }]);
  });

  test("trips with the same name show their dates", async () => {
    const { web, db } = await admin();
    await db.insert(schema.event).values({ id: "behia-26", kind: "trip", title: "Behia", startsAt: new Date("2026-01-10T00:00:00Z") });
    for (const path of ["/admin/stories/new", "/admin/prayers/new"]) {
      const html = await (await web.get(path)).text();
      expect(html).toContain("Behia (Jan 10, 2026)");
      expect(html).toContain("Behia (Jan 10, 2027)");
    }
  });

  test.each([["stories", story], ["prayers", prayer]])("a double tap on Publish makes one of the %s, and so does a slow second one", async (kind, form) => {
    const { web, db } = await admin();
    const newId = /name="newId" value="([^"]*)"/.exec(await (await web.get(`/admin/${kind}/new`)).text())![1]!;
    const send = () => web.submit(`/admin/${kind}/new`, { ...form, newId, action: "publish" });

    const sent = [...(await Promise.all([send(), send()])), await send()];

    expect(sent.map((each) => each.headers.get("Location"))).toEqual(Array(3).fill(`/admin/${kind}/${newId}?done=published`));
    expect(await db.select().from(kind === "stories" ? schema.story : schema.prayerItem)).toHaveLength(1);
  });

  test.each([["stories", story], ["prayers", prayer]])("two people editing the same %s: the second is told, and keeps what they typed", async (kind, form) => {
    const { web, create, edit, versionOf } = await admin();
    const path = await create(`/admin/${kind}`, { ...form, action: "publish" });
    const version = await versionOf(path);
    await edit(path, { ...form, body: "Name removed.", action: "save" });

    const second = await web.submit(path, { ...form, body: "Typo fixed.", version, action: "save" });
    const html = await second.text();

    expect(second.status).toBe(409);
    expect(html).toContain("Someone changed this after you opened it.");
    expect(html).toContain("Typo fixed.");
    expect(await (await web.get(path)).text()).toContain("Name removed.");
    // Saving again from that page is a choice, so it goes through.
    const again = /name="version" value="([^"]*)"/.exec(html)![1]!;
    expect((await web.submit(path, { ...form, body: "Typo fixed.", version: again, action: "save" })).status).toBe(303);
  });

  test("a second tap on Save changes counts as saved", async () => {
    const { web, create, versionOf } = await admin();
    const path = await create("/admin/stories", { ...story, action: "publish" });
    const version = await versionOf(path);
    for (let tap = 0; tap < 2; tap++) expect((await web.submit(path, { ...story, title: "Fixed", version, action: "save" })).status).toBe(303);
  });
});

describe("stories", () => {
  test("a draft stays out of the app until it's published, and leaves again when taken down", async () => {
    const { web, json, create, edit } = await admin();
    const path = await create("/admin/stories", { ...story, action: "save" });
    expect((await json("/stories")).items).toEqual([]);
    expect(await (await web.get("/admin/stories")).text()).toContain("Draft");

    await edit(path, { ...story, action: "publish" });
    expect((await json("/stories")).items).toMatchObject([
      { kind: "trip", title: "Songs in Behia", summary: "A weekend.", paragraphs: ["First.\nStill first.", "Second."], publishedAt: "2026-12-01T00:00:00Z" },
    ]);

    await web.submit(path, { action: "take-down" });
    expect((await json("/stories")).items).toEqual([]);
    expect(await (await web.get(path)).text()).toContain("Second.");
  });

  test("editing a live story keeps its date, its photos and its place in the list", async () => {
    const { web, db, create, edit } = await admin();
    const path = await create("/admin/stories", { ...story, action: "publish" });
    const media = [{ id: "m", kind: "photo" as const, url: "https://example.org/a.jpg", hasConsent: true }];
    await db.update(schema.story).set({ media });
    vi.setSystemTime(new Date("2026-12-01T05:00:00Z"));

    await edit(path, { ...story, title: "Fixed", eventId: "behia", action: "publish" });

    expect(await db.select().from(schema.story)).toMatchObject([{ title: "Fixed", eventId: "behia", publishedAt: start, media, byline: null, quote: null }]);
  });

  test("the page shows what was typed next to each problem, as text and not as HTML", async () => {
    const { web, db } = await admin();
    const response = await web.submit("/admin/stories/new", { ...story, title: " ", body: "</textarea><b>hi", quote: "x".repeat(301), kind: "party", eventId: "nope", action: "save" });
    const html = await response.text();
    expect(response.status).toBe(400);
    for (const problem of ["Enter a title.", "Use 300 characters or fewer.", "Pick a kind.", "Pick a trip from the list."]) expect(html).toContain(problem);
    expect(html).not.toContain("<b>hi");
    expect(html).toContain("b&#62;hi");
    expect(await db.select().from(schema.story)).toEqual([]);
  });

  test("a story with nothing to read or see can be a draft but can't be published", async () => {
    const { web, db, create, edit } = await admin();
    const empty = { kind: "camp", title: "Camp", body: "" };
    const path = await create("/admin/stories", { ...empty, action: "save" });
    const response = await edit(path, { ...empty, action: "publish" });
    expect([response.status, (await response.text()).includes("Write the story before you publish it.")]).toEqual([400, true]);
    expect(await db.select().from(schema.story)).toMatchObject([{ publishedAt: null }]);
  });

  test("a story that isn't there answers 404", async () => {
    const { web } = await admin();
    expect([(await web.get("/admin/stories/none")).status, (await web.submit("/admin/stories/none", { ...story, action: "save" })).status, (await web.submit("/admin/stories/none", { action: "take-down" })).status]).toEqual([404, 404, 404]);
  });
});

describe("prayer items", () => {
  test("draft, posted for today, then taken down", async () => {
    const { web, json, create, edit } = await admin();
    const form = { ...prayer, tag: "Boats", todayOn: "2026-12-01" };
    const path = await create("/admin/prayers", { ...form, action: "save" });
    expect(await json("/prayer")).toMatchObject({ requests: [] });

    await edit(path, { ...form, action: "publish" });
    expect((await json("/prayer")).today).toMatchObject({ body: "Pray for calm seas.", tag: "Boats" });

    await web.submit(path, { action: "take-down" });
    expect((await json("/prayer")).today).toBeUndefined();
  });

  test("a team item reaches only people going, and can't turn public while it's posted", async () => {
    const { testApp, web, json, db, create, edit } = await admin();
    const path = await create("/admin/prayers", { ...prayer, eventId: "behia", action: "publish" });
    const { token, id } = await signedIn(testApp, ben);
    expect((await json("/prayer", token)).requests).toEqual([]);
    await db.insert(schema.registration).values({ userId: id, eventId: "behia", status: "going", idempotencyKey: "k" } as typeof schema.registration.$inferInsert);
    expect((await json("/prayer", token)).requests).toHaveLength(1);

    await edit(path, { body: "Changed", eventId: "", action: "save" });

    expect((await json("/prayer")).requests).toEqual([]);
    expect(await db.select().from(schema.prayerItem)).toMatchObject([{ body: "Changed", eventId: "behia" }]);
    await web.submit(path, { action: "take-down" });
    await edit(path, { body: "Changed", eventId: "", action: "publish" });
    expect((await json("/prayer")).requests).toHaveLength(1);
  });

  test("one prayer for each day, and it is for everyone", async () => {
    const { web, db, create } = await admin();
    await create("/admin/prayers", { ...prayer, todayOn: "2026-12-02", action: "publish" });
    const problem = async (form: Record<string, string>) => {
      const response = await web.submit("/admin/prayers/new", { ...prayer, action: "save", ...form });
      return [response.status, /role="alert">([^<]*)</.exec(await response.text())?.[1]];
    };
    expect(await problem({ todayOn: "2026-12-02" })).toEqual([400, "Another prayer already has this day. Pick a different one."]);
    expect(await problem({ todayOn: "2026-12-03", eventId: "behia" })).toEqual([400, "The prayer for a day is for everyone. Clear the day, or pick Everyone."]);
    expect(await problem({ todayOn: "2026-02-31" })).toEqual([400, "Pick a day."]);
    expect(await problem({ body: " " })).toEqual([400, "Write the prayer."]);
    expect(await db.select().from(schema.prayerItem)).toHaveLength(1);
  });

  test("editing keeps the prayers people have already prayed", async () => {
    const { testApp, web, json, db, create, edit } = await admin();
    const path = await create("/admin/prayers", { ...prayer, action: "publish" });
    const { token } = await signedIn(testApp, ben);
    const id = path.split("/").at(-1)!;
    await post(testApp.app, `/prayers/${id}/prayed`, {}, { Authorization: `Bearer ${token}` });

    await edit(path, { body: "Edited", action: "save" });

    expect((await json("/prayer")).requests).toMatchObject([{ body: "Edited", prayedCount: 1 }]);
    expect(await db.select().from(schema.prayerItem).where(eq(schema.prayerItem.id, id))).toMatchObject([{ postedAt: start }]);
  });
});
