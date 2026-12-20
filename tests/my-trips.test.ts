import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as schema from "../src/db/schema.ts";
import { addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, signedIn } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

beforeEach(() => {
  fakeBreachCheck();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const form = {
  role: "film",
  phone: "09175550142",
  emergencyName: "Maria Santos",
  emergencyPhone: "09175550198",
  waitlist: false,
};

function call(app: TestApp["app"], method: string, path: string, token?: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function json(response: Response) {
  return (await response.json()) as any;
}

/** Ana registered for Behia (role: film crew) and the camp. */
async function setUp() {
  const testApp = await makeTestApp();
  await addSampleEvents(testApp.db);
  const session = await signedIn(testApp, ana);
  const behia = await json(await call(testApp.app, "POST", "/events/behia/registrations", session.token, form));
  const camp = await json(
    await call(testApp.app, "POST", "/events/camp-feb/registrations", session.token, { ...form, role: undefined }),
  );
  return { ...testApp, ...session, behia, camp };
}

const trips = async (testApp: TestApp, token: string) => json(await call(testApp.app, "GET", "/me/trips", token));
const setStatus = (testApp: TestApp, id: string, status: "pending" | "going" | "waitlisted" | "cancelled") =>
  testApp.db.update(schema.registration).set({ status }).where(eq(schema.registration.id, id));

describe("GET /me/trips", () => {
  test("needs a session", async () => {
    const testApp = await makeTestApp();
    expect((await call(testApp.app, "GET", "/me/trips")).status).toBe(401);
  });

  test("someone going gets the whole trip, as the app's sample has it", async () => {
    const testApp = await setUp();
    await setStatus(testApp, testApp.behia.id, "going");

    const [behia] = await trips(testApp, testApp.token);

    expect(behia).toEqual({
      registration: { id: testApp.behia.id, status: "going", paid: false },
      event: {
        id: "behia",
        kind: "trip",
        name: "Behia Mission Trip",
        place: "Bagatao Island",
        heroImageURL: expect.stringMatching(/^https:/),
        startsAt: "2026-12-11T22:00:00Z",
        endsAt: "2026-12-14T10:00:00Z",
        fee: { amountMinor: 150000, currency: "PHP" },
        payBy: "2026-12-11T16:00:00Z",
      },
      meetup: { point: "Magallanes port", startsAt: "2026-12-11T21:30:00Z", latitude: 12.827, longitude: 123.836 },
      lead: { name: "Mark", phone: "09171234567" },
      team: { id: "film", name: "Film crew" },
      schedule: {
        published: true,
        updatedAt: "2026-11-30T22:10:00Z",
        items: [
          { id: "boat", startsAt: "2026-12-11T22:00:00Z", title: "Boat to Bagatao Island", place: "Magallanes port" },
          {
            id: "film",
            startsAt: "2026-12-12T02:45:00Z",
            endsAt: "2026-12-12T04:00:00Z",
            title: "Film workshop with the youth",
            summary: "We teach three local youth to shoot and edit a short film about Behia.",
            place: "Behia school",
            latitude: 12.841,
            longitude: 123.859,
            team: { id: "film", name: "Film crew" },
            bring: "The camera kit and spare batteries.",
            ask: { name: "Mark", phone: "09171234567" },
            movedFrom: "2026-12-12T02:30:00Z",
          },
        ],
      },
      bring: [
        { id: "bible-and-notebook", title: "Bible and notebook" },
        { id: "water-bottle", title: "Water bottle" },
      ],
      packed: [],
      remindNightBefore: true,
    });
  });

  test("pending and waiting list see the lead's name only: no phone, meetup or schedule", async () => {
    const testApp = await setUp();
    await setStatus(testApp, testApp.camp.id, "waitlisted");

    const [behia, camp] = await trips(testApp, testApp.token);

    for (const trip of [behia, camp]) {
      expect(trip).not.toHaveProperty("meetup");
      expect(trip).not.toHaveProperty("schedule");
    }
    expect(behia.registration.status).toBe("pending");
    expect(behia.lead).toEqual({ name: "Mark" });
    expect(camp.registration.status).toBe("waitlisted");
    expect(camp).not.toHaveProperty("team");
  });

  test("an unpublished schedule says so and shows no items", async () => {
    const testApp = await setUp();
    await setStatus(testApp, testApp.behia.id, "going");
    await testApp.db.update(schema.event).set({ schedulePublished: false }).where(eq(schema.event.id, "behia"));

    const [behia] = await trips(testApp, testApp.token);

    expect(behia.schedule).toEqual({ published: false });
  });

  test("lists every trip of mine, soonest first, cancelled and past ones too; never someone else's", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    await call(testApp.app, "POST", "/events/bulan/registrations", benSession.token, { ...form, role: "kids" });
    await setStatus(testApp, testApp.camp.id, "cancelled");
    await testApp.db.update(schema.registration).set({ cancelNote: "The venue fell through." }).where(eq(schema.registration.id, testApp.camp.id));
    vi.setSystemTime(new Date("2027-03-01T00:00:00Z"));
    const later = await signedIn(testApp, ana);

    const mine = await trips(testApp, later.token);

    expect(mine.map((trip: any) => trip.event.id)).toEqual(["behia", "camp-feb"]);
    expect(mine[1].registration).toEqual({
      id: testApp.camp.id,
      status: "cancelled",
      paid: false,
      cancelNote: "The venue fell through.",
    });
  });

  test("each trip shows only its own schedule; a note is shown only once cancelled", async () => {
    const testApp = await setUp();
    await setStatus(testApp, testApp.behia.id, "going");
    await setStatus(testApp, testApp.camp.id, "going");
    await testApp.db.update(schema.event).set({ schedulePublished: true }).where(eq(schema.event.id, "camp-feb"));
    await testApp.db
      .insert(schema.scheduleItem)
      .values({ eventId: "camp-feb", id: "opening", startsAt: new Date("2027-02-19T23:00:00Z"), title: "Opening night" });
    await testApp.db.update(schema.registration).set({ cancelNote: "Draft note" }).where(eq(schema.registration.id, testApp.behia.id));

    const [behia, camp] = await trips(testApp, testApp.token);

    expect(behia.schedule.items.map((item: any) => item.id)).toEqual(["boat", "film"]);
    expect(camp.schedule.items.map((item: any) => item.id)).toEqual(["opening"]);
    expect(behia.registration).not.toHaveProperty("cancelNote");
  });

  test("someone with no trips gets an empty list", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    expect(await trips(testApp, benSession.token)).toEqual([]);
  });
});

describe("PUT /me/registrations/{id}/packed/{itemId}", () => {
  test("ticks and clears an item; ticking twice keeps one tick", async () => {
    const testApp = await setUp();
    const path = `/me/registrations/${testApp.behia.id}/packed/water-bottle`;

    const first = await call(testApp.app, "PUT", path, testApp.token, { packed: true });
    await call(testApp.app, "PUT", path, testApp.token, { packed: true });
    await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/packed/bible-and-notebook`, testApp.token, { packed: true });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({});
    expect((await trips(testApp, testApp.token))[0].packed).toEqual(["water-bottle", "bible-and-notebook"]);

    await call(testApp.app, "PUT", path, testApp.token, { packed: false });
    expect((await trips(testApp, testApp.token))[0].packed).toEqual(["bible-and-notebook"]);
  });

  test("an item that isn't on the list, someone else's or a cancelled registration is a 404", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    await setStatus(testApp, testApp.camp.id, "cancelled");
    await testApp.db.update(schema.event).set({ bringList: ["Bible and notebook"] }).where(eq(schema.event.id, "camp-feb"));

    const responses = [
      await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/packed/sunscreen`, testApp.token, { packed: true }),
      await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/packed/water-bottle`, benSession.token, { packed: true }),
      await call(testApp.app, "PUT", `/me/registrations/${testApp.camp.id}/packed/bible-and-notebook`, testApp.token, { packed: true }),
    ];

    for (const response of responses) expect(response.status).toBe(404);
    const rows = await testApp.db.select().from(schema.registration);
    expect(rows.every((row) => row.packed.length === 0)).toBe(true);
  });

  test("a body without a true or false is a 400; no session is a 401", async () => {
    const testApp = await setUp();
    const path = `/me/registrations/${testApp.behia.id}/packed/water-bottle`;

    const bad = await call(testApp.app, "PUT", path, testApp.token, { packed: "yes" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ message: "Check the details and try again." });
    expect((await call(testApp.app, "PUT", path, undefined, { packed: true })).status).toBe(401);
  });
});

describe("PUT /me/registrations/{id}/reminder", () => {
  test("turns the night-before reminder off and on", async () => {
    const testApp = await setUp();
    const path = `/me/registrations/${testApp.behia.id}/reminder`;

    const off = await call(testApp.app, "PUT", path, testApp.token, { on: false });
    expect(off.status).toBe(200);
    expect((await trips(testApp, testApp.token))[0].remindNightBefore).toBe(false);

    await call(testApp.app, "PUT", path, testApp.token, { on: true });
    expect((await trips(testApp, testApp.token))[0].remindNightBefore).toBe(true);
  });

  test("only my own, not cancelled; a bad body is a 400", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    await setStatus(testApp, testApp.camp.id, "cancelled");

    const others = await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/reminder`, benSession.token, { on: false });
    const cancelled = await call(testApp.app, "PUT", `/me/registrations/${testApp.camp.id}/reminder`, testApp.token, { on: false });
    const bad = await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/reminder`, testApp.token, {});

    expect(others.status).toBe(404);
    expect(cancelled.status).toBe(404);
    expect(bad.status).toBe(400);
    const rows = await testApp.db.select().from(schema.registration);
    expect(rows.every((row) => row.remindNightBefore)).toBe(true);
  });
});

test("GET me/export includes ticks and the reminder", async () => {
  const testApp = await setUp();
  await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/packed/water-bottle`, testApp.token, { packed: true });

  const data = await json(await call(testApp.app, "GET", "/me/export", testApp.token));

  expect(data.registrations).toContainEqual(expect.objectContaining({ event: "behia", packed: ["water-bottle"], remindNightBefore: true }));
});

test("registering again after a cancellation starts with no ticks and the reminder on", async () => {
  const testApp = await setUp();
  await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/packed/water-bottle`, testApp.token, { packed: true });
  await call(testApp.app, "PUT", `/me/registrations/${testApp.behia.id}/reminder`, testApp.token, { on: false });
  await setStatus(testApp, testApp.behia.id, "cancelled");

  await call(testApp.app, "POST", "/events/behia/registrations", testApp.token, form);

  const [behia] = await trips(testApp, testApp.token);
  expect(behia.registration.status).toBe("pending");
  expect(behia.packed).toEqual([]);
  expect(behia.remindNightBefore).toBe(true);
});
