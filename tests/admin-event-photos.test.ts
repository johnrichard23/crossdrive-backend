import { eq } from "drizzle-orm";
import sharp from "sharp";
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

const picture = await sharp({ create: { width: 1600, height: 800, channels: 3, background: "teal" } }).jpeg().toBuffer();

function photoForm(fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ people: "agreed", consentFrom: "Mother of the two girls", ...fields })) form.set(name, value);
  form.set("photo", new File([new Uint8Array(picture)], "a.jpg", { type: "image/jpeg" }));
  return form;
}

async function admin() {
  const { testApp, token, id: userId } = await withAna();
  const { web } = await setUp(testApp);
  const { app, db } = testApp;
  await db.insert(schema.event).values({ id: "e1", kind: "trip", title: "Behia", startsAt: new Date("2027-01-10T00:00:00Z"), endsAt: new Date("2027-01-12T00:00:00Z"), publishedAt: start });
  await db.insert(schema.ministry).values({ id: "m1", kind: "bibleStudy", name: "Gatbo", publishedAt: start });
  await db.insert(schema.registration).values({ eventId: "e1", userId, status: "going" });
  const json = async (path: string) => (await (await app.request(path, { headers: { Authorization: `Bearer ${token}` } })).json()) as any;
  const open = (url: string) => app.request(url.slice(new URL(url).origin.length));
  const idIn = (url: string) => new URL(url).pathname.split("/")[2]!;
  const add = async (path: string, fields: Record<string, string> = {}) => {
    const newId = crypto.randomUUID();
    const response = await web.submit(path, photoForm({ ...fields, newId }));
    expect(response.status, await response.clone().text()).toBe(303);
    return newId;
  };
  return { testApp, app, db, web, json, open, idIn, add };
}

const trip = "/admin/events/e1/photos";
const gatbo = "/admin/ministries/m1/photos";
const both = [
  { path: trip, table: schema.event, read: "/events/e1", edit: "/admin/events/e1" },
  { path: gatbo, table: schema.ministry, read: "/ministries/m1", edit: "/admin/ministries/m1" },
] as const;

test("a trip's first photo is its cover in the list, on its page, on Home and in My Trips", async () => {
  const { json, open, idIn, add } = await admin();
  const first = await add(trip);
  const second = await add(trip);
  const detail = await json("/events/e1");
  const covers = [(await json("/events"))[0].heroImageURL, detail.event.heroImageURL, (await json("/home")).nextTrip.event.heroImageURL, (await json("/me/trips"))[0].event.heroImageURL];
  expect(covers.map(idIn)).toEqual([first, first, first, first]);
  expect(detail.photos.map(idIn)).toEqual([first, second]);
  const about = await sharp(Buffer.from(await (await open(covers[0])).arrayBuffer())).metadata();
  expect([about.width, about.height]).toEqual([1200, 600]);
});

test("a story's next trip shows the cover too", async () => {
  const { json, idIn, add, db } = await admin();
  const cover = await add(trip);
  await db.insert(schema.story).values({ id: "s1", kind: "trip", title: "Songs", paragraphs: ["Text."], publishedAt: start });
  expect(idIn((await json("/stories/s1")).nextTrip.heroImageURL)).toBe(cover);
});

test("a ministry's first photo is its cover, and its page has them all with captions", async () => {
  const { json, open, idIn, add } = await admin();
  const first = await add(gatbo, { caption: "Bible study on Sunday" });
  const second = await add(gatbo);
  const [card] = await json("/ministries");
  expect(idIn(card.imageURL)).toBe(first);
  expect(card.photos.map(idIn)).toEqual([first, second]);
  const { photos } = await json("/ministries/m1");
  expect(photos.map((each: any) => [idIn(each.url), each.caption])).toEqual([[first, "Bible study on Sunday"], [second, ""]]);
  for (const url of [card.imageURL, ...card.photos, ...photos.map((each: any) => each.url)]) expect((await open(url)).status).toBe(200);
});

test("a photo added here wins over an old web link, which stays the cover without one", async () => {
  const { json, idIn, add, db } = await admin();
  const old = "https://images.example.com/old.jpg";
  await db.update(schema.event).set({ heroImageUrl: old });
  await db.update(schema.ministry).set({ imageUrl: old, imageHasConsent: true });
  expect([(await json("/events"))[0].heroImageURL, (await json("/ministries"))[0].imageURL]).toEqual([old, old]);
  const [ours, theirs] = [await add(trip), await add(gatbo)];
  expect([(await json("/events"))[0].heroImageURL, (await json("/ministries"))[0].imageURL].map(idIn)).toEqual([ours, theirs]);
});

test("the cover leads a ministry's photos even when old web photos are there", async () => {
  const { json, add, db } = await admin();
  const web = ["https://images.example.com/1.jpg", "https://images.example.com/2.jpg"];
  await db.update(schema.ministry).set({ photos: web.map((url) => ({ url, hasConsent: true })) });
  const ours = await add(gatbo);
  const [card] = await json("/ministries");
  expect(card.photos[0]).toContain(ours);
  expect(card.photos.slice(1)).toEqual(web);
});

