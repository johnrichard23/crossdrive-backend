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

async function setUp() {
  const testApp = await makeTestApp();
  await addSampleEvents(testApp.db);
  return testApp;
}

const home = async (testApp: TestApp, token?: string) => json(await call(testApp.app, "GET", "/home", token));
/** The event card exactly as `GET /events/{id}` sends it. */
const cardFor = async (testApp: TestApp, id: string) => (await json(await call(testApp.app, "GET", `/events/${id}`))).event;
const register = async (testApp: TestApp, token: string, eventId: string) =>
  json(await call(testApp.app, "POST", `/events/${eventId}/registrations`, token, { ...form, role: eventId === "bulan" ? "kids" : form.role }));
/** A fresh token, for after the clock moves past a session's 7 days. */
const signInAgain = async (testApp: TestApp) =>
  (await json(await call(testApp.app, "POST", "/auth/sign-in", undefined, { email: ana.email, password: ana.password }))).accessToken;
const setStatus = (testApp: TestApp, id: string, status: "pending" | "going" | "waitlisted" | "cancelled", cancelNote?: string) =>
  testApp.db.update(schema.registration).set({ status, cancelNote }).where(eq(schema.registration.id, id));

describe("GET /home", () => {
  test("a guest gets the soonest event that hasn't started, with the meeting town but not the meeting point", async () => {
    const testApp = await setUp();

    const response = await call(testApp.app, "GET", "/home");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      nextTrip: { event: await cardFor(testApp, "behia"), fromPlace: "Magallanes" },
    });
  });

  test("signed in with no registrations: the same as a guest", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);

    expect(await home(testApp, token)).toEqual({
      nextTrip: { event: await cardFor(testApp, "behia"), fromPlace: "Magallanes" },
    });
  });

  test("your own event comes first, even when an earlier one is open", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    await register(testApp, token, "bulan");

    const { nextTrip } = await home(testApp, token);

    expect(nextTrip.event).toEqual(await cardFor(testApp, "bulan"));
    expect(nextTrip.me).toEqual({ status: "pending", waiverSigned: false, paid: false });
    expect(nextTrip).not.toHaveProperty("meetup");
    // Bulan has no meeting town yet.
    expect(nextTrip).not.toHaveProperty("fromPlace");
  });

  test("someone going gets the meeting point and time", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    const behia = await register(testApp, token, "behia");
    await setStatus(testApp, behia.id, "going");

    expect(await home(testApp, token)).toEqual({
      nextTrip: {
        event: await cardFor(testApp, "behia"),
        fromPlace: "Magallanes",
        me: { status: "going", waiverSigned: false, paid: false },
        meetup: { point: "Magallanes port", time: "5:30 AM" },
      },
    });
  });

  test("waitlisted: your place, but no meeting point", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    const behia = await register(testApp, token, "behia");
    await setStatus(testApp, behia.id, "waitlisted");

    const { nextTrip } = await home(testApp, token);

    expect(nextTrip.me).toEqual({ status: "waitlisted", waiverSigned: false, paid: false });
    expect(nextTrip).not.toHaveProperty("meetup");
  });

  test("a cancelled trip still shows when it's your only one, with the team's note", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    const behia = await register(testApp, token, "behia");
    await setStatus(testApp, behia.id, "cancelled", "The boats can't sail this week.");

    const { nextTrip } = await home(testApp, token);

    expect(nextTrip.event.id).toBe("behia");
    expect(nextTrip.me).toEqual({ status: "cancelled", waiverSigned: false, paid: false, cancelNote: "The boats can't sail this week." });
    expect(nextTrip).not.toHaveProperty("meetup");
  });

  test("a live trip comes before an earlier cancelled or waitlisted one", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    const behia = await register(testApp, token, "behia");
    const bulan = await register(testApp, token, "bulan");
    await setStatus(testApp, behia.id, "cancelled");
    await setStatus(testApp, bulan.id, "going");

    expect((await home(testApp, token)).nextTrip.event.id).toBe("bulan");

    await setStatus(testApp, behia.id, "waitlisted");
    expect((await home(testApp, token)).nextTrip.event.id).toBe("bulan");

    // With nothing live, the waiting list comes before a cancelled trip.
    await setStatus(testApp, bulan.id, "cancelled");
    expect((await home(testApp, token)).nextTrip.event.id).toBe("behia");
  });

  test("during a trip: yours stays until it's over; a guest sees the next one", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    const behia = await register(testApp, token, "behia");
    await setStatus(testApp, behia.id, "going");
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
    const during = await signInAgain(testApp);

    expect((await home(testApp, during)).nextTrip.event.id).toBe("behia");
    expect((await home(testApp)).nextTrip.event.id).toBe("bulan");

    vi.setSystemTime(new Date("2026-12-14T10:00:00Z"));
    expect((await home(testApp, during)).nextTrip.event.id).toBe("bulan");
  });

  test("your registration for an event that's no longer published doesn't show", async () => {
    const testApp = await setUp();
    const { token } = await signedIn(testApp, ana);
    await register(testApp, token, "behia");
    await testApp.db.update(schema.event).set({ publishedAt: null }).where(eq(schema.event.id, "behia"));

    const { nextTrip } = await home(testApp, token);

    expect(nextTrip.event.id).toBe("bulan");
    expect(nextTrip).not.toHaveProperty("me");
  });

  test("someone else's registration doesn't count as yours", async () => {
    const testApp = await setUp();
    const { token: anaToken } = await signedIn(testApp, ana);
    await register(testApp, anaToken, "bulan");
    const { token: benToken } = await signedIn(testApp, ben);

    const { nextTrip } = await home(testApp, benToken);

    expect(nextTrip.event.id).toBe("behia");
    expect(nextTrip).not.toHaveProperty("me");
  });

  test("no upcoming events: an empty reply", async () => {
    const testApp = await makeTestApp();

    expect(await home(testApp)).toEqual({});
  });
});
