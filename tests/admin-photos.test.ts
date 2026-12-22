import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { photoSizes } from "../src/stories/photos.ts";
import { anaForm, browser, setUp, withAna } from "./helpers/adminBrowser.ts";
import { fakeBreachCheck } from "./helpers/testApp.ts";

const start = new Date("2026-12-01T00:00:00Z");
const hour = 60 * 60 * 1000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  fakeBreachCheck();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A phone photo: turned on its side by a tag, with the place it was taken. */
const phonePhoto = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "#3a2a6b" } })
  .withExif({ IFD0: { Make: "SecretPhone" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "13/1 25/1 0/1" } })
  .withMetadata({ orientation: 6 })
  .jpeg()
  .toBuffer();

const mother = { people: "agreed", consentFrom: "Mother of the two girls", caption: "Songs by the shore" };

function photoForm(fields: Record<string, string> = mother, file: Uint8Array | undefined = phonePhoto) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  if (file) form.set("photo", new File([new Uint8Array(file)], "IMG_0042.jpg", { type: "image/jpeg" }));
  return form;
}

async function admin() {
  const { testApp, id } = await withAna();
  const { web } = await setUp(testApp);
  const { app, db } = testApp;
  await db.insert(schema.story).values({ id: "s1", kind: "trip", title: "Behia", paragraphs: ["Text."], publishedAt: start });
  const story = async () => (await (await app.request("/stories/s1")).json()) as any;
  /** Follows a link from the app's reply, as a phone would. */
  const open = (url: string) => app.request(url.slice(new URL(url).origin.length));
  return { testApp, app, db, web, story, open, adminId: id };
}
const path = "/admin/stories/s1/photos";

