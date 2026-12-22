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

const trip = {
  kind: "trip",
  title: "Behia Mission Trip",
  place: "Bagatao Island",
  travelTime: "1 hr by boat",
  startsAt: "2027-01-10T06:00",
  endsAt: "2027-01-12T18:00",
  fee: "₱1,500",
  payBy: "2027-01-05",
  capacity: "34",
  summary: "Three days with the families.",
  background: "First.\r\n\r\nSecond.",
  people: "1,200",
  locationName: "Behia",
  locationArea: "Magallanes, Sorsogon",
  locationMap: "(12.8301, 123.8202)",
  covers: "Boat\r\nMeals\r\n\r\nBilleting\r\nInsurance",
  notCovered: "Bus to Magallanes",
  bringList: "Water bottle\r\nwater  bottle\r\nBible",
  meetupTown: "Magallanes",
  meetupPoint: "Magallanes port",
  meetupAt: "2027-01-10T05:30",
  meetupMap: "12.827, 123.836",
  leadName: "Mark",
  leadPhone: "+63 917 123 4567",
  "team0-name": "Kids' camp",
  "team0-summary": "Songs and games",
  "team0-icon": "kids",
  "team0-slots": "10",
  "team2-name": "Anywhere",
};

async function admin() {
  const { testApp, token } = await withAna();
  const { web } = await setUp(testApp);
  const { db, app } = testApp;
  const json = async (path: string, as?: string) =>
    (await app.request(path, as ? { headers: { Authorization: `Bearer ${as}` } } : {})).json() as Promise<any>;
  const create = async (form: Record<string, string> = {}) => {
    const response = await web.submit("/admin/events/new", { ...trip, action: "publish", ...form });
    expect(response.status, await response.clone().text()).toBe(303);
    const path = response.headers.get("Location")!.split("?")[0]!;
    return { path, id: path.split("/").at(-1)! };
  };
  const hidden = async (path: string) =>
    Object.fromEntries([...(await (await web.get(path)).text()).matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((each) => [each[1]!, each[2]!]));
  /** Opens the page and sends its form, the way a person does. */
  const edit = async (path: string, form: Record<string, string> = {}) => web.submit(path, { ...trip, ...(await hidden(path)), action: "save", ...form });
  const register = (eventId: string, userId: string, more = {}) =>
    db.insert(schema.registration).values({ eventId, userId, status: "going", ...more }).returning();
  const saved = async (id: string) => (await db.select().from(schema.event).where(eq(schema.event.id, id)))[0]!;
  return { testApp, db, web, token, json, create, edit, hidden, register, saved };
}

test.each(["/admin/events", "/admin/events/new", "/admin/events/e1"])("%s needs the password and the code", async (path) => {
  const { testApp } = await withAna();
  await setUp(testApp);
  await testApp.db.insert(schema.event).values({ id: "e1", kind: "trip", title: "Before", startsAt: start });
  const passwordOnly = browser(testApp);
  await passwordOnly.submit("/admin/sign-in", anaForm);
  for (const [visitor, next] of [[browser(testApp), "/admin/sign-in"], [passwordOnly, "/admin/code"]] as const) {
    expect((await visitor.get(path)).headers.get("Location")).toBe(next);
    expect((await visitor.submit(path, { ...trip, action: "publish" })).status).toBe(401);
  }
  expect(await testApp.db.select({ title: schema.event.title, at: schema.event.publishedAt }).from(schema.event)).toEqual([{ title: "Before", at: null }]);
});

describe("what the app gets", () => {
  test("a published trip has everything typed, in Manila time", async () => {
    const { create, json } = await admin();
    const { id } = await create();

    expect(await json(`/events/${id}`)).toEqual({
      event: {
        id, kind: "trip", title: "Behia Mission Trip", place: "Bagatao Island", travelTime: "1 hr by boat",
        startsAt: "2027-01-09T22:00:00Z", endsAt: "2027-01-12T10:00:00Z",
        fee: { amountMinor: 150000, currency: "PHP" }, payBy: "2027-01-04T16:00:00Z", capacity: 34, registeredCount: 0, status: "open",
      },
      summary: "Three days with the families.",
      background: "First.\n\nSecond.",
      photos: [],
      roles: [
        { id: "kids-camp", name: "Kids' camp", summary: "Songs and games", icon: "kids", slotsLeft: 10 },
        // "anywhere" already means "Wherever I'm needed" when registering.
        { id: "anywhere-2", name: "Anywhere", summary: "" },
      ],
      people: 1200,
      location: { name: "Behia", area: "Magallanes, Sorsogon", latitude: 12.8301, longitude: 123.8202 },
      covers: [
        { id: "boat", name: "Boat", icon: "boat" },
        { id: "meals", name: "Meals", icon: "meals" },
        { id: "billeting", name: "Billeting", icon: "stay" },
        { id: "insurance", name: "Insurance" },
      ],
      notCovered: "Bus to Magallanes",
      bringList: ["Water bottle", "Bible"],
    });
  });

  test("someone going sees where to meet and the lead's phone", async () => {
    const { create, json, register, token, db } = await admin();
    const { id } = await create();
    const [me] = await db.select().from(schema.user);
    await register(id, me!.id);

    expect((await json(`/events/${id}`, token)).meetup).toEqual({ point: "Magallanes port", time: "5:30 AM" });
    expect(await json("/me/trips", token)).toMatchObject([
      { meetup: { point: "Magallanes port", startsAt: "2027-01-09T21:30:00Z", latitude: 12.827, longitude: 123.836 }, lead: { name: "Mark", phone: "09171234567" } },
    ]);
  });

  test("a draft stays out of the app, and stopping registration closes it", async () => {
    const { web, create, edit, json } = await admin();
    const { path } = await create({ action: "save" });
    expect(await json("/events")).toEqual([]);
    expect(await (await web.get("/admin/events")).text()).toContain("Draft, not in the app");

    await edit(path, { action: "publish", closed: "yes" });
    expect(await json("/events")).toMatchObject([{ status: "closed" }]);
  });

  test("empty optional fields are left out: no fee means free", async () => {
    const { create, json } = await admin();
    const { id } = await create(Object.fromEntries(Object.keys(trip).filter((name) => !["kind", "title", "startsAt", "endsAt"].includes(name)).map((name) => [name, ""])));
    const detail = await json(`/events/${id}`);
    expect(detail).toEqual({
      event: { id, kind: "trip", title: "Behia Mission Trip", startsAt: "2027-01-09T22:00:00Z", endsAt: "2027-01-12T10:00:00Z", registeredCount: 0, status: "open" },
      summary: "", background: "", photos: [], roles: [], covers: [], bringList: [],
    });
  });
});

describe("the form", () => {
  test("opening a trip and saving it changes nothing", async () => {
    const { web, create, saved, db } = await admin();
    const { id, path } = await create();
    const before = [await saved(id), await db.select().from(schema.eventRole)];
    const html = await (await web.get(path)).text();
    const decode = (text: string) => text.replaceAll("&#39;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    const form: Record<string, string> = { action: "save" };
    for (const [tag] of html.matchAll(/<input [^>]*>/g)) {
      if (tag.includes('type="checkbox"')) continue;
      form[/name="([^"]*)"/.exec(tag)![1]!] = decode(/value="([^"]*)"/.exec(tag)?.[1] ?? "");
    }
    for (const each of html.matchAll(/<textarea [^>]*name="([^"]*)"[^>]*>\n([^<]*)</g)) form[each[1]!] = decode(each[2]!);
    for (const each of html.matchAll(/<select [^>]*name="([^"]*)"[^>]*>(.*?)<\/select>/gs)) form[each[1]!] = /value="([^"]*)" selected/.exec(each[2]!)?.[1] ?? "";

    expect((await web.submit(path, form)).status).toBe(303);
    expect([await saved(id), await db.select().from(schema.eventRole)]).toEqual(before);
  });

  test.each([
    ["title", " ", "Enter a title."],
    ["startsAt", "", "Pick when it starts."],
    ["startsAt", "0027-01-10T06:00", "Check the year."],
    ["startsAt", "2027-02-31T06:00", "Pick a date and time."],
    ["endsAt", "", "Pick when it ends."],
    ["endsAt", "2027-01-10T05:00", "Pick an end after the start."],
    ["fee", "1500.50", "Use whole pesos"],
    ["fee", "-5", "Use whole pesos"],
    ["payBy", "2027-01-11", "Pick a day before it starts."],
    ["capacity", "0", "Enter a number from 1"],
    ["capacity", "many", "Enter a number from 1"],
    ["locationMap", "Behia", "Paste two numbers"],
    ["locationMap", "123.82, 12.83", "Paste two numbers"],
    ["locationMap", "", "Add the map point too"],
    ["locationName", "", "Name the place too"],
    ["meetupAt", "", "Pick when to meet."],
    ["meetupAt", "2027-01-10T07:00", "Pick a time in the 24 hours before it starts."],
    ["meetupAt", "2027-01-03T05:30", "Pick a time in the 24 hours before it starts."],
    ["meetupPoint", "", "Enter where to meet."],
    ["leadPhone", "0917", "too short"],
    ["leadName", "", "Enter the lead’s name too."],
    ["bringList", "!!!", "Start each line with a word."],
    ["team0-name", "", "Name this team"],
    ["team0-slots", "-1", "Enter a number from 1"],
    ["team0-icon", "nope", "Pick a picture."],
  ])("%s of “%s” is refused, and keeps what was typed", async (name, value, message) => {
    const { web, db } = await admin();
    const response = await web.submit("/admin/events/new", { ...trip, [name]: value, action: "publish" });
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(html).toContain(message);
    expect(html).toContain("Bus to Magallanes");
    expect(await db.select().from(schema.event)).toEqual([]);
  });

  test("a double tap on Publish makes one trip with its teams", async () => {
    const { web, db, hidden } = await admin();
    const { newId } = await hidden("/admin/events/new");
    const send = () => web.submit("/admin/events/new", { ...trip, newId: newId!, action: "publish" });
    const sent = [...(await Promise.all([send(), send()])), await send()];
    expect(sent.map((each) => each.headers.get("Location"))).toEqual(Array(3).fill(`/admin/events/${newId}?done=published`));
    expect(await db.select().from(schema.eventRole)).toHaveLength(2);
  });

  test("two people editing: the second is told, even when only a team changed", async () => {
    const { web, create, edit, hidden, db } = await admin();
    const { path } = await create();
    const old = await hidden(path);
    expect((await edit(path, { "team0-slots": "5" })).status).toBe(303);

    const second = await web.submit(path, { ...trip, ...old, title: "Typo fixed", action: "save" });
    expect(second.status).toBe(409);
    expect(await second.text()).toContain("Typo fixed");
    expect(await db.select({ title: schema.event.title }).from(schema.event)).toEqual([{ title: "Behia Mission Trip" }]);
  });
});

describe("teams", () => {
  test("a renamed team keeps its people, and one nobody picked can go", async () => {
    const { create, edit, register, db } = await admin();
    const { id, path } = await create();
    const [me] = await db.select().from(schema.user);
    await register(id, me!.id, { roleId: "kids-camp" });

    // The page closes the gap, so the second team is now in row 1.
    expect((await edit(path, { "team0-name": "Children", "team1-name": "", "team2-name": "" })).status).toBe(303);
    expect(await db.select().from(schema.eventRole)).toMatchObject([{ id: "kids-camp", name: "Children" }]);
  });

  test("a team someone picked can't be removed", async () => {
    const { create, edit, register, db } = await admin();
    const { id, path } = await create();
    const [me] = await db.select().from(schema.user);
    await register(id, me!.id, { roleId: "kids-camp", status: "cancelled" });

    const response = await edit(path, { "team0-name": "", title: "New title", "team1-name": "Anywhere", "team2-name": "" });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Someone picked this team, so it can’t be removed.");
    expect(await db.select().from(schema.eventRole)).toHaveLength(2);
    expect(await db.select({ title: schema.event.title }).from(schema.event)).toEqual([{ title: "Behia Mission Trip" }]);
  });

  test("Back, edit and save again keeps the teams people picked", async () => {
    const { web, hidden, register, db } = await admin();
    const { newId } = await hidden("/admin/events/new");
    const form = { ...trip, newId: newId!, action: "publish" };
    await web.submit("/admin/events/new", form);
    const [me] = await db.select().from(schema.user);
    await register(newId!, me!.id, { roleId: "kids-camp" });

    const again = await web.submit("/admin/events/new", { ...form, title: "Better title" });
    expect(again.status).toBe(409);
    const version = /name="version" value="([^"]*)"/.exec(await again.text())![1]!;
    expect((await web.submit(`/admin/events/${newId}`, { ...trip, title: "Better title", version, action: "save" })).status).toBe(303);
    expect(await db.select({ id: schema.eventRole.id }).from(schema.eventRole).orderBy(schema.eventRole.position)).toEqual([{ id: "kids-camp" }, { id: "anywhere-2" }]);
  });
});

describe("once people registered", () => {
  async function registered() {
    const tools = await admin();
    const { id, path } = await tools.create();
    const [me] = await tools.db.select().from(schema.user);
    const other = await signedIn(tools.testApp, ben);
    await tools.register(id, me!.id);
    await tools.register(id, other.id, { status: "cancelled" });
    // The form as the page shows it, with the teams in the first rows.
    const form = { "team1-name": "Anywhere", "team2-name": "" };
    return { ...tools, id, path, change: (more: Record<string, string>) => tools.edit(path, { ...form, ...more }) };
  }

  test.each([
    ["startsAt", { startsAt: "2027-01-10T05:45" }],
    ["endsAt", { endsAt: "2027-01-13T18:00" }],
    ["fee", { fee: "1800" }],
    ["payBy", { payBy: "2027-01-06" }],
    ["the meeting time", { meetupAt: "2027-01-10T03:00" }],
    ["the meeting place", { meetupPoint: "Bulan port" }],
    ["taking it down", { action: "take-down" }],
  ])("%s needs a tick that you'll tell them", async (_, more) => {
    const { change, saved, id } = await registered();
    const before = await saved(id);

    const refused = await change(more);
    const html = await refused.text();
    expect(refused.status).toBe(400);
    expect(html).toContain("1 person is registered");
    expect(html).toContain("Tick the box");
    expect(await saved(id)).toEqual(before);

    expect((await change({ ...more, told: "yes" })).status).toBe(303);
    expect(await saved(id)).not.toEqual(before);
  });

  test("adding a meeting point for the first time needs no tick", async () => {
    const { change, db, id } = await registered();
    await db.update(schema.event).set({ meetupPoint: null, meetupAt: null, meetupTime: null }).where(eq(schema.event.id, id));
    expect((await change({})).status).toBe(303);
  });

  test("other changes need no tick", async () => {
    const { change } = await registered();
    expect((await change({ summary: "New words", capacity: "40" })).status).toBe(303);
  });

  test.each(["going", "cancelled"] as const)("an end in the past is refused with someone %s: the nightly job would delete the receipts", async (status) => {
    const { change, saved, id, db } = await registered();
    await db.update(schema.registration).set({ status });
    const response = await change({ startsAt: "2026-01-10T06:00", endsAt: "2026-01-12T18:00", payBy: "", meetupAt: "2026-01-10T05:30", told: "yes" });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("This day has passed.");
    expect((await saved(id)).endsAt).toEqual(new Date("2027-01-12T10:00:00Z"));
  });
});

test("taking down a trip nobody joined needs no tick", async () => {
  const { create, edit, json } = await admin();
  const { path } = await create();
  expect((await edit(path, { action: "take-down" })).status).toBe(303);
  expect(await json("/events")).toEqual([]);
});
