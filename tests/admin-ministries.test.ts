import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { anaForm, browser, setUp, withAna } from "./helpers/adminBrowser.ts";
import { addSampleMinistries, sampleMinistries } from "./helpers/sampleMinistries.ts";
import { fakeBreachCheck } from "./helpers/testApp.ts";

const start = new Date("2026-12-01T00:00:00Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  fakeBreachCheck();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const gatbo = {
  kind: "bibleStudy",
  name: "Gatbo",
  schedule: "Every week",
  place: "Bacon, Sorsogon City",
  summary: "We study the Bible\r\nin their place.",
  position: "1",
  needTitle: "Bibles for new believers",
  needRaised: "3,000",
  needGoal: "₱10,000",
};
const fund = {
  kind: "school",
  name: "School fund",
  position: "2",
  kidsPaid: "12",
  kidsGoal: "20",
  raised: "96,000",
  goal: "160000",
  costs: "School fees: 450\r\n\r\nJeepney fare to school : ₱1,250\r\nGrade 7 books: 25",
};
const list = "/admin/ministries";

async function admin() {
  const { testApp, token } = await withAna();
  const { web } = await setUp(testApp);
  const { db, app } = testApp;
  const json = async (path: string) => (await app.request(path)).json() as Promise<any>;
  const versionOf = async (path: string) => /name="version" value="([^"]*)"/.exec(await (await web.get(path)).text())?.[1] ?? "";
  const create = async (form: Record<string, string>, action = "publish") => {
    const newId = crypto.randomUUID();
    const response = await web.submit(`${list}/new`, { ...form, newId, action });
    expect(response.status, await response.clone().text()).toBe(303);
    return newId;
  };
  const edit = async (path: string, form: Record<string, string>) => web.submit(path, { version: await versionOf(path), ...form });
  const addPost = async (id: string, kind: "news" | "prayers", body: string) => {
    const newId = crypto.randomUUID();
    const response = await web.submit(`${list}/${id}/${kind}/new`, { body, newId });
    expect(response.status, await response.clone().text()).toBe(303);
    return newId;
  };
  const pray = (id: string, prayer: string) =>
    app.request(`/ministries/${id}/prayers/${prayer}/prayed`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  return { testApp, db, web, json, versionOf, create, edit, addPost, pray };
}

test.each([
  list,
  `${list}/new`,
  `${list}/bible-studies`,
  ...["news", "prayers"].flatMap((kind) => [`${list}/bible-studies/${kind}`, `${list}/bible-studies/${kind}/new`]),
  `${list}/bible-studies/news/u1`,
  `${list}/bible-studies/news/u1/delete`,
  `${list}/bible-studies/prayers/p1`,
  `${list}/bible-studies/prayers/p1/delete`,
])("%s needs the password and the code", async (path) => {
  const { testApp } = await withAna();
  await setUp(testApp);
  const { db } = testApp;
  await addSampleMinistries(db);
  const all = async () => [await db.select().from(schema.ministry), await db.select().from(schema.ministryUpdate), await db.select().from(schema.ministryPrayer)];
  const before = await all();
  const passwordOnly = browser(testApp);
  await passwordOnly.submit("/admin/sign-in", anaForm);
  for (const [visitor, next] of [[browser(testApp), "/admin/sign-in"], [passwordOnly, "/admin/code"]] as const) {
    expect((await visitor.get(path)).headers.get("Location")).toBe(next);
    expect((await visitor.submit(path, { ...gatbo, body: "Changed", action: "publish" })).status).toBe(401);
  }
  expect(await all()).toEqual(before);
});

