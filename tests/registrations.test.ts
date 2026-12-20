import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { deleteFinishedTripReceipts } from "../src/account/receipts.ts";
import * as schema from "../src/db/schema.ts";
import { addRegistrations, addSampleEvents, testNow } from "./helpers/sampleEvents.ts";
import { ana, ben, fakeBreachCheck, makeTestApp, signedIn } from "./helpers/testApp.ts";

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;

/** What the app sends for a trip (`RegistrationBody`), including the old fields it still sends. */
const tripForm = {
  role: "kids",
  phone: "09175550142",
  messenger: "Ana Santos",
  isMinor: false,
  emergencyName: "Maria Santos",
  emergencyPhone: "09175550198",
  notes: "Allergic to shrimp",
  signature: "Ana Santos",
  waitlist: false,
};

/** A camp has no role step, so the app sends no role. */
const campForm = { ...tripForm, role: undefined };

const alreadyRegistered = { message: "You're already registered for this trip." };
const lastSlotTaken = { message: "The last slot was just taken." };

function register(app: TestApp["app"], eventId: string, body: unknown, token?: string, key: string | null = crypto.randomUUID()) {
  return app.request(`/events/${eventId}/registrations`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(key !== null && { "Idempotency-Key": key }),
    },
    body: JSON.stringify(body),
  });
}

/** Receipt files as their first bytes give them away; the rest is filler. */
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4]);
const pdf = new TextEncoder().encode("%PDF-1.7 receipt");

/** The app's `PaymentReceipt.multipartBody`: one file in the `receipt` field. */
function receiptForm(bytes: Uint8Array<ArrayBuffer>, type = "image/jpeg", name = "receipt.jpg") {
  const form = new FormData();
  form.append("receipt", new File([bytes], name, { type }));
  return form;
}

function paymentSent(app: TestApp["app"], registrationId: string, token?: string, body: BodyInit = receiptForm(jpeg)) {
  return app.request(`/me/registrations/${registrationId}/payment-sent`, {
    method: "POST",
    headers: { ...(token && { Authorization: `Bearer ${token}` }) },
    body,
  });
}

const receipts = (testApp: TestApp) => testApp.db.select().from(schema.paymentReceipt);

async function json(response: Response) {
  return (await response.json()) as Record<string, any>;
}

/** A test app with the sample events and Ana signed in. */
async function setUp() {
  const testApp = await makeTestApp();
  await addSampleEvents(testApp.db);
  const session = await signedIn(testApp, ana);
  return { ...testApp, ...session };
}

const rows = (testApp: TestApp) => testApp.db.select().from(schema.registration);

