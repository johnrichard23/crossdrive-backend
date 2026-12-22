import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { anaForm, browser, setUp, withAna } from "./helpers/adminBrowser.ts";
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

const trip = { id: "behia", kind: "trip", title: "Behia", startsAt: new Date("2027-01-09T22:00:00Z"), endsAt: new Date("2027-01-12T10:00:00Z"), publishedAt: start } as const;
const film = {
  title: "Film workshop",
  startsAt: "2027-01-10T10:45",
  endsAt: "2027-01-10T12:00",
  teamId: "film",
  place: "Behia school",
  map: "12.841, 123.859",
  summary: "Three local youth\r\nmake a film.",
  bring: "Spare batteries",
  askName: "Mark",
  askPhone: "+63 917 123 4567",
};
const base = "/admin/events/behia/schedule";

/** Ana is an admin who is also going on the trip. */
async function admin() {
  const { testApp, token, id: userId } = await withAna();
  const { web } = await setUp(testApp);
  const { db, app } = testApp;
  await db.insert(schema.event).values(trip);
  await db.insert(schema.eventRole).values({ eventId: "behia", id: "film", name: "Film crew" });
  await db.insert(schema.registration).values({ eventId: "behia", userId, status: "going" });
  const schedule = async () => ((await (await app.request("/me/trips", { headers: { Authorization: `Bearer ${token}` } })).json()) as any)[0].schedule;
  const versionOf = async (path: string) => /name="version" value="([^"]*)"/.exec(await (await web.get(path)).text())?.[1] ?? "";
  const add = async (form: Record<string, string> = {}) => {
    const newId = crypto.randomUUID();
    const response = await web.submit(`${base}/new`, { ...film, newId, ...form });
    expect(response.status, await response.clone().text()).toBe(303);
    return `${base}/${newId}`;
  };
  const edit = async (path: string, form: Record<string, string> = {}) => web.submit(path, { ...film, version: await versionOf(path), ...form });
  const show = () => web.submit(base, { action: "publish" });
  return { testApp, db, web, schedule, versionOf, add, edit, show };
}

test.each([base, `${base}/new`, `${base}/i1`, `${base}/i1/delete`])("%s needs the password and the code", async (path) => {
  const { testApp } = await withAna();
  await setUp(testApp);
  await testApp.db.insert(schema.event).values(trip);
  await testApp.db.insert(schema.scheduleItem).values({ eventId: "behia", id: "i1", title: "Before", startsAt: trip.startsAt });
  const passwordOnly = browser(testApp);
  await passwordOnly.submit("/admin/sign-in", anaForm);
  for (const [visitor, next] of [[browser(testApp), "/admin/sign-in"], [passwordOnly, "/admin/code"]] as const) {
    expect((await visitor.get(path)).headers.get("Location")).toBe(next);
    expect((await visitor.submit(path, { ...film, action: "publish" })).status).toBe(401);
  }
  expect(await testApp.db.select({ title: schema.scheduleItem.title }).from(schema.scheduleItem)).toEqual([{ title: "Before" }]);
  expect(await testApp.db.select({ on: schema.event.schedulePublished }).from(schema.event)).toEqual([{ on: false }]);
});

describe("what people going see", () => {
  test("nothing until it's shown, then every part in Manila time", async () => {
    const { add, show, schedule, web } = await admin();
    const path = await add();
    expect(await schedule()).toEqual({ published: false });

    expect((await show()).status).toBe(303);
    expect(await schedule()).toEqual({
      published: true,
      updatedAt: "2026-12-01T00:00:00Z",
      items: [
        {
          id: path.split("/").at(-1), title: "Film workshop", startsAt: "2027-01-10T02:45:00Z", endsAt: "2027-01-10T04:00:00Z",
          team: { id: "film", name: "Film crew" }, place: "Behia school", latitude: 12.841, longitude: 123.859,
          summary: "Three local youth\nmake a film.", bring: "Spare batteries", ask: { name: "Mark", phone: "09171234567" },
        },
      ],
    });

    await web.submit(base, { action: "hide" });
    expect(await schedule()).toEqual({ published: false });
  });

  test("an empty schedule can't be shown", async () => {
    const { show, schedule } = await admin();
    const response = await show();
    expect([response.status, (await response.text()).includes("Add a part first.")]).toEqual([400, true]);
    expect(await schedule()).toEqual({ published: false });
  });

  test("a part that moves says when it was, and forgets it when it moves back", async () => {
    const { add, edit, show, schedule } = await admin();
    const path = await add();
    await edit(path, { startsAt: "2027-01-10T10:30" });
    await show();
    // Moved while nobody could see it: nothing to say.
    expect((await schedule()).items[0].movedFrom).toBeUndefined();

    vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
    await edit(path, { startsAt: "2027-01-10T11:00" });
    expect(await schedule()).toMatchObject({ updatedAt: "2026-12-01T06:00:00Z", items: [{ startsAt: "2027-01-10T03:00:00Z", movedFrom: "2027-01-10T02:30:00Z" }] });
    await edit(path, { startsAt: "2027-01-10T11:15" });
    expect((await schedule()).items[0].movedFrom).toBe("2027-01-10T02:30:00Z");
    await edit(path, { startsAt: "2027-01-10T10:30" });
    expect((await schedule()).items[0].movedFrom).toBeUndefined();
  });

  test("a part that moves to another day says nothing: the app shows only the hour", async () => {
    const { add, edit, show, schedule } = await admin();
    const path = await add();
    await show();
    await edit(path, { startsAt: "2027-01-11T10:45", endsAt: "" });
    expect((await schedule()).items[0].movedFrom).toBeUndefined();
  });

  test("deleting a part takes it away, and a second tap does no harm", async () => {
    const { add, show, schedule, web } = await admin();
    const path = await add();
    await add({ title: "Lunch" });
    await show();
    vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
    for (let tap = 0; tap < 2; tap++) expect((await web.submit(`${path}/delete`, {})).headers.get("Location")).toBe(`${base}?done=deleted`);
    expect(await schedule()).toMatchObject({ updatedAt: "2026-12-01T06:00:00Z", items: [{ title: "Lunch" }] });
  });
});