describe("a ministry", () => {
  test("shows in the app once it's published, and leaves when it's taken down", async () => {
    const { create, json, web, edit } = await admin();
    const id = await create(gatbo, "save");
    expect(await json("/ministries")).toEqual([]);

    expect((await edit(`${list}/${id}`, { ...gatbo, action: "publish" })).headers.get("Location")).toBe(`${list}/${id}?done=published`);
    expect(await json("/ministries")).toEqual([
      { id, kind: "bibleStudy", name: "Gatbo", schedule: "Every week", place: "Bacon, Sorsogon City", summary: "We study the Bible\nin their place.", photos: [] },
    ]);
    expect((await json(`/ministries/${id}`)).need).toEqual({
      title: "Bibles for new believers",
      raised: { amountMinor: 300_000, currency: "PHP" },
      goal: { amountMinor: 1_000_000, currency: "PHP" },
    });

    await web.submit(`${list}/${id}`, { action: "take-down" });
    expect(await json("/ministries")).toEqual([]);
  });

  test("a school fund keeps its counts, amounts and costs", async () => {
    const { create, json, web, edit } = await admin();
    const id = await create(fund);
    const expected = {
      kidsPaid: 12,
      kidsGoal: 20,
      raised: { amountMinor: 9_600_000, currency: "PHP" },
      goal: { amountMinor: 16_000_000, currency: "PHP" },
      costs: [
        { title: "School fees", amount: { amountMinor: 45_000, currency: "PHP" } },
        { title: "Jeepney fare to school", amount: { amountMinor: 125_000, currency: "PHP" } },
        { title: "Grade 7 books", amount: { amountMinor: 2_500, currency: "PHP" } },
      ],
    };
    expect((await json("/ministries"))[0].fund).toEqual(expected);

    // What the page shows can be saved again unchanged.
    const html = await (await web.get(`${list}/${id}`)).text();
    const costs = /<textarea id="costs"[^>]*>\n([^<]*)</.exec(html)![1]!;
    expect((await edit(`${list}/${id}`, { ...fund, costs, kidsPaid: "0", raised: "0", action: "save" })).status).toBe(303);
    expect((await json("/ministries"))[0].fund).toEqual({ ...expected, kidsPaid: 0, raised: { amountMinor: 0, currency: "PHP" } });
  });

  test("the list keeps the admins' order", async () => {
    const { create, json, web } = await admin();
    await create({ ...gatbo, name: "Second", position: "5" });
    await create({ ...gatbo, name: "First", position: "2" });
    expect((await json("/ministries")).map((each: any) => each.name)).toEqual(["First", "Second"]);
    const html = await (await web.get(list)).text();
    expect(html.indexOf("First")).toBeLessThan(html.indexOf("Second"));
    // A new one starts at the end.
    expect(await (await web.get(`${list}/new`)).text()).toMatch(/name="position"[^>]*value="6"/);
  });

  test.each([
    [gatbo, "name", "", "Enter a name."],
    [gatbo, "kind", "other", "Pick a kind."],
    [gatbo, "position", "", "Enter a number from 0 to 999."],
    [gatbo, "needTitle", "", "Say what is needed"],
    [gatbo, "needGoal", "", "Enter the goal too"],
    [gatbo, "needRaised", "", "Enter how much was given"],
    [gatbo, "needGoal", "0", "Enter a number from 1"],
    [gatbo, "kidsGoal", "20", "Only “Send a kid to school” shows a fund"],
    [fund, "kidsPaid", "21", "more than the goal"],
    [fund, "goal", "", "Enter the goal in pesos too"],
    [fund, "raised", "1.50", "Enter a number from 0"],
    [fund, "costs", "School fees", "Put the amount at the end of each line"],
    [fund, "costs", "450", "Put the amount at the end of each line"],
    [fund, "costs", "School fees: 0", "Put the amount at the end of each line"],
    [fund, "costs", "School fees: 450\nBooks for Grade 7", "Put the amount at the end of each line"],
    [fund, "needTitle", "Bags", "The app doesn’t show a need beside a fund"],
  ])("%#: %s “%s” is refused, and keeps what was typed", async (form, field, value, message) => {
    const { web, db } = await admin();
    const response = await web.submit(`${list}/new`, { ...form, [field]: value, schedule: "Typed before", action: "publish" });
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain(message);
    expect(html).toContain("Typed before");
    expect(await db.select().from(schema.ministry)).toEqual([]);
  });

  test("photos stay when the words change", async () => {
    const { db, edit } = await admin();
    await addSampleMinistries(db);
    expect((await edit(`${list}/bible-studies`, { ...gatbo, name: "Gatbo East", action: "save" })).status).toBe(303);
    const [row] = await db.select().from(schema.ministry).where(eq(schema.ministry.id, "bible-studies"));
    expect(row).toMatchObject({ name: "Gatbo East", photos: sampleMinistries[0]!.photos, imageUrl: sampleMinistries[0]!.imageUrl, imageHasConsent: true });
  });

  test("a double tap makes one, and a second editor is told", async () => {
    const { web, db, versionOf, edit } = await admin();
    const newId = crypto.randomUUID();
    const send = () => web.submit(`${list}/new`, { ...fund, newId, action: "publish" });
    const sent = [...(await Promise.all([send(), send()])), await send()];
    expect(sent.map((each) => each.headers.get("Location"))).toEqual(Array(3).fill(`${list}/${newId}?done=published`));
    expect(await db.select().from(schema.ministry)).toHaveLength(1);

    const path = `${list}/${newId}`;
    const version = await versionOf(path);
    await edit(path, { ...fund, raised: "100000", action: "save" });
    const second = await web.submit(path, { ...fund, name: "Typo fixed", version, action: "save" });
    expect([second.status, (await second.text()).includes("Typo fixed")]).toEqual([409, true]);
    expect((await db.select().from(schema.ministry))[0]!.fund!.raisedMinor).toBe(10_000_000);
  });
});

test("clearing a field after someone else's change is never called saved", async () => {
  const { create, web, db, versionOf } = await admin();
  const id = await create(gatbo);
  const path = `${list}/${id}`;
  const version = await versionOf(path);
  await web.submit(path, { action: "take-down" });
  const cleared = { ...gatbo, needTitle: "", needRaised: "", needGoal: "" };
  const response = await web.submit(path, { ...cleared, version, action: "save" });
  expect(response.status).toBe(409);
  // Saving again from that page replaces it.
  const again = /name="version" value="([^"]*)"/.exec(await response.text())![1]!;
  expect((await web.submit(path, { ...cleared, version: again, action: "save" })).status).toBe(303);
  expect((await db.select().from(schema.ministry))[0]!.need).toBeNull();
});