describe("adding a photo", () => {
  test("the app gets two sizes, upright, with the place and phone gone", async () => {
    // The photo we send really has all three.
    expect([(await sharp(phonePhoto).metadata()).orientation, phonePhoto.includes("SecretPhone")]).toEqual([6, true]);
    const { web, story, open } = await admin();
    expect((await web.submit(path, photoForm())).headers.get("Location")).toBe(`${path}?done=added`);

    const [item] = (await story()).media;
    expect(item).toMatchObject({ kind: "photo", caption: "Songs by the shore", hasConsent: true });
    for (const [url, width, height] of [[item.url, 600, 1200], [item.thumbnailURL, 200, 400]]) {
      const response = await open(url);
      expect([response.status, response.headers.get("Content-Type")]).toEqual([200, "image/jpeg"]);
      const bytes = Buffer.from(await response.arrayBuffer());
      const about = await sharp(bytes).metadata();
      expect([about.width, about.height, about.exif, about.xmp, about.orientation]).toEqual([width, height, undefined, undefined, undefined]);
      expect(bytes.includes("SecretPhone")).toBe(false);
    }
  });

  test("Home shows it, and a story needs no text once it has one", async () => {
    const { app, web, db, open } = await admin();
    await db.update(schema.story).set({ paragraphs: [], publishedAt: null });
    await web.submit(path, photoForm());
    const version = /name="version" value="([^"]*)"/.exec(await (await web.get("/admin/stories/s1")).text())![1]!;
    expect((await web.submit("/admin/stories/s1", { kind: "trip", title: "Behia", version, action: "publish" })).status).toBe(303);

    const { latestStory } = (await (await app.request("/home")).json()) as any;
    expect((await open(latestStory.imageURL)).status).toBe(200);
  });

  test("who agreed, when and which admin are kept, shown to admins and never sent to the app", async () => {
    const { app, web, db, adminId } = await admin();
    await web.submit(path, photoForm());
    expect(await db.select().from(schema.photo)).toMatchObject([{ storyId: "s1", consentFrom: "Mother of the two girls", addedBy: adminId, addedAt: start }]);
    const page = await (await web.get(path)).text();
    for (const each of ["Mother of the two girls", "Ana", "Dec 1, 2026"]) expect(page).toContain(each);
    for (const each of ["/stories", "/stories/s1", "/home"]) expect(await (await app.request(each)).text()).not.toContain("Mother of");
  });

  test("a photo with nobody in it needs no name", async () => {
    const { web, db, story } = await admin();
    await web.submit(path, photoForm({ people: "none" }));
    expect(await db.select({ from: schema.photo.consentFrom }).from(schema.photo)).toEqual([{ from: null }]);
    expect((await story()).media).toHaveLength(1);
  });

  test.each([
    ["no answer about people", photoForm({ consentFrom: "Mother" }), "Say who is in the photo."],
    ["agreed without a name", photoForm({ people: "agreed", consentFrom: "  " }), "Write who agreed."],
    ["nobody in it, but someone agreed", photoForm({ ...mother, people: "none" }), "You said nobody can be recognized"],
    ["no file", photoForm(mother, new Uint8Array()), "Choose a photo."],
    ["a PDF", photoForm(mother, Buffer.from("%PDF-1.7 hello")), "Choose a JPEG or PNG photo."],
    ["an SVG", photoForm(mother, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>")), "Choose a JPEG or PNG photo."],
    ["half a photo", photoForm(mother, phonePhoto.subarray(0, phonePhoto.length / 2)), "We couldn’t read that photo."],
  ])("%s is refused and what was typed stays", async (_, form, message) => {
    const { web, db } = await admin();
    const response = await web.submit(path, form);
    const html = await response.text();
    expect([response.status, html.includes(message)]).toEqual([400, true]);
    if (form.get("caption")) expect(html).toContain("Songs by the shore");
    expect(await db.select().from(schema.photo)).toEqual([]);
  });

  test("a small file that unpacks into a huge picture is refused", async () => {
    const { web } = await admin();
    const bomb = await sharp({ create: { width: 12_000, height: 6_000, channels: 3, background: "white" } }).png().toBuffer();
    const response = await web.submit(path, photoForm(mother, bomb));
    expect([response.status, (await response.text()).includes("65 megapixels")]).toEqual([400, true]);
  });

  test("a full-size photo from a 50 or 64-megapixel phone is fine", async () => {
    for (const [width, height] of [[8192, 6144], [9248, 6936]] as const) {
      const big = await sharp({ create: { width, height, channels: 3, background: "teal" } }).jpeg().toBuffer();
      expect(await photoSizes(big)).toHaveProperty("large");
    }
  });

  test("a Samsung photo with a harmless mistake in its header is fine", async () => {
    const samsung = Buffer.from(phonePhoto);
    const scan = samsung.lastIndexOf(Buffer.from([0xff, 0xda]));
    // The scan's last coefficient: 63 in a correct file, 0 in theirs.
    samsung[scan + 2 + samsung.readUInt16BE(scan + 2) - 2] = 0;
    expect(await photoSizes(samsung)).toHaveProperty("large");
  });

  test("a failed save never puts the photo or the name in the log", async () => {
    const { web, db } = await admin();
    await db.execute(sql`alter table photo add constraint disk_full check (false)`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await web.submit(path, photoForm())).status).toBe(500);
    const logged = log.mock.calls.flat().join("\n");
    log.mockRestore();
    expect(logged).toContain("POST /admin/stories/s1/photos");
    expect(logged).toContain("23514");
    expect(logged).toMatch(/\n\s+at /);
    expect(logged).not.toContain("Mother");
    expect(logged.length).toBeLessThan(5000);
  });

  test("a file over 20 MB is refused with a page, not code", async () => {
    const { web } = await admin();
    const response = await web.submit(path, photoForm(mother, new Uint8Array(21 * 1024 * 1024)));
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("smaller than 20 MB");
  });

  test("a double tap adds it once, and two photos at the same moment both stay", async () => {
    const { web, db, story } = await admin();
    const newId = async () => /name="newId" value="([^"]*)"/.exec(await (await web.get(path)).text())![1]!;
    const [first, second] = [await newId(), await newId()];
    const sent = await Promise.all([first, first, second].map((id) => web.submit(path, photoForm({ ...mother, newId: id }))));
    expect(sent.map((each) => each.status)).toEqual([303, 303, 303]);
    expect(await db.select({ id: schema.photo.id }).from(schema.photo)).toHaveLength(2);
    expect((await story()).media).toHaveLength(2);
  });

  test("a story holds 20 photos", async () => {
    const { web, db } = await admin();
    const media = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, kind: "photo" as const, url: `https://example.com/${i}.jpg`, hasConsent: true }));
    await db.update(schema.story).set({ media });
    const response = await web.submit(path, photoForm());
    expect([response.status, (await response.text()).includes("20 photos")]).toEqual([400, true]);
    expect(await db.select().from(schema.photo)).toEqual([]);
  });

  test("adding a photo doesn't get in the way of text open in another tab", async () => {
    const { web } = await admin();
    const version = /name="version" value="([^"]*)"/.exec(await (await web.get("/admin/stories/s1")).text())![1]!;
    await web.submit(path, photoForm());
    expect((await web.submit("/admin/stories/s1", { kind: "trip", title: "New", body: "Text.", version, action: "save" })).status).toBe(303);
  });
});