describe("the form", () => {
  test("only a title and a start are needed", async () => {
    const { add, show, schedule } = await admin();
    await add(Object.fromEntries(Object.keys(film).filter((name) => !["title", "startsAt"].includes(name)).map((name) => [name, ""])));
    await show();
    const { id: _, ...item } = (await schedule()).items[0];
    expect(item).toEqual({ title: "Film workshop", startsAt: "2027-01-10T02:45:00Z" });
  });

  test.each([
    ["title", "", "Enter a title."],
    ["startsAt", "", "Pick when it starts."],
    ["startsAt", "2027-02-31T06:00", "Pick a date and time."],
    ["startsAt", "2027-02-10T10:45", "Pick a time during the trip"],
    ["startsAt", "2027-01-08T10:45", "Pick a time during the trip"],
    ["endsAt", "2027-01-10T10:00", "Pick an end after the start."],
    ["endsAt", "2027-02-10T12:00", "Pick a time during the trip"],
    ["teamId", "nope", "Pick a team from the list."],
    ["map", "school", "Paste two numbers"],
    ["place", "", "Name the place too"],
    ["askPhone", "0917", "too short"],
    ["askName", "", "Enter their name too."],
  ])("%s of “%s” is refused, and keeps what was typed", async (name, value, message) => {
    const { web, db } = await admin();
    const response = await web.submit(`${base}/new`, { ...film, [name]: value });
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain(message);
    expect(html).toContain("Spare batteries");
    expect(await db.select().from(schema.scheduleItem)).toEqual([]);
  });

  test("meeting early that morning is part of the first day", async () => {
    const { add } = await admin();
    await add({ startsAt: "2027-01-10T04:30", endsAt: "" });
  });

  test("the evening of the last day counts, the day after doesn't", async () => {
    const { add, web } = await admin();
    await add({ startsAt: "2027-01-12T19:00", endsAt: "2027-01-12T21:00" });
    expect((await web.submit(`${base}/new`, { ...film, startsAt: "2027-01-13T00:00", endsAt: "" })).status).toBe(400);
  });

  test("a double tap adds one part", async () => {
    const { web, db } = await admin();
    const newId = /name="newId" value="([^"]*)"/.exec(await (await web.get(`${base}/new`)).text())![1]!;
    const send = () => web.submit(`${base}/new`, { ...film, newId });
    const sent = [...(await Promise.all([send(), send()])), await send()];
    expect(sent.map((each) => each.headers.get("Location"))).toEqual(Array(3).fill(`${base}?done=saved`));
    expect(await db.select().from(schema.scheduleItem)).toHaveLength(1);
  });

  test("two people editing: the second is told, and keeps what they typed", async () => {
    const { web, add, edit, versionOf } = await admin();
    const path = await add();
    const version = await versionOf(path);
    await edit(path, { startsAt: "2027-01-10T11:00" });
    const second = await web.submit(path, { ...film, version, title: "Typo fixed" });
    expect([second.status, (await second.text()).includes("Typo fixed")]).toEqual([409, true]);
  });

  test("a part of another trip can't be opened, changed or deleted through this one", async () => {
    const { web, db, add } = await admin();
    const path = await add();
    await db.insert(schema.event).values({ ...trip, id: "camp" });
    const other = path.replace("behia", "camp");
    expect((await web.get(other)).status).toBe(404);
    expect((await web.submit(other, film)).status).toBe(404);
    await web.submit(`${other}/delete`, {});
    expect(await db.select().from(schema.scheduleItem)).toHaveLength(1);
    expect((await web.get("/admin/events/nope/schedule")).status).toBe(404);
  });
});

describe("with the trip's own page", () => {
  test("changing the schedule doesn't clash with trip details open in another tab", async () => {
    const { add, show, versionOf, edit } = await admin();
    const before = await versionOf("/admin/events/behia");
    const path = await add();
    await show();
    await edit(path, { startsAt: "2027-01-10T11:00" });
    expect(await versionOf("/admin/events/behia")).toBe(before);
  });

  test("a team the schedule uses can't be removed, and the page says why", async () => {
    const { add, web, versionOf, db } = await admin();
    await add();
    const form = { kind: "trip", title: "Behia", startsAt: "2027-01-10T06:00", endsAt: "2027-01-12T18:00", "team0-id": "film", "team0-name": "", version: await versionOf("/admin/events/behia") };
    const response = await web.submit("/admin/events/behia", form);
    expect([response.status, (await response.text()).includes("The schedule uses this team. Change that part first.")]).toEqual([400, true]);
    expect(await db.select().from(schema.eventRole)).toHaveLength(1);
  });

  test("moving the trip points out the parts left on the old dates", async () => {
    const { add, web, db } = await admin();
    await add();
    expect(await (await web.get("/admin/events/behia")).text()).toContain(`href="${base}"`);
    expect(await (await web.get("/admin/events/behia")).text()).not.toContain("outside the trip’s dates");
    await db.update(schema.event).set({ startsAt: new Date("2027-02-09T22:00:00Z"), endsAt: new Date("2027-02-12T10:00:00Z") }).where(eq(schema.event.id, "behia"));
    expect(await (await web.get("/admin/events/behia")).text()).toContain("1 part is outside the trip’s dates");
    expect(await (await web.get(base)).text()).toContain("Outside the trip’s dates");
  });
});