test("a story's uploaded photo is its cover, even after an old web photo or a film", async () => {
  const { json, add, db, web, idIn } = await admin();
  const media = [
    { id: "f", kind: "video" as const, url: "https://youtu.be/abc", hasConsent: true },
    { id: "w", kind: "photo" as const, url: "https://images.example.com/old.jpg", hasConsent: true },
  ];
  await db.insert(schema.story).values({ id: "s1", kind: "trip", title: "Songs", paragraphs: ["Text."], publishedAt: start, media });
  const page = "/admin/stories/s1/photos";
  const first = await add(page);
  const cover = async () => idIn((await json("/home")).latestStory.imageURL);
  const html = async () => (await web.get(page)).text();
  expect(await cover()).toBe(first);
  expect(await html()).toContain("<strong>Cover</strong>");
  expect(await html()).not.toContain("Make this the cover");
  const second = await add(page);
  await web.submit(`${page}/${second}/cover`, {});
  expect(await cover()).toBe(second);
  expect((await json("/stories/s1")).media.map((each: any) => each.id)).toEqual([second, first, "f", "w"]);
});

describe.each(both)("$path", ({ path, table, read, edit }) => {
  test("another photo can become the cover", async () => {
    const { web, json, idIn, add } = await admin();
    const [first, second, third] = [await add(path), await add(path), await add(path)];
    for (let tap = 0; tap < 2; tap++) expect((await web.submit(`${path}/${third}/cover`, {})).headers.get("Location")).toBe(`${path}?done=cover`);
    const order = (await json(read)).photos.map((each: any) => idIn(each.url ?? each));
    expect(order).toEqual([third, first, second]);
    const html = await (await web.get(path)).text();
    expect(html.indexOf(third)).toBeLessThan(html.indexOf(first));
    expect(html.match(/<strong>Cover<\/strong>/g)).toHaveLength(1);
  });

  test("nobody's name reaches the app, and the record is kept", async () => {
    const { json, add, db, web } = await admin();
    await add(path);
    expect(JSON.stringify(await json(read))).not.toContain("Mother");
    expect(await db.select({ from: schema.photo.consentFrom, story: schema.photo.storyId }).from(schema.photo)).toEqual([{ from: "Mother of the two girls", story: null }]);
    expect(await (await web.get(path)).text()).toContain("Mother of the two girls");
  });

  test("the link stops when it's taken down or the photo is deleted", async () => {
    const { json, open, add, db, web } = await admin();
    const id = await add(path);
    const [first] = (await json(read)).photos;
    const url = first.url ?? first;
    await db.update(table).set({ publishedAt: null });
    expect((await open(url)).status).toBe(404);
    // An admin still sees it.
    expect((await web.get(`${path}/${id}`)).headers.get("Content-Type")).toBe("image/jpeg");
    await db.update(table).set({ publishedAt: start });
    expect((await open(url)).status).toBe(200);
    await web.submit(`${path}/${id}/delete`, {});
    expect((await open(url)).status).toBe(404);
    expect((await json(read)).photos).toEqual([]);
    expect(await db.select().from(schema.photo)).toEqual([]);
  });

  test("no answer about consent is refused", async () => {
    const { web, db } = await admin();
    const response = await web.submit(path, photoForm({ consentFrom: "" }));
    expect([response.status, (await response.text()).includes("Write who agreed.")]).toEqual([400, true]);
    expect(await db.select().from(schema.photo)).toEqual([]);
  });

  test("a big photo gets through, and one over 20 MB gets a page", async () => {
    const { web } = await admin();
    const sized = (megabytes: number) => {
      const form = photoForm();
      form.set("photo", new File([new Uint8Array(picture), new Uint8Array(megabytes * 1024 * 1024)], "a.jpg"));
      return form;
    };
    expect((await web.submit(path, sized(3))).status).toBe(303);
    expect((await web.submit(path, sized(21))).status).toBe(413);
  });

  test("adding a photo doesn't clash with details open in another tab", async () => {
    const { web, add } = await admin();
    const version = async () => /name="version" value="([^"]*)"/.exec(await (await web.get(edit)).text())![1];
    const before = await version();
    await add(path);
    expect(await version()).toBe(before);
    expect(await (await web.get(edit)).text()).toContain(`href="${path}"`);
  });

  test("the pages need the password and the code", async () => {
    const { testApp, add, db } = await admin();
    const [first, second] = [await add(path), await add(path)];
    const passwordOnly = browser(testApp);
    await passwordOnly.submit("/admin/sign-in", anaForm);
    for (const visitor of [browser(testApp), passwordOnly]) {
      for (const each of [path, `${path}/${first}`]) expect((await visitor.get(each)).status).toBe(303);
      for (const each of [path, `${path}/${second}/cover`, `${path}/${first}/delete`]) expect((await visitor.submit(each, photoForm())).status).toBe(401);
    }
    const [row] = await db.select({ photos: table.photos }).from(table as typeof schema.event);
    expect(row!.photos.map((each) => each.url)).toEqual([`photo:${first}`, `photo:${second}`]);
  });

  test("a photo of something else can't be opened, moved or deleted here", async () => {
    const { web, db, add } = await admin();
    const other = await add(path === trip ? gatbo : trip);
    expect((await web.get(`${path}/${other}`)).status).toBe(404);
    await web.submit(`${path}/${other}/cover`, {});
    await web.submit(`${path}/${other}/delete`, {});
    expect(await db.select({ id: schema.photo.id }).from(schema.photo).where(eq(schema.photo.id, other))).toHaveLength(1);
    expect((await web.get(path.replace(/[em]1/, "nope"))).status).toBe(404);
    expect((await web.submit(path.replace(/[em]1/, "nope"), photoForm())).status).toBe(404);
  });
});

test("the database refuses a photo that belongs to nothing, or to two things", async () => {
  const { db } = await admin();
  const bytes = { large: Buffer.from("x"), small: Buffer.from("x") };
  await expect(db.insert(schema.photo).values({ id: "p1", ...bytes })).rejects.toThrow();
  await expect(db.insert(schema.photo).values({ id: "p2", eventId: "e1", ministryId: "m1", ...bytes })).rejects.toThrow();
});