describe("the photo's link", () => {
  test("stays the same for hours, then stops working", async () => {
    const { web, story, open } = await admin();
    await web.submit(path, photoForm());
    const { url } = (await story()).media[0];
    vi.setSystemTime(start.getTime() + 5 * hour);
    expect((await story()).media[0].url).toBe(url);
    vi.setSystemTime(start.getTime() + 13 * hour);
    expect((await open(url)).status).toBe(404);
    expect((await open((await story()).media[0].url)).status).toBe(200);
  });

  test("can't be changed to another photo, size or time", async () => {
    const { web, story, open, app } = await admin();
    await web.submit(path, photoForm());
    const { url } = (await story()).media[0];
    const link = new URL(url);
    const changed = [
      url.replace("/large", "/small"),
      url.replace(link.searchParams.get("until")!, String(Number(link.searchParams.get("until")) + 1)),
      url.replace(/\/photos\/[^/]+/, `/photos/${crypto.randomUUID()}`),
      url.slice(0, -1),
      `${link.origin}${link.pathname}`,
    ];
    for (const each of changed) expect((await open(each)).status, each).toBe(404);
    expect((await app.request(link.pathname + link.search)).status).toBe(200);
  });

  test("stops at once when the story is taken down or the photo is deleted", async () => {
    const { web, db, story, open } = await admin();
    await web.submit(path, photoForm());
    const { url } = (await story()).media[0];
    await db.update(schema.story).set({ publishedAt: null });
    expect((await open(url)).status).toBe(404);
    await db.update(schema.story).set({ publishedAt: start });
    const [row] = await db.select({ id: schema.photo.id }).from(schema.photo);

    for (let tap = 0; tap < 2; tap++) expect((await web.submit(`${path}/${row!.id}/delete`, {})).headers.get("Location")).toBe(`${path}?done=deleted`);

    expect((await open(url)).status).toBe(404);
    expect((await story()).media).toEqual([]);
    expect(await db.select().from(schema.photo)).toEqual([]);
  });
});

describe("who gets in", () => {
  test("a stranger's upload is refused before the server reads it", async () => {
    const { app } = await admin();
    let megabytes = 0;
    const body = new ReadableStream({
      pull(stream) {
        if (megabytes === 19) return stream.close();
        megabytes++;
        stream.enqueue(new Uint8Array(1024 * 1024));
      },
    }, { highWaterMark: 0 });
    const headers = { Origin: "http://localhost:3000", "Transfer-Encoding": "chunked", "Content-Type": "multipart/form-data; boundary=x" };
    const response = await app.request(path, { method: "POST", body, headers, duplex: "half" } as RequestInit);
    expect([response.status, megabytes]).toEqual([401, 0]);
  });

  test("a camp on one Wi-Fi can load its photos", async () => {
    const { web, db, story, open } = await admin();
    await web.submit(path, photoForm());
    const { url } = (await story()).media[0];
    await open(url);
    await db.update(schema.throttle).set({ count: 1000 });
    expect((await open(url)).status).toBe(200);
  });

  test("the photo pages need the password and the code", async () => {
    const { testApp, web, db } = await admin();
    await web.submit(path, photoForm());
    const [row] = await db.select({ id: schema.photo.id }).from(schema.photo);
    const passwordOnly = browser(testApp);
    await passwordOnly.submit("/admin/sign-in", anaForm);
    for (const visitor of [browser(testApp), passwordOnly]) {
      for (const each of [path, `${path}/${row!.id}`]) expect((await visitor.get(each)).status).toBe(303);
      expect((await visitor.submit(path, photoForm())).status).toBe(401);
      expect((await visitor.submit(`${path}/${row!.id}/delete`, {})).status).toBe(401);
    }
    expect((await web.submit(path, photoForm(), "https://evil.example")).status).toBe(403);
    expect(await db.select({ id: schema.photo.id }).from(schema.photo)).toEqual([row]);
    // An admin sees the photo even while the story is a draft.
    await db.update(schema.story).set({ publishedAt: null });
    expect((await web.get(`${path}/${row!.id}`)).headers.get("Content-Type")).toBe("image/jpeg");
  });

  test("a story that isn't there is a 404", async () => {
    const { web } = await admin();
    expect((await web.get("/admin/stories/nope/photos")).status).toBe(404);
    expect((await web.submit("/admin/stories/nope/photos", photoForm())).status).toBe(404);
  });

  test("the record of who agreed outlives the admin's account, without their name", async () => {
    const { web, db, adminId } = await admin();
    await web.submit(path, photoForm());
    await db.delete(schema.user).where(eq(schema.user.id, adminId));
    expect(await db.select({ from: schema.photo.consentFrom, by: schema.photo.addedBy }).from(schema.photo)).toEqual([{ from: "Mother of the two girls", by: null }]);
  });
});