beforeEach(() => {
  fakeBreachCheck();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /events/{id}/registrations", () => {
  test("needs a session", async () => {
    const testApp = await setUp();

    const response = await register(testApp.app, "behia", tripForm);

    expect(response.status).toBe(401);
    expect(await rows(testApp)).toEqual([]);
  });

  test("joins a trip: pending, with a reference, and the details kept apart", async () => {
    const testApp = await setUp();

    const response = await register(testApp.app, "behia", tripForm, testApp.token);

    expect(response.status).toBe(201);
    const reply = await json(response);
    expect(reply).toEqual({ id: expect.any(String), status: "pending", reference: expect.stringMatching(/^CD-\d{4}$/) });
    const [row] = await rows(testApp);
    expect(row).toMatchObject({ id: reply.id, userId: testApp.id, eventId: "behia", roleId: "kids", status: "pending" });
    const [details] = await testApp.db.select().from(schema.registrationDetails);
    expect(details).toMatchObject({
      registrationId: reply.id,
      phone: "09175550142",
      messenger: "Ana Santos",
      emergencyName: "Maria Santos",
      emergencyPhone: "09175550198",
      notes: "Allergic to shrimp",
    });
  });

  test("the event page then shows the registration and the place taken", async () => {
    const testApp = await setUp();
    await register(testApp.app, "behia", tripForm, testApp.token);

    const detail = await json(
      await testApp.app.request("/events/behia", { headers: { Authorization: `Bearer ${testApp.token}` } }),
    );

    expect(detail.me).toEqual({ status: "pending", waiverSigned: false, paid: false });
    expect(detail.event.registeredCount).toBe(1);
    expect(detail.roles[0]).toMatchObject({ id: "kids", slotsLeft: 2 });
  });

  test("references count up and never repeat", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);

    const first = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    const second = await json(await register(testApp.app, "behia", tripForm, benSession.token));

    expect(first.reference).not.toBe(second.reference);
  });

  test("a camp needs no role, and a role sent anyway is ignored", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);

    expect((await register(testApp.app, "camp-feb", campForm, testApp.token)).status).toBe(201);
    expect((await register(testApp.app, "camp-feb", { ...campForm, role: "kids" }, benSession.token)).status).toBe(201);

    expect((await rows(testApp)).map((row) => row.roleId)).toEqual([null, null]);
  });

  test('"Wherever I\'m needed" registers with no role', async () => {
    const testApp = await setUp();

    await register(testApp.app, "behia", { ...tripForm, role: "anywhere" }, testApp.token);

    expect((await rows(testApp))[0]?.roleId).toBeNull();
  });

  test("numbers are stored as 09…, whatever was typed", async () => {
    const testApp = await setUp();

    await register(testApp.app, "behia", { ...tripForm, phone: "+63 917 555 0142", emergencyPhone: "0917-555-0198" }, testApp.token);

    const [details] = await testApp.db.select().from(schema.registrationDetails);
    expect(details).toMatchObject({ phone: "09175550142", emergencyPhone: "09175550198" });
  });

  test("the guardian, minor and signature fields are ignored: no permit, nothing signed", async () => {
    const testApp = await setUp();

    const response = await register(
      testApp.app,
      "behia",
      { ...tripForm, isMinor: true, guardianName: "Rosa Santos", guardianPhone: "09175550111" },
      testApp.token,
    );

    expect(response.status).toBe(201);
    expect(await json(response)).not.toHaveProperty("permit");
    const [row] = await rows(testApp);
    expect(row?.waiverSigned).toBe(false);
    expect(JSON.stringify(await testApp.db.select().from(schema.registrationDetails))).not.toMatch(/Rosa|09175550111/);
  });

  test.each([
    ["no role on a trip", { ...tripForm, role: undefined }, "Pick a team, or Wherever I'm needed."],
    ["a role the trip doesn't have", { ...tripForm, role: "dancing" }, "Pick a team, or Wherever I'm needed."],
    ["no mobile", { ...tripForm, phone: "" }, "Enter a mobile number."],
    ["a short mobile", { ...tripForm, phone: "0917555" }, "This number is too short. Enter all 11 digits, starting with 09."],
    ["no emergency name", { ...tripForm, emergencyName: "  " }, "Enter who we should call."],
    ["a long emergency name", { ...tripForm, emergencyName: "x".repeat(101) }, "Use 100 characters or fewer for their name."],
    ["a bad emergency mobile", { ...tripForm, emergencyPhone: "12345" }, "Enter a mobile number that starts with 09."],
    ["long notes", { ...tripForm, notes: "x".repeat(1001) }, "Use 1,000 characters or fewer for your notes."],
    ["a long Messenger name", { ...tripForm, messenger: "x".repeat(101) }, "Use 100 characters or fewer for your Messenger name."],
    ["a missing field", { role: "kids" }, "Check the details and try again."],
  ])("refuses %s, in the app's words, and saves nothing", async (_, body, message) => {
    const testApp = await setUp();

    const response = await register(testApp.app, "behia", body, testApp.token);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message });
    expect(await rows(testApp)).toEqual([]);
  });

  test("needs an Idempotency-Key", async () => {
    const testApp = await setUp();

    const response = await register(testApp.app, "behia", tripForm, testApp.token, null);

    expect(response.status).toBe(400);
    expect(await rows(testApp)).toEqual([]);
  });

  test("a retry with the same key gets the first registration back, not a second one", async () => {
    const testApp = await setUp();
    const key = crypto.randomUUID();

    const first = await register(testApp.app, "behia", tripForm, testApp.token, key);
    const retry = await register(testApp.app, "behia", tripForm, testApp.token, key);

    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(await first.json());
    expect(await rows(testApp)).toHaveLength(1);
  });

  test("two taps at once with the same key make one registration", async () => {
    const testApp = await setUp();
    const key = crypto.randomUUID();

    const replies = await Promise.all([
      register(testApp.app, "behia", tripForm, testApp.token, key),
      register(testApp.app, "behia", tripForm, testApp.token, key),
    ]);

    expect(replies.map((reply) => reply.status)).toEqual([201, 201]);
    expect(await rows(testApp)).toHaveLength(1);
  });

  test("the same key from another person is their own", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    const key = "same-key";

    await register(testApp.app, "behia", tripForm, testApp.token, key);
    const forBen = await register(testApp.app, "behia", tripForm, benSession.token, key);

    expect(forBen.status).toBe(201);
    expect(await rows(testApp)).toHaveLength(2);
  });

  test("registering again with a new key is refused", async () => {
    const testApp = await setUp();
    await register(testApp.app, "behia", tripForm, testApp.token);
    await register(testApp.app, "camp-feb", campForm, testApp.token);

    const trip = await register(testApp.app, "behia", tripForm, testApp.token);
    const camp = await register(testApp.app, "camp-feb", campForm, testApp.token);

    expect(trip.status).toBe(400);
    expect(await trip.json()).toEqual(alreadyRegistered);
    expect(await camp.json()).toEqual({ message: "You're already registered for this camp." });
    expect(await rows(testApp)).toHaveLength(2);
  });

  test("someone whose registration was cancelled can register again, with the new details", async () => {
    const testApp = await setUp();
    const first = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    await testApp.db
      .update(schema.registration)
      .set({ status: "cancelled", cancelNote: "Boat permit refused.", paid: true })
      .where(eq(schema.registration.id, first.id));

    const again = await register(testApp.app, "behia", { ...tripForm, role: "cooking", notes: "" }, testApp.token);

    expect(again.status).toBe(201);
    const [row] = await rows(testApp);
    expect(row).toMatchObject({ status: "pending", roleId: "cooking", cancelNote: null, paid: false });
    const [details] = await testApp.db.select().from(schema.registrationDetails);
    expect(details?.notes).toBeNull();
  });

  test("a full event is a 409; asking for the waiting list joins it", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ capacity: 1 }).where(eq(schema.event.id, "behia"));
    await addRegistrations(testApp.db, "behia", 1);

    const full = await register(testApp.app, "behia", tripForm, testApp.token);
    const waitlisted = await register(testApp.app, "behia", { ...tripForm, waitlist: true }, testApp.token);

    expect(full.status).toBe(409);
    expect(await full.json()).toEqual(lastSlotTaken);
    expect(waitlisted.status).toBe(201);
    expect(await json(waitlisted)).toMatchObject({ status: "waitlisted" });
  });

  test("a full role is a 409 too; the waiting list keeps the role", async () => {
    const testApp = await setUp();
    await addRegistrations(testApp.db, "behia", 3, { roleId: "kids" });

    const full = await register(testApp.app, "behia", tripForm, testApp.token);
    const waitlisted = await register(testApp.app, "behia", { ...tripForm, waitlist: true }, testApp.token);

    expect(full.status).toBe(409);
    expect(await json(waitlisted)).toMatchObject({ status: "waitlisted" });
    const mine = (await rows(testApp)).find((row) => row.userId === testApp.id);
    expect(mine).toMatchObject({ roleId: "kids", status: "waitlisted" });
  });

  test("asking for the waiting list when a place is free gives the place", async () => {
    const testApp = await setUp();

    const reply = await json(await register(testApp.app, "behia", { ...tripForm, waitlist: true }, testApp.token));

    expect(reply.status).toBe("pending");
  });

  test("waitlisted and cancelled people don't take a place", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ capacity: 1 }).where(eq(schema.event.id, "behia"));
    await addRegistrations(testApp.db, "behia", 2, { status: "waitlisted" });
    await addRegistrations(testApp.db, "behia", 2, { status: "cancelled" });

    const reply = await json(await register(testApp.app, "behia", tripForm, testApp.token));

    expect(reply.status).toBe("pending");
  });

  test("two people for the last place: one gets it, the other a 409", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    await testApp.db.update(schema.event).set({ capacity: 1 }).where(eq(schema.event.id, "behia"));

    const replies = await Promise.all([
      register(testApp.app, "behia", tripForm, testApp.token),
      register(testApp.app, "behia", tripForm, benSession.token),
    ]);

    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
    expect(await rows(testApp)).toHaveLength(1);
  });

  test.each(["draft", "ended", "no-such-event"])("%s is a 404", async (id) => {
    const testApp = await setUp();

    const response = await register(testApp.app, id, tripForm, testApp.token);

    expect(response.status).toBe(404);
    expect(await rows(testApp)).toEqual([]);
  });

  test("a closed or started event is refused", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ closed: true }).where(eq(schema.event.id, "bulan"));

    const closed = await register(testApp.app, "bulan", { ...tripForm, role: "kids" }, testApp.token);
    // Behia under way (moving the clock instead would end Ana's session).
    await testApp.db.update(schema.event).set({ startsAt: new Date("2026-11-30T00:00:00Z") }).where(eq(schema.event.id, "behia"));
    const started = await register(testApp.app, "behia", tripForm, testApp.token);

    for (const response of [closed, started]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Registration for this trip has closed." });
    }
    expect(await rows(testApp)).toEqual([]);
  });
});

