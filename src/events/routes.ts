import { and, asc, eq, getTableColumns, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { mobileProblem, normalizedMobile } from "../account/mobile.ts";
import type { Auth } from "../auth/auth.ts";
import { clientIp, optionalUser, signedInUser, tooManyTries } from "../auth/routes.ts";
import { countEvent, hashedKey, secondsToWait } from "../auth/throttle.ts";
import type { Db } from "../db/client.ts";
import { event, eventRole, registration, registrationDetails } from "../db/schema.ts";
import { shownChannels } from "../giving/channels.ts";
import type { PhotoLinks } from "../stories/photos.ts";

export type EventRow = typeof event.$inferSelect;
type RegistrationRow = typeof registration.$inferSelect;

/** Statuses that hold a place. Waitlisted and cancelled people don't. */
export const holdsPlace = inArray(registration.status, ["pending", "going"]);

/** Reads one address may make a minute, across both routes. */
export const eventReadsPerMinute = 120;

/** When an event is over: its end time, or for a one-day event the end of its Manila day. */
export const endsAt = sql`coalesce(${event.endsAt}, (date_trunc('day', ${event.startsAt} at time zone 'Asia/Manila') + interval '1 day') at time zone 'Asia/Manila')`;

export const published = (now: Date) => and(isNotNull(event.publishedAt), lte(event.publishedAt, now));

/** What the list shows: published and not yet over. */
export const visible = (now: Date) => and(published(now), gt(endsAt, now));

/**
 * What `POST events/{id}/registrations` reads. The app also still sends
 * `isMinor`, `signature`, `guardianName` and `guardianPhone`: the owner dropped
 * the guardian permit and the waiver (2026-12-17), so they are ignored.
 */
const registrationBody = z.object({
  role: z.string().max(1000).nullish(),
  phone: z.string().max(40),
  messenger: z.string().max(1000).nullish(),
  emergencyName: z.string().max(1000),
  emergencyPhone: z.string().max(40),
  notes: z.string().max(10000).nullish(),
  waitlist: z.boolean().default(false),
});

type RegistrationForm = z.infer<typeof registrationBody>;

/** The first problem with the form, in the app's own words (`RegistrationForm.errors`). */
function registrationProblem(form: RegistrationForm, kind: "trip" | "camp", roleIds: string[]) {
  if (kind === "trip" && (!form.role || (form.role !== "anywhere" && !roleIds.includes(form.role)))) {
    return "Pick a team, or Wherever I'm needed.";
  }
  const problem = mobileProblem(form.phone);
  if (problem) return problem;
  if ((form.messenger?.trim().length ?? 0) > 100) return "Use 100 characters or fewer for your Messenger name.";
  if (form.emergencyName.trim() === "") return "Enter who we should call.";
  if (form.emergencyName.trim().length > 100) return "Use 100 characters or fewer for their name.";
  return mobileProblem(form.emergencyPhone) ?? ((form.notes?.trim().length ?? 0) > 1000 ? "Use 1,000 characters or fewer for your notes." : undefined);
}

/** Empty optional text is stored as null. */
const textOrNull = (text: string | null | undefined) => text?.trim() || null;

/** ISO 8601 without milliseconds: the app's `.iso8601` date parser rejects them. */
export const iso = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Public and unauthenticated, so each address gets a budget. Reads with the same purpose share it. */
export function readLimit(db: Db, purpose = "event-reads", perMinute = eventReadsPerMinute): MiddlewareHandler {
  return async (c, next) => {
    const key = hashedKey(purpose, clientIp(c.req.header("X-Forwarded-For")) ?? "unknown");
    if ((await countEvent(db, key, 60)) > perMinute) {
      throw tooManyTries(await secondsToWait(db, key, perMinute, 60), "Too many requests. Try again in a minute.");
    }
    await next();
  };
}

/** The caller's place on an event: the app's `MeDTO`. */
export const meBlock = (mine: RegistrationRow | undefined) =>
  mine && {
    status: mine.status,
    waiverSigned: mine.waiverSigned,
    paid: mine.paid,
    cancelNote: mine.status === "cancelled" ? (mine.cancelNote ?? undefined) : undefined,
  };

/** The meeting point is only for people who are going. */
export const meetupBlock = (row: EventRow, mine: RegistrationRow | undefined) =>
  mine?.status === "going" && row.meetupPoint && row.meetupTime ? { point: row.meetupPoint, time: row.meetupTime } : undefined;

/** The app's `EventDTO`. Missing values are left out, not sent as null. */
export function card(row: EventRow, taken: number, now: Date, links: PhotoLinks) {
  const status = row.closed || row.startsAt <= now ? "closed" : row.capacity !== null && taken >= row.capacity ? "full" : "open";
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    place: row.place ?? undefined,
    travelTime: row.travelTime ?? undefined,
    startsAt: iso(row.startsAt),
    endsAt: row.endsAt ? iso(row.endsAt) : undefined,
    fee: row.feeMinor === null ? undefined : { amountMinor: row.feeMinor, currency: row.feeCurrency },
    payBy: row.payBy ? iso(row.payBy) : undefined,
    capacity: row.capacity ?? undefined,
    registeredCount: taken,
    status,
    heroImageURL: links.cover(row.photos) ?? row.heroImageUrl ?? undefined,
  };
}

