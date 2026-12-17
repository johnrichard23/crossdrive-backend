import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { eventReadsPerMinute } from "../src/events/routes.ts";
import { addRegistrations, addSampleEvents, behia, testNow } from "./helpers/sampleEvents.ts";
import { fakeBreachCheck, makeTestApp, post } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

const ana = { name: "Ana", email: "ana@example.com", password: "a-long-test-password", hasAgreed: true };
const ben = { name: "Ben", email: "ben@example.com", password: "another-test-password", hasAgreed: true };

/** Signs a person up, confirms the email, signs in, and returns their token and id. */
async function signedIn({ app, db }: TestApp, person = ana) {
  await post(app, "/auth/sign-up", person);
  await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.email, person.email));
  const response = await post(app, "/auth/sign-in", { email: person.email, password: person.password });
  const { accessToken, user } = (await response.json()) as { accessToken: string; user: { id: string } };
  return { token: accessToken, id: user.id };
}

function get(app: TestApp["app"], path: string, token?: string) {
  return app.request(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

async function json(response: Response) {
  return (await response.json()) as Record<string, any>;
}

/** A test app with the sample events in its database. */
async function appWithEvents() {
  const testApp = await makeTestApp();
  await addSampleEvents(testApp.db);
  return testApp;
}

/** What the app's `EventDTO` should get for Behia with nobody registered. */
const behiaCard = {
  id: "behia",
  kind: "trip",
  title: "Behia Mission Trip",
  place: "Bagatao Island",
  travelTime: "1 hr by boat",
  startsAt: "2026-12-11T22:00:00Z",
  endsAt: "2026-12-14T10:00:00Z",
  fee: { amountMinor: 150000, currency: "PHP" },
  capacity: 34,
  registeredCount: 0,
  status: "open",
  heroImageURL: behia.heroImageUrl,
};

beforeEach(() => {
  fakeBreachCheck();
  // Only Date is faked: the test database still needs real timers.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /events", () => {
  test("lists published events that haven't ended, soonest first, in the app's shape", async () => {
    const { app } = await appWithEvents();

    const response = await get(app, "/events");

    expect(response.status).toBe(200);
    const events = (await response.json()) as Record<string, unknown>[];
    expect(events.map((event) => event.id)).toEqual(["behia", "bulan", "camp-feb"]);
    expect(events[0]).toEqual(behiaCard);
  });

  test("leaves out what an event doesn't have: no fee, no limit, no end, no picture", async () => {
    const { app } = await appWithEvents();

    const camp = ((await (await get(app, "/events")).json()) as Record<string, unknown>[])[2];

    expect(camp).toEqual({
      id: "camp-feb",
      kind: "camp",
      title: "Young Missionaries Camp",
      startsAt: "2027-02-19T22:00:00Z",
      endsAt: "2027-02-22T04:00:00Z",
      registeredCount: 0,
      status: "open",
    });
  });

  test("drafts, events not yet published and ended events never show", async () => {
    const { app } = await appWithEvents();

    const ids = ((await (await get(app, "/events")).json()) as { id: string }[]).map((event) => event.id);

    for (const hidden of ["draft", "scheduled", "ended", "one-day-past"]) expect(ids).not.toContain(hidden);
  });

  test("an event shows once its publish time comes", async () => {
    const { app } = await appWithEvents();
    vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));

    const ids = ((await (await get(app, "/events")).json()) as { id: string }[]).map((event) => event.id);

    expect(ids).toContain("scheduled");
  });

  test("counts pending and going people only", async () => {
    const { app, db } = await appWithEvents();
    await addRegistrations(db, "behia", 2, { status: "going" });
    await addRegistrations(db, "behia", 1, { status: "pending" });
    await addRegistrations(db, "behia", 3, { status: "waitlisted" });
    await addRegistrations(db, "behia", 4, { status: "cancelled" });

    const [card] = (await (await get(app, "/events")).json()) as Record<string, unknown>[];

    expect(card).toMatchObject({ registeredCount: 3, status: "open" });
  });

  test("is full when the taken places reach capacity", async () => {
    const { app, db } = await appWithEvents();
    await db.update(schema.event).set({ capacity: 2 }).where(eq(schema.event.id, "behia"));
    await addRegistrations(db, "behia", 2);

    const [card] = (await (await get(app, "/events")).json()) as Record<string, unknown>[];

    expect(card).toMatchObject({ registeredCount: 2, status: "full" });
  });

  test("is closed when an admin closes it, and once it has started", async () => {
    const { app, db } = await appWithEvents();
    await db.update(schema.event).set({ closed: true }).where(eq(schema.event.id, "bulan"));
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z")); // Behia is under way

    const cards = (await (await get(app, "/events")).json()) as Record<string, unknown>[];

    expect(cards.find((card) => card.id === "behia")).toMatchObject({ status: "closed" });
    expect(cards.find((card) => card.id === "bulan")).toMatchObject({ status: "closed" });
    expect(cards.find((card) => card.id === "camp-feb")).toMatchObject({ status: "open" });
  });
});