describe("POST /me/registrations/{id}/payment-sent", () => {
  test("records once that the person sent the fee; paid stays for a coordinator", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));

    const response = await paymentSent(testApp.app, id, testApp.token);
    const [first] = await rows(testApp);
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
    await paymentSent(testApp.app, id, testApp.token);
    const [second] = await rows(testApp);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(first?.paymentSentAt).toBeInstanceOf(Date);
    expect(second?.paymentSentAt).toEqual(first?.paymentSentAt);
    expect(second?.paid).toBe(false);
  });

  test("needs a session", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));

    expect((await paymentSent(testApp.app, id)).status).toBe(401);
  });

  test("only for your own registration, and not a cancelled one", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    const bens = await json(await register(testApp.app, "camp-feb", campForm, benSession.token));
    await testApp.db.update(schema.registration).set({ status: "cancelled" }).where(eq(schema.registration.id, bens.id));

    const others = await paymentSent(testApp.app, id, benSession.token);
    const cancelled = await paymentSent(testApp.app, bens.id, benSession.token);
    const unknown = await paymentSent(testApp.app, "no-such-registration", testApp.token);

    for (const response of [others, cancelled, unknown]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: "We couldn't find that registration." });
    }
    expect((await rows(testApp)).every((row) => row.paymentSentAt === null)).toBe(true);
    expect(await receipts(testApp)).toEqual([]);
  });
});

