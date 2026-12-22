import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runNationJob } from "../src/nations/job.ts";
import * as schema from "../src/db/schema.ts";
import { group, fakeJoshuaProject, philippines, testKey } from "./helpers/fakeJoshuaProject.ts";
import { testNow } from "./helpers/sampleEvents.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, signedIn, testConfig } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

beforeEach(() => {
  fakeBreachCheck();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow); // 2026-12-01 08:00 in Manila
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const run = (testApp: TestApp, joshua = fakeJoshuaProject({ ph: { body: philippines } }), key: string | null = testKey) =>
  runNationJob(testApp.db, { key: key ?? undefined, fetcher: joshua.fetcher, now: new Date() }).then((result) => ({ result, ...joshua }));
const nations = (testApp: TestApp) => testApp.db.select().from(schema.nationOfDay);
const get = async (testApp: TestApp, path: string, token?: string) =>
  (await (await testApp.app.request(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })).json()) as any;
const pray = (testApp: TestApp, id: string, token?: string) =>
  testApp.app.request(`/prayers/${id}/prayed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: "{}",
  });

describe("the daily fetch", () => {
  test("adds today's Philippines group and the feed shows it as the app reads it", async () => {
    const testApp = await makeTestApp();

    const { result } = await run(testApp);
    const { nation } = await get(testApp, "/prayer");

    expect(result).toBe("added");
    expect(nation).toEqual({
      id: expect.stringMatching(/^jp-\d+-RP-20261201$/),
      name: expect.any(String),
      country: "Philippines",
      population: 1300000,
      percentEvangelical: 0.1,
      photoURL: expect.stringMatching(/^https:\/\/joshuaproject\.net\/assets\/media\/profiles\/photos\/p\d+\.jpg$/),
      photoLicensed: true,
      photoCredit: "Joshua Project",
      readMoreURL: expect.stringMatching(/^https:\/\/joshuaproject\.net\/people_groups\/\d+\/RP$/),
      prayedCount: 0,
      summary: "The Tausug are a Muslim people of the Sulu Archipelago.",
      religion: "Islam",
      language: "Tausug",
      bibleStatus: "New Testament",
      prayerPoints: ["Pray for Tausug believers to stand firm.", "Pray for peace across the Sulu islands."],
    });
  });

  test("asks Joshua Project over https for least-reached groups in the Philippines, with the key only in the request", async () => {
    const testApp = await makeTestApp();

    const { urls } = await run(testApp);

    expect(urls).toHaveLength(1);
    const url = new URL(urls[0]!);
    expect(url.origin).toBe("https://api.joshuaproject.net");
    expect(url.pathname).toBe("/v1/people_groups.json");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ api_key: testKey, countries: "RP", least_reached: "Y", include_profile_text: "Y" });
  });

  test("the key is never stored, sent to the app or logged", async () => {
    const testApp = await makeTestApp();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await run(testApp);
    await run(testApp, fakeJoshuaProject({ ph: { status: 500 }, daily: { throws: true } }), testKey);
    const text = JSON.stringify(await nations(testApp)) + (await (await testApp.app.request("/prayer")).text()) + JSON.stringify(log.mock.calls);

    expect(text).not.toContain(testKey);
    log.mockRestore();
  });

  test("runs once a Manila day: a second run does not ask again", async () => {
    const testApp = await makeTestApp();
    await run(testApp);

    const again = await run(testApp);

    expect(again.result).toBe("skipped");
    expect(again.urls).toEqual([]);
    expect(await nations(testApp)).toHaveLength(1);
  });

  test("a new Manila day gets its own group; the order Joshua Project sends doesn't matter", async () => {
    const testApp = await makeTestApp();
    const seen: string[] = [];
    for (const day of ["2026-12-01T08:00:00Z", "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z"]) {
      vi.setSystemTime(new Date(day));
      const shuffled = [...philippines].reverse();
      await run(testApp, fakeJoshuaProject({ ph: { body: shuffled } }));
    }
    const rows = (await nations(testApp)).sort((a, b) => a.day.localeCompare(b.day));
    seen.push(...rows.map((row) => row.name));

    expect(rows.map((row) => row.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(new Set(seen).size).toBe(3);
    // The same day with the list in another order picks the same group.
    const other = await makeTestApp();
    vi.setSystemTime(new Date("2026-12-02T08:00:00Z"));
    await run(other, fakeJoshuaProject({ ph: { body: philippines } }));
    expect((await nations(other))[0]!.name).toBe(rows[1]!.name);
  });

  test("the day is Manila's: 8 pm UTC on 1 December is already 2 December", async () => {
    const testApp = await makeTestApp();
    vi.setSystemTime(new Date("2026-12-01T20:00:00Z"));

    await run(testApp);

    expect((await nations(testApp))[0]!.day).toBe("2026-12-02");
  });

  test("no Philippines group: falls back to Joshua Project's group of the day for that date", async () => {
    const testApp = await makeTestApp();
    const joshua = fakeJoshuaProject({ ph: { body: [] }, daily: { body: [group({ PeopleID3: 18995, ROG3: "SF", PeopNameInCountry: "Malay, Cape", Ctry: "South Africa" })] } });

    const { result, urls } = await run(testApp, joshua);

    expect(result).toBe("added");
    const url = new URL(urls[1]!);
    expect(url.pathname).toBe("/v1/people_groups/daily_unreached.json");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ month: "12", day: "01" });
    expect((await nations(testApp))[0]).toMatchObject({ name: "Malay, Cape", country: "South Africa" });
  });

  test.each([
    ["a server error", { status: 500 }],
    ["no connection", { throws: true }],
    ["something that isn't JSON", { text: "<html>down</html>" }],
    ["a reply that isn't a list", { body: { api: { status: "error" } } }],
    ["a list of junk", { body: [1, null, "x", {}] }],
  ] as const)("%s from both: nothing is saved and nothing throws", async (_, reply) => {
    const testApp = await makeTestApp();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const { result } = await run(testApp, fakeJoshuaProject({ ph: reply, daily: reply }));

    expect(result).toBe("failed");
    expect(await nations(testApp)).toEqual([]);
    expect((await get(testApp, "/prayer")).nation).toBeUndefined();
    log.mockRestore();
  });

  test("an error that names the address (and so the key) is logged without the key", async () => {
    const testApp = await makeTestApp();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const leaky = async (url: string): Promise<Response> => {
      throw new Error(`request to ${url} failed`);
    };

    const result = await runNationJob(testApp.db, { key: testKey, fetcher: leaky, now: new Date() });

    expect(result).toBe("failed");
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(testKey);
    log.mockRestore();
  });

  test("both requests refuse redirects, so the key can't be carried to another host", async () => {
    const testApp = await makeTestApp();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const redirects: unknown[] = [];
    const fetcher = async (_url: string, init: RequestInit) => {
      redirects.push(init.redirect);
      return new Response("[]");
    };

    await runNationJob(testApp.db, { key: testKey, fetcher, now: new Date() });

    expect(redirects).toEqual(["error", "error"]);
    log.mockRestore();
  });

  test("a good-looking list sent with an error status is not trusted", async () => {
    const testApp = await makeTestApp();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const { result } = await run(testApp, fakeJoshuaProject({ ph: { status: 500, body: philippines }, daily: { status: 500, body: philippines } }));

    expect(result).toBe("failed");
    expect(await nations(testApp)).toEqual([]);
    log.mockRestore();
  });

  test("two runs at the same moment still leave one group, untouched, and neither fails", async () => {
    const testApp = await makeTestApp();

    const results = await Promise.all([run(testApp), run(testApp)]);
    const rows = await nations(testApp);

    expect(results.map((r) => r.result)).not.toContain("failed");
    expect(rows).toHaveLength(1);
    expect(["Tausug", "Sama, Bajau", "Maranao"]).toContain(rows[0]!.name);
  });

  test("no key set: the job is off and asks nobody", async () => {
    const testApp = await makeTestApp();

    const { result, urls } = await run(testApp, undefined, null);

    expect(result).toBe("off");
    expect(urls).toEqual([]);
  });

  test("a failed try can be retried later the same day", async () => {
    const testApp = await makeTestApp();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await run(testApp, fakeJoshuaProject({ ph: { status: 503 }, daily: { status: 503 } }));

    const retry = await run(testApp);

    expect(retry.result).toBe("added");
    log.mockRestore();
  });
});

describe("what is kept from Joshua Project", () => {
  const only = async (over: Record<string, unknown>) => {
    const testApp = await makeTestApp();
    await run(testApp, fakeJoshuaProject({ ph: { body: [group(over)] } }));
    return { testApp, nation: (await get(testApp, "/prayer")).nation };
  };

  test("a photo is kept only when it is Creative Commons; JP's own permission isn't ours", async () => {
    const cc = await only({ PhotoCreativeCommons: "Y" });
    const permissionOnly = await only({ PhotoCreativeCommons: "N", PhotoPermission: "Y" });

    expect(cc.nation.photoLicensed).toBe(true);
    expect(permissionOnly.nation.photoLicensed).toBe(false);
    expect(permissionOnly.nation).not.toHaveProperty("photoURL");
    expect(permissionOnly.nation).not.toHaveProperty("photoCredit");
  });

  test.each(["../etc/passwd", "http://evil.example/p.jpg", "a b.jpg", "p1.jpg?x=1", "", "x".repeat(300) + ".jpg"])("a photo name like %j gives no photo", async (PhotoAddress) => {
    const { nation } = await only({ PhotoAddress });

    expect(nation).not.toHaveProperty("photoURL");
    expect(nation.photoLicensed).toBe(false);
  });

  test("HTML is stripped from the text and very long text is cut", async () => {
    const { nation } = await only({
      Summary: "<p>Fisher &amp; farming folk.<script>alert(1)</script></p>",
      PrayForPG: "<b>Pray</b> for <a href='http://x'>peace</a>.",
      PrayForChurch: "y".repeat(5000),
    });

    expect(nation.summary).toBe("Fisher & farming folk.alert(1)");
    expect(nation.prayerPoints[0]).toBe("Pray for peace.");
    expect(nation.prayerPoints[1].length).toBeLessThanOrEqual(600);
  });

  test("empty or missing text is left out, and odd numbers are repaired", async () => {
    const { nation } = await only({ Summary: "  ", PrayForPG: null, PrayForChurch: "", PrimaryReligion: null, BibleStatus: 99, Population: -5, PercentEvangelical: 250 });

    for (const key of ["summary", "religion", "bibleStatus", "prayerPoints"]) expect(nation).not.toHaveProperty(key);
    expect(nation.population).toBe(0);
    expect(nation.percentEvangelical).toBe(100);
  });

  test("a read-more link is built only from safe codes", async () => {
    const { nation } = await only({ ROG3: "R/P?x" });

    expect(nation).not.toHaveProperty("readMoreURL");
  });

  test.each([
    [0, undefined],
    [1, "Translation needed"],
    [2, "Translation started"],
    [3, "Portions"],
    [4, "New Testament"],
    [5, "Complete Bible"],
  ])("Bible status %s reads %s", async (BibleStatus, words) => {
    const { nation } = await only({ BibleStatus });

    expect(nation.bibleStatus).toBe(words);
  });

  test("a group with no name or country is skipped for the next one", async () => {
    const testApp = await makeTestApp();
    await run(testApp, fakeJoshuaProject({ ph: { body: [group({ PeopNameInCountry: "" }), group({ Ctry: null }), group({ PeopNameInCountry: "Maranao", PeopleID3: 16000 })] } }));

    expect((await nations(testApp)).map((row) => row.name)).toEqual(["Maranao"]);
  });
});

describe("the feed's nation", () => {
  test("only today's group shows", async () => {
    const testApp = await makeTestApp();
    await run(testApp);
    vi.setSystemTime(new Date("2026-12-02T08:00:00Z"));

    expect((await get(testApp, "/prayer")).nation).toBeUndefined();
  });
});

describe("praying for the group of the day", () => {
  async function withNation() {
    const testApp = await makeTestApp();
    await run(testApp);
    const anaIn = await signedIn(testApp, ana);
    const benIn = await signedIn(testApp, ben);
    const id = (await get(testApp, "/prayer")).nation.id as string;
    return { testApp, id, ana: anaIn, ben: benIn };
  }

  test("a guest must sign in", async () => {
    const { testApp, id } = await withNation();

    expect((await pray(testApp, id)).status).toBe(401);
  });

  test("counts once per person, shows in prayedToday, and counts different people", async () => {
    const { testApp, id, ana, ben } = await withNation();

    const first = await pray(testApp, id, ana.token);
    const again = await pray(testApp, id, ana.token);
    await pray(testApp, id, ben.token);
    const feed = await get(testApp, "/prayer", ana.token);

    expect([first.status, again.status]).toEqual([200, 200]);
    expect(feed.nation.prayedCount).toBe(2);
    expect(feed.prayedToday).toEqual([id]);
    expect((await get(testApp, "/prayer")).prayedToday).toBeUndefined();
  });

  test("another day's group answers 404, like one that isn't there", async () => {
    const { testApp, id, ana } = await withNation();
    vi.setSystemTime(new Date("2026-12-02T08:00:00Z"));

    const response = await pray(testApp, id, ana.token);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that prayer." });
  });

  test("it is in your export, and the group's count never says who", async () => {
    const { testApp, id, ana, ben } = await withNation();
    await pray(testApp, id, ana.token);
    await pray(testApp, id, ben.token);

    const data = await get(testApp, "/me/export", ana.token);
    const raw = await (await testApp.app.request("/prayer", { headers: { Authorization: `Bearer ${ben.token}` } })).text();

    expect(data.nationPrayers).toEqual([{ nation: id }]);
    for (const secret of [ana.id, "ana@example.com"]) expect(raw).not.toContain(secret);
  });

  test("deleting the person removes their taps and keeps the group", async () => {
    const { testApp, id, ana } = await withNation();
    await pray(testApp, id, ana.token);
    await testApp.db.delete(schema.user).where(eq(schema.user.id, ana.id));

    expect(await testApp.db.select().from(schema.nationPrayed)).toEqual([]);
    expect((await get(testApp, "/prayer")).nation.prayedCount).toBe(0);
  });
});

describe("POST /admin/jobs/joshua-project", () => {
  const token = "t".repeat(40);
  async function adminApp(joshua = fakeJoshuaProject({ ph: { body: philippines } }), over: Partial<typeof testConfig> = {}) {
    const testApp = await makeTestApp({ config: { ...testConfig, joshuaProjectKey: testKey, adminRunToken: token, ...over }, joshuaFetcher: joshua.fetcher });
    return { testApp, ...joshua };
  }
  const runNow = (testApp: TestApp, header?: string) =>
    testApp.app.request("/admin/jobs/joshua-project", { method: "POST", headers: header ? { "X-Admin-Token": header } : {} });

  test("with the token: fetches now, and says what happened", async () => {
    const { testApp } = await adminApp();

    const first = await runNow(testApp, token);
    const second = await runNow(testApp, token);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ result: "added" });
    expect(await second.json()).toEqual({ result: "skipped" });
    expect((await get(testApp, "/prayer")).nation.country).toBe("Philippines");
  });

  test("a failed fetch is a 502 with no details", async () => {
    const { testApp } = await adminApp(fakeJoshuaProject({ ph: { status: 500 }, daily: { status: 500 } }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await runNow(testApp, token);

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ message: "Joshua Project could not be reached." });
    log.mockRestore();
  });

  test.each([
    ["no token", undefined],
    ["a wrong token", "w".repeat(40)],
    ["a token of another length", "short"],
    ["an empty token", ""],
  ])("%s: 404, as if the page didn't exist, and nothing is fetched", async (_, header) => {
    const { testApp, urls } = await adminApp();

    const response = await runNow(testApp, header);

    expect(response.status).toBe(404);
    expect(urls).toEqual([]);
    expect(await nations(testApp)).toEqual([]);
  });

  test("no token configured: nothing can run it, not even an empty header", async () => {
    const { testApp, urls } = await adminApp(undefined, { adminRunToken: undefined });

    expect((await runNow(testApp, "")).status).toBe(404);
    expect((await runNow(testApp, "undefined")).status).toBe(404);
    expect(urls).toEqual([]);
  });

  test("no Joshua Project key configured: the endpoint says it is off", async () => {
    const { testApp } = await adminApp(undefined, { joshuaProjectKey: undefined });

    const response = await runNow(testApp, token);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message: "The Joshua Project key isn't set on this server." });
  });

  test("guessing is slowed: too many tries from one address get 429", async () => {
    const { testApp } = await adminApp();
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await runNow(testApp, "w".repeat(40))).status);

    const blocked = await runNow(testApp, token);

    expect(statuses.slice(0, 20).every((status) => status === 404)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toEqual(expect.any(String));
  });
});