/** Public event reads: `GET events` and `GET events/{id}`. A signed-in caller also gets their own registration. */
export function eventRoutes(auth: Auth, db: Db, links: PhotoLinks) {
  const routes = new Hono();

  routes.use(readLimit(db));

  /** Places taken per event, in one query. */
  async function takenByEvent(ids: string[]) {
    if (ids.length === 0) return new Map<string, number>();
    const rows = await db
      .select({ eventId: registration.eventId, taken: sql<number>`count(*)::int` })
      .from(registration)
      .where(and(inArray(registration.eventId, ids), holdsPlace))
      .groupBy(registration.eventId);
    return new Map(rows.map((row) => [row.eventId, row.taken]));
  }

  routes.get("/", async (c) => {
    const now = new Date();
    // shortcut: no paging, capped at 100; add a cursor if there are ever that many upcoming events.
    const rows = await db.select().from(event).where(visible(now)).orderBy(asc(event.startsAt), asc(event.id)).limit(100);
    const taken = await takenByEvent(rows.map((row) => row.id));
    return c.json(rows.map((row) => card(row, taken.get(row.id) ?? 0, now, links)));
  });

  routes.get("/:id", async (c) => {
    // It can carry the caller's own registration.
    c.header("Cache-Control", "no-store");
    const now = new Date();
    const id = c.req.param("id");
    const notFound = new HTTPException(404, { message: "We couldn't find that event." });
    const [row] =
      id.length > 100
        ? []
        : await db
            .select({ ...getTableColumns(event), ended: sql<boolean>`${endsAt} <= ${now}` })
            .from(event)
            .where(and(eq(event.id, id), published(now)));
    if (!row) throw notFound;

    const user = await optionalUser(auth, c);
    const [mine] = user
      ? await db.select().from(registration).where(and(eq(registration.eventId, id), eq(registration.userId, user.id)))
      : [];
    // An event that's over stays open to the people who were on it.
    if (row.ended && !mine) throw notFound;

    const roles = await db.select().from(eventRole).where(eq(eventRole.eventId, id)).orderBy(asc(eventRole.position), asc(eventRole.id));
    const takenByRole = await db
      .select({ roleId: registration.roleId, taken: sql<number>`count(*)::int` })
      .from(registration)
      .where(and(eq(registration.eventId, id), holdsPlace))
      .groupBy(registration.roleId);
    const taken = takenByRole.reduce((sum, role) => sum + role.taken, 0);
    const takenIn = new Map(takenByRole.map((role) => [role.roleId, role.taken]));

    // Sent to everyone on an event with a fee: the app's Pay screen right after
    // registering uses the detail it loaded before the person registered.
    const { gcash } = row.feeMinor ? await shownChannels(db, now) : {};
    const hasLocation = row.locationName && row.latitude !== null && row.longitude !== null;

    return c.json({
      event: card(row, taken, now, links),
      summary: row.summary,
      background: row.background,
      photos: links.shown(row.photos).map((photo) => photo.url),
      roles: roles.map((role) => ({
        id: role.id,
        name: role.name,
        summary: role.summary,
        icon: role.icon ?? undefined,
        slotsLeft: role.slots === null ? undefined : Math.max(role.slots - (takenIn.get(role.id) ?? 0), 0),
      })),
      people: row.people ?? undefined,
      location: hasLocation
        ? { name: row.locationName, area: row.locationArea ?? undefined, latitude: row.latitude, longitude: row.longitude }
        : undefined,
      covers: row.covers,
      notCovered: row.notCovered ?? undefined,
      bringList: row.bringList,
      me: meBlock(mine),
      meetup: meetupBlock(row, mine),
      waiver: row.waiverText ? { text: row.waiverText, pdfUrl: row.waiverPdfUrl ?? undefined } : undefined,
      pay: gcash ? { gcash: gcash.number } : undefined,
    });
  });

  routes.post("/:id/registrations", async (c) => {
    const user = await signedInUser(auth, c);
    const key = c.req.header("Idempotency-Key")?.trim();
    const parsed = registrationBody.safeParse(await c.req.json());
    if (!key || key.length > 200 || !parsed.success) throw new HTTPException(400, { message: "Check the details and try again." });
    const form = parsed.data;
    const now = new Date();
    const id = c.req.param("id");

    const saved = await db.transaction(async (tx) => {
      // Locks the event, so two people can't both take its last place.
      const [row] =
        id.length > 100
          ? []
          : await tx
              .select({ ...getTableColumns(event), ended: sql<boolean>`${endsAt} <= ${now}` })
              .from(event)
              .where(and(eq(event.id, id), published(now)))
              .for("update");
      // A retry after a timeout gets the first registration back, checked after
      // the lock so two taps at once can't both pass.
      const [earlier] = await tx
        .select()
        .from(registration)
        .where(and(eq(registration.userId, user.id), eq(registration.idempotencyKey, key)));
      if (earlier && earlier.eventId !== id) throw new HTTPException(400, { message: "Check the details and try again." });
      if (earlier) return earlier;
      if (!row || row.ended) throw new HTTPException(404, { message: "We couldn't find that event." });
      if (row.closed || row.startsAt <= now) {
        throw new HTTPException(400, { message: `Registration for this ${row.kind} has closed.` });
      }

      const roles = await tx.select().from(eventRole).where(eq(eventRole.eventId, id));
      const problem = registrationProblem(form, row.kind, roles.map((role) => role.id));
      if (problem) throw new HTTPException(400, { message: problem });

      const [existing] = await tx
        .select()
        .from(registration)
        .where(and(eq(registration.eventId, id), eq(registration.userId, user.id)));
      if (existing && existing.status !== "cancelled") {
        throw new HTTPException(400, { message: `You're already registered for this ${row.kind}.` });
      }

      const roleId = row.kind === "trip" && form.role !== "anywhere" ? (form.role ?? null) : null;
      const takenIn = async (inRole: boolean) => {
        const [count] = await tx
          .select({ taken: sql<number>`count(*)::int` })
          .from(registration)
          .where(and(eq(registration.eventId, id), holdsPlace, inRole && roleId ? eq(registration.roleId, roleId) : undefined));
        return count?.taken ?? 0;
      };
      const slots = roles.find((role) => role.id === roleId)?.slots ?? null;
      const full =
        (row.capacity !== null && (await takenIn(false)) >= row.capacity) || (slots !== null && (await takenIn(true)) >= slots);
      if (full && !form.waitlist) throw new HTTPException(409, { message: "The last slot was just taken." });

      const values = {
        status: full ? ("waitlisted" as const) : ("pending" as const),
        roleId,
        idempotencyKey: key,
        waiverSigned: false,
        paid: false,
        cancelNote: null,
        paymentSentAt: null,
        packed: [],
        remindNightBefore: true,
      };
      // A cancelled registration is reused (one row per person per event), as a new
      // registration: a new reference, so an old refunded payment can't be mistaken for it.
      const [made] = existing
        ? await tx
            .update(registration)
            .set({ ...values, reference: sql`default`, createdAt: now })
            .where(eq(registration.id, existing.id))
            .returning()
        : await tx
            .insert(registration)
            .values({ ...values, eventId: id, userId: user.id })
            .returning();
      if (!made) throw new Error("The registration wasn't saved.");
      const details = {
        phone: normalizedMobile(form.phone) ?? form.phone,
        messenger: textOrNull(form.messenger),
        emergencyName: form.emergencyName.trim(),
        emergencyPhone: normalizedMobile(form.emergencyPhone) ?? form.emergencyPhone,
        notes: textOrNull(form.notes),
        updatedAt: now,
      };
      await tx
        .insert(registrationDetails)
        .values({ registrationId: made.id, ...details })
        .onConflictDoUpdate({ target: registrationDetails.registrationId, set: details });
      return made;
    });

    return c.json({ id: saved.id, status: saved.status, reference: saved.reference }, 201);
  });

  return routes;
}