describe("Payment receipts", () => {
  test.each([
    ["a screenshot", jpeg, "image/jpeg"],
    ["a PNG", png, "image/png"],
    ["a PDF", pdf, "application/pdf"],
  ])("keeps %s, typed by its first bytes", async (_, bytes, type) => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));

    // The app's label is ignored: the bytes say what the file is.
    const response = await paymentSent(testApp.app, id, testApp.token, receiptForm(bytes, "application/octet-stream"));

    expect(response.status).toBe(200);
    const [receipt] = await receipts(testApp);
    expect(receipt?.registrationId).toBe(id);
    expect(receipt?.contentType).toBe(type);
    expect(Buffer.from(receipt?.data ?? [])).toEqual(Buffer.from(bytes));
  });

  test("a missing receipt, another kind of file or an empty one is refused", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    const noFile = new FormData();
    noFile.append("receipt", "not a file");
    const gif = new TextEncoder().encode("GIF89a");

    const missing = await paymentSent(testApp.app, id, testApp.token, new FormData());
    const text = await paymentSent(testApp.app, id, testApp.token, noFile);
    const jsonBody = await testApp.app.request(`/me/registrations/${id}/payment-sent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${testApp.token}` },
      body: "{}",
    });
    const wrongKind = await paymentSent(testApp.app, id, testApp.token, receiptForm(gif, "image/jpeg"));
    const empty = await paymentSent(testApp.app, id, testApp.token, receiptForm(new Uint8Array()));

    for (const response of [missing, text, jsonBody]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Add your receipt." });
    }
    for (const response of [wrongKind, empty]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Choose a screenshot or a PDF." });
    }
    expect((await rows(testApp))[0]?.paymentSentAt).toBeNull();
    expect(await receipts(testApp)).toEqual([]);
  });

  test("a receipt over 10 MB is refused; exactly 10 MB is kept", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    const tenMB = new Uint8Array(10 * 1024 * 1024);
    tenMB.set(jpeg);
    const justOver = new Uint8Array(10 * 1024 * 1024 + 1);
    justOver.set(jpeg);
    const farOver = new Uint8Array(12 * 1024 * 1024);
    farOver.set(jpeg);

    const over = await paymentSent(testApp.app, id, testApp.token, receiptForm(justOver));
    const wayOver = await paymentSent(testApp.app, id, testApp.token, receiptForm(farOver));

    for (const response of [over, wayOver]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: "Choose a file smaller than 10 MB." });
    }
    expect(await receipts(testApp)).toEqual([]);
    expect((await paymentSent(testApp.app, id, testApp.token, receiptForm(tenMB))).status).toBe(200);
  });

  test("JSON routes keep their 1 MB limit", async () => {
    const testApp = await setUp();
    const response = await register(testApp.app, "behia", { ...tripForm, notes: "x".repeat(1024 * 1024) }, testApp.token);

    expect(response.status).toBe(413);
  });

  test("sending again replaces the receipt and keeps the first time", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    await paymentSent(testApp.app, id, testApp.token, receiptForm(jpeg));
    const [first] = await rows(testApp);
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));

    await paymentSent(testApp.app, id, testApp.token, receiptForm(pdf, "application/pdf", "gcash.pdf"));

    expect(await receipts(testApp)).toEqual([expect.objectContaining({ contentType: "application/pdf" })]);
    expect((await rows(testApp))[0]?.paymentSentAt).toEqual(first?.paymentSentAt);
  });

  test("a sixth upload in 10 minutes waits, and isn't read", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    for (let i = 0; i < 5; i++) {
      expect((await paymentSent(testApp.app, id, testApp.token, receiptForm(jpeg))).status).toBe(200);
    }

    const sixth = await paymentSent(testApp.app, id, testApp.token, receiptForm(pdf));

    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await receipts(testApp)).toEqual([expect.objectContaining({ contentType: "image/jpeg" })]);
  });

  test("deleting the account deletes the receipt", async () => {
    const testApp = await setUp();
    const { id } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    await paymentSent(testApp.app, id, testApp.token);

    await testApp.app.request("/auth/delete-user", {
      method: "POST",
      headers: { Authorization: `Bearer ${testApp.token}` },
    });

    expect(await receipts(testApp)).toEqual([]);
  });

  test("receipts are deleted once the trip is over, not before", async () => {
    const testApp = await setUp();
    const behia = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    const bulan = await json(await register(testApp.app, "bulan", tripForm, testApp.token));
    await paymentSent(testApp.app, behia.id, testApp.token);
    await paymentSent(testApp.app, bulan.id, testApp.token);
    const [behiaEvent] = await testApp.db.select().from(schema.event).where(eq(schema.event.id, "behia"));

    await deleteFinishedTripReceipts(testApp.db, new Date((behiaEvent?.endsAt?.getTime() ?? 0) - 1));
    expect(await receipts(testApp)).toHaveLength(2);

    await deleteFinishedTripReceipts(testApp.db, behiaEvent?.endsAt ?? new Date());
    expect((await receipts(testApp)).map((receipt) => receipt.registrationId)).toEqual([bulan.id]);
  });
});