describe("news and prayer points", () => {
  test("news shows newest first, can be corrected without moving, and deleted", async () => {
    const { create, addPost, json, edit, web } = await admin();
    const id = await create(gatbo);
    const first = await addPost(id, "news", "Twelve families came.");
    vi.setSystemTime(new Date("2026-12-01T02:00:00Z"));
    const second = await addPost(id, "news", "We finished Mark.");
    const path = `${list}/${id}/news/${first}`;
    expect((await edit(path, { body: "Ten families came." })).headers.get("Location")).toBe(`${list}/${id}/news?done=saved`);
    expect((await json(`/ministries/${id}`)).updates).toEqual([
      { id: second, text: "We finished Mark.", postedAt: "2026-12-01T02:00:00Z" },
      { id: first, text: "Ten families came.", postedAt: "2026-12-01T00:00:00Z" },
    ]);
    for (let tap = 0; tap < 2; tap++) expect((await web.submit(`${path}/delete`, {})).headers.get("Location")).toBe(`${list}/${id}/news?done=deleted`);
    expect((await json(`/ministries/${id}`)).updates).toHaveLength(1);
  });

  test("the newest prayer shows; correcting it keeps its count, a new one starts at zero", async () => {
    const { create, addPost, json, edit, pray, web } = await admin();
    const id = await create(gatbo);
    const old = await addPost(id, "prayers", "Pray for rian.");
    expect((await pray(id, old)).status).toBe(200);
    await edit(`${list}/${id}/prayers/${old}`, { body: "Pray for rain." });
    expect((await json(`/ministries/${id}`)).prayer).toEqual({ id: old, body: "Pray for rain.", prayedCount: 1 });

    vi.setSystemTime(new Date("2026-12-01T02:00:00Z"));
    const next = await addPost(id, "prayers", "Give thanks for rain.");
    expect((await json(`/ministries/${id}`)).prayer).toEqual({ id: next, body: "Give thanks for rain.", prayedCount: 0 });
    const html = await (await web.get(`${list}/${id}/prayers`)).text();
    expect(html.match(/The app shows this one/g)).toHaveLength(1);
    expect(html).toContain("Prayed once");

    // Deleting takes its “I prayed” taps too.
    await web.submit(`${list}/${id}/prayers/${next}/delete`, {});
    await web.submit(`${list}/${id}/prayers/${old}/delete`, {});
    expect((await json(`/ministries/${id}`)).prayer).toBeUndefined();
  });

  test.each(["news", "prayers"] as const)("%s: empty is refused, a double tap adds one, a second editor is told", async (kind) => {
    const { create, web, db, versionOf, edit } = await admin();
    const id = await create(gatbo);
    const path = `${list}/${id}/${kind}`;
    expect((await web.submit(`${path}/new`, { body: "  " })).status).toBe(400);

    const newId = crypto.randomUUID();
    const send = () => web.submit(`${path}/new`, { body: "Once.", newId });
    expect([...(await Promise.all([send(), send()])), await send()].map((each) => each.status)).toEqual([303, 303, 303]);
    expect(await db.select().from(kind === "news" ? schema.ministryUpdate : schema.ministryPrayer)).toHaveLength(1);

    const version = await versionOf(`${path}/${newId}`);
    await edit(`${path}/${newId}`, { body: "Name removed." });
    const second = await web.submit(`${path}/${newId}`, { body: "Typo fixed.", version });
    expect([second.status, (await second.text()).includes("Typo fixed.")]).toEqual([409, true]);
  });

  test("another ministry's post can't be opened, changed or deleted through this one", async () => {
    const { web, db } = await admin();
    await addSampleMinistries(db);
    for (const [kind, post] of [["news", "u1"], ["prayers", "p1"]]) {
      const path = `${list}/crochet/${kind}/${post}`;
      expect((await web.get(path)).status).toBe(404);
      expect((await web.submit(path, { body: "Changed" })).status).toBe(404);
      await web.submit(`${path}/delete`, {});
      expect((await web.get(`${list}/nope/${kind}`)).status).toBe(404);
      expect((await web.submit(`${list}/nope/${kind}/new`, { body: "Lost" })).status).toBe(404);
    }
    expect(await db.select().from(schema.ministryUpdate)).toHaveLength(3);
    expect(await db.select().from(schema.ministryPrayer)).toHaveLength(4);
  });

  test("a page says when the app won't show what's posted", async () => {
    const { create, web } = await admin();
    const draft = await create(gatbo, "save");
    const school = await create(fund);
    for (const kind of ["news", "prayers"]) {
      expect(await (await web.get(`${list}/${draft}/${kind}`)).text()).toContain("This ministry is a draft");
      expect(await (await web.get(`${list}/${school}/${kind}`)).text()).toContain("only its fund");
    }
  });
});