describe("GET /events/{id}", () => {
  test("a guest gets the whole event, with no me block, meetup or pay", async () => {
    const { app } = await appWithEvents();

    const response = await get(app, "/events/behia");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      event: behiaCard,
      summary: behia.summary,
      background: behia.background,
      photos: ["https://images.example.org/behia-families.jpg"],
      roles: [
        { id: "kids", name: "Kids' camp", summary: "Songs, stories and games", icon: "kids", slotsLeft: 3 },
        { id: "cooking", name: "Cooking", summary: "Cook and eat with the families", icon: "cooking", slotsLeft: 4 },
        { id: "film", name: "Film crew", summary: "Help local youth make a short film", icon: "film", slotsLeft: 2 },
        { id: "logistics", name: "Logistics", summary: "Boat, bags and the head count", icon: "logistics", slotsLeft: 0 },
      ],
      people: 1200,
      location: { name: "Bagatao Island", area: "Magallanes, Sorsogon", latitude: 12.8075, longitude: 123.8761 },
      covers: behia.covers,
      notCovered: behia.notCovered,
      bringList: behia.bringList,
      waiver: { text: behia.waiverText, pdfUrl: behia.waiverPdfUrl },
    });
  });

  test("slots left drop as people take a role, never below 0; no limit sends none", async () => {
    const { app, db } = await appWithEvents();
    await addRegistrations(db, "behia", 2, { roleId: "kids" });
    await addRegistrations(db, "behia", 1, { roleId: "kids", status: "cancelled" });
    await addRegistrations(db, "behia", 1, { roleId: "film", status: "pending" });
    await addRegistrations(db, "behia", 1, { roleId: "logistics", status: "pending" });

    const { roles } = await json(await get(app, "/events/behia"));
    const bulan = await json(await get(app, "/events/bulan"));

    expect(roles.map((role: { slotsLeft: number }) => role.slotsLeft)).toEqual([1, 4, 1, 0]);
    expect(bulan.roles).toEqual([{ id: "kids", name: "Kids' camp", summary: "Songs, stories and games", icon: "kids" }]);
  });

  test("someone going gets their me block and the meetup", async () => {
    const testApp = await appWithEvents();
    const { token, id } = await signedIn(testApp);
    await testApp.db.insert(schema.registration).values({ eventId: "behia", userId: id, status: "going", paid: true });

    const detail = await json(await get(testApp.app, "/events/behia", token));

    expect(detail.me).toEqual({ status: "going", waiverSigned: false, paid: true });
    expect(detail.meetup).toEqual({ point: "Magallanes port", time: "5:30 AM" });
  });

  test("someone pending gets their me block but not the meetup", async () => {
    const testApp = await appWithEvents();
    const { token, id } = await signedIn(testApp);
    await testApp.db
      .insert(schema.registration)
      .values({ eventId: "behia", userId: id, status: "pending", waiverSigned: true, cancelNote: "left over" });

    const detail = await json(await get(testApp.app, "/events/behia", token));

    expect(detail.me).toEqual({ status: "pending", waiverSigned: true, paid: false });
    expect(detail).not.toHaveProperty("meetup");
  });

  test("a cancelled registration carries its note", async () => {
    const testApp = await appWithEvents();
    const { token, id } = await signedIn(testApp);
    const cancelNote = "The boat permit was refused.";
    await testApp.db.insert(schema.registration).values({ eventId: "behia", userId: id, status: "cancelled", cancelNote });

    const detail = await json(await get(testApp.app, "/events/behia", token));

    expect(detail.me).toEqual({ status: "cancelled", waiverSigned: false, paid: false, cancelNote });
    expect(detail).not.toHaveProperty("meetup");
  });

  test("nobody sees someone else's registration or meetup", async () => {
    const testApp = await appWithEvents();
    const anaSession = await signedIn(testApp, ana);
    const benSession = await signedIn(testApp, ben);
    await testApp.db.insert(schema.registration).values({ eventId: "behia", userId: anaSession.id, status: "going" });

    const detail = await json(await get(testApp.app, "/events/behia", benSession.token));

    expect(detail).not.toHaveProperty("me");
    expect(detail).not.toHaveProperty("meetup");
  });

  test("a made-up token is a guest, not a 401: the app signs out on 401", async () => {
    const { app } = await appWithEvents();

    const response = await get(app, "/events/behia", "made-up-token");

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("me");
  });

  test("a database error checking the token is a 500, not a guest view", async () => {
    const testApp = await appWithEvents();
    const { token } = await signedIn(testApp);
    vi.spyOn(testApp.auth.api, "getSession").mockRejectedValue(new Error("database down"));

    const response = await get(testApp.app, "/events/behia", token);

    expect(response.status).toBe(500);
  });

  test.each([
    ["a draft", "draft"],
    ["an event not yet published", "scheduled"],
    ["an ended event", "ended"],
    ["an unknown id", "no-such-event"],
    ["a 500-character id", "x".repeat(500)],
  ])("%s is a 404", async (_, id) => {
    const { app } = await appWithEvents();

    const response = await get(app, `/events/${id}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "We couldn't find that event." });
  });

  test("is never stored in a shared cache, since it can carry the caller's registration", async () => {
    const { app } = await appWithEvents();

    const response = await get(app, "/events/behia");

    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("Registrations and the account", () => {
  test("GET me/export includes the person's own registrations only", async () => {
    const testApp = await appWithEvents();
    const { token, id } = await signedIn(testApp);
    await testApp.db.insert(schema.registration).values({ eventId: "behia", userId: id, status: "going", roleId: "kids" });
    await addRegistrations(testApp.db, "bulan", 1);

    const data = await json(await get(testApp.app, "/me/export", token));

    expect(data.registrations).toEqual([
      expect.objectContaining({ event: "behia", role: "kids", status: "going", waiverSigned: false, paid: false }),
    ]);
  });

  test("deleting the account deletes their registrations", async () => {
    const testApp = await appWithEvents();
    const { token, id } = await signedIn(testApp);
    await testApp.db.insert(schema.registration).values({ eventId: "behia", userId: id, status: "going" });

    await post(testApp.app, "/auth/delete-user", {}, { Authorization: `Bearer ${token}` });

    expect(await testApp.db.select().from(schema.registration)).toEqual([]);
  });
});

describe("Review fixes", () => {
  test("a one-day event with no end time shows until the end of its Manila day", async () => {
    const { app, db } = await appWithEvents();
    // 8 am Manila on Dec 2.
    await db.insert(schema.event).values({
      id: "day-camp",
      kind: "camp",
      title: "Day Camp",
      startsAt: new Date("2026-12-02T00:00:00Z"),
      publishedAt: new Date("2026-11-01T00:00:00Z"),
    });
    const listed = async () => ((await (await get(app, "/events")).json()) as { id: string }[]).map((event) => event.id);

    vi.setSystemTime(new Date("2026-12-02T15:59:00Z")); // 11:59 pm Manila, still Dec 2
    expect(await listed()).toContain("day-camp");
    expect((await get(app, "/events/day-camp")).status).toBe(200);

    vi.setSystemTime(new Date("2026-12-02T16:00:00Z")); // midnight Manila, Dec 3
    expect(await listed()).not.toContain("day-camp");
    expect((await get(app, "/events/day-camp")).status).toBe(404);
  });

  test("someone registered can still open an ended event; nobody else can", async () => {
    const testApp = await appWithEvents();
    const anaSession = await signedIn(testApp, ana);
    const benSession = await signedIn(testApp, ben);
    await testApp.db.insert(schema.registration).values({ eventId: "ended", userId: anaSession.id, status: "going" });

    const forAna = await get(testApp.app, "/events/ended", anaSession.token);
    const forBen = await get(testApp.app, "/events/ended", benSession.token);

    expect(forAna.status).toBe(200);
    expect(await json(forAna)).toMatchObject({ event: { id: "ended", status: "closed" }, me: { status: "going" } });
    expect(forBen.status).toBe(404);
  });

  test("a registration doesn't open a draft", async () => {
    const testApp = await appWithEvents();
    const { token, id } = await signedIn(testApp);
    await testApp.db.insert(schema.registration).values({ eventId: "draft", userId: id, status: "going" });

    expect((await get(testApp.app, "/events/draft", token)).status).toBe(404);
  });

  test("one address reading events too fast gets a 429 with Retry-After; others don't", async () => {
    const { app } = await appWithEvents();
    const from = (ip: string) => ({ headers: { "X-Forwarded-For": ip } });

    for (let i = 0; i < eventReadsPerMinute; i++) {
      expect((await app.request(i % 2 ? "/events" : "/events/behia", from("203.0.113.7"))).status).toBe(200);
    }
    const blocked = await app.request("/events", from("203.0.113.7"));
    const other = await app.request("/events", from("198.51.100.2"));

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(other.status).toBe(200);
  });

  test("the database refuses an event id the app couldn't open", async () => {
    const { db } = await makeTestApp();
    const longId = { kind: "trip" as const, title: "Long", startsAt: testNow, id: "x".repeat(101) };

    await expect(db.insert(schema.event).values(longId)).rejects.toThrow();
    await expect(db.insert(schema.event).values({ ...longId, id: "" })).rejects.toThrow();
  });
});