describe("Registrations and the account", () => {
  test("GET me/export includes the reference, payment time and details", async () => {
    const testApp = await setUp();
    const { id, reference } = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    await paymentSent(testApp.app, id, testApp.token);

    const data = await json(
      await testApp.app.request("/me/export", { headers: { Authorization: `Bearer ${testApp.token}` } }),
    );

    expect(data.registrations).toEqual([
      expect.objectContaining({
        event: "behia",
        reference,
        paymentSentAt: expect.any(String),
        details: {
          phone: "09175550142",
          messenger: "Ana Santos",
          emergencyName: "Maria Santos",
          emergencyPhone: "09175550198",
          notes: "Allergic to shrimp",
        },
      }),
    ]);
  });

  test("deleting the account deletes the registration and its details", async () => {
    const testApp = await setUp();
    await register(testApp.app, "behia", tripForm, testApp.token);

    await testApp.app.request("/auth/delete-user", {
      method: "POST",
      headers: { Authorization: `Bearer ${testApp.token}` },
    });

    expect(await rows(testApp)).toEqual([]);
    expect(await testApp.db.select().from(schema.registrationDetails)).toEqual([]);
  });
});

describe("Review fixes", () => {
  test("references start at CD-1001 and keep every digit past 9,999", async () => {
    const testApp = await setUp();
    const benSession = await signedIn(testApp, ben);

    const first = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    await testApp.db.execute(sql`select setval('registration_reference_seq', 9999)`);
    const tenThousandth = await register(testApp.app, "bulan", tripForm, testApp.token);
    const next = await register(testApp.app, "bulan", tripForm, benSession.token);

    expect(first.reference).toBe("CD-1001");
    expect(await json(tenThousandth)).toMatchObject({ reference: "CD-10000" });
    expect(await json(next)).toMatchObject({ reference: "CD-10001" });
  });

  test("registering again after a cancellation gets a new reference and date", async () => {
    const testApp = await setUp();
    const first = await json(await register(testApp.app, "behia", tripForm, testApp.token));
    const [before] = await rows(testApp);
    await testApp.db.update(schema.registration).set({ status: "cancelled" }).where(eq(schema.registration.id, first.id));
    vi.setSystemTime(new Date("2026-12-03T00:00:00Z"));

    const again = await json(await register(testApp.app, "behia", tripForm, testApp.token));

    const [after] = await rows(testApp);
    expect(again.reference).not.toBe(first.reference);
    expect(after?.createdAt.getTime()).toBeGreaterThan(before?.createdAt.getTime() ?? 0);
  });

  test("someone on the waiting list can't mark a fee as sent", async () => {
    const testApp = await setUp();
    await testApp.db.update(schema.event).set({ capacity: 0 }).where(eq(schema.event.id, "behia"));
    const { id } = await json(await register(testApp.app, "behia", { ...tripForm, waitlist: true }, testApp.token));

    const response = await paymentSent(testApp.app, id, testApp.token);

    expect(response.status).toBe(404);
    expect((await rows(testApp))[0]?.paymentSentAt).toBeNull();
  });

  test("a key already used for another event is refused, not answered with that event", async () => {
    const testApp = await setUp();
    const key = crypto.randomUUID();
    await register(testApp.app, "behia", tripForm, testApp.token, key);

    const response = await register(testApp.app, "bulan", tripForm, testApp.token, key);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Check the details and try again." });
    expect(await rows(testApp)).toHaveLength(1);
  });
});
