import { and, asc, eq, getTableColumns, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Auth } from "../auth/auth.ts";
import { clientIp, optionalUser, tooManyTries } from "../auth/routes.ts";
import { countEvent, hashedKey, secondsToWait } from "../auth/throttle.ts";
import type { Db } from "../db/client.ts";
import { event, eventRole, registration } from "../db/schema.ts";

type EventRow = typeof event.$inferSelect;

/** Statuses that hold a place. Waitlisted and cancelled people don't. */
const holdsPlace = inArray(registration.status, ["pending", "going"]);

/** Reads one address may make a minute, across both routes. */
export const eventReadsPerMinute = 120;

/** When an event is over: its end time, or for a one-day event the end of its Manila day. */
const endsAt = sql`coalesce(${event.endsAt}, (date_trunc('day', ${event.startsAt} at time zone 'Asia/Manila') + interval '1 day') at time zone 'Asia/Manila')`;

const published = (now: Date) => and(isNotNull(event.publishedAt), lte(event.publishedAt, now));

/** What the list shows: published and not yet over. */
const visible = (now: Date) => and(published(now), gt(endsAt, now));

/** ISO 8601 without milliseconds: the app's `.iso8601` date parser rejects them. */
const iso = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The app's `EventDTO`. Missing values are left out, not sent as null. */
function card(row: EventRow, taken: number, now: Date) {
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
    capacity: row.capacity ?? undefined,
    registeredCount: taken,
    status,
    heroImageURL: row.heroImageUrl ?? undefined,
  };
}

/** Public event reads: `GET events` and `GET events/{id}`. A signed-in caller also gets their own registration. */
export function eventRoutes(auth: Auth, db: Db) {
  const routes = new Hono();

  // Public and unauthenticated, so each address gets a budget.
  routes.use(async (c, next) => {
    const key = hashedKey("event-reads", clientIp(c.req.header("X-Forwarded-For")) ?? "unknown");
    if ((await countEvent(db, key, 60)) > eventReadsPerMinute) {
      throw tooManyTries(await secondsToWait(db, key, eventReadsPerMinute, 60), "Too many requests. Try again in a minute.");
    }
    await next();
  });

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
    return c.json(rows.map((row) => card(row, taken.get(row.id) ?? 0, now)));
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

    const hasLocation = row.locationName && row.latitude !== null && row.longitude !== null;

    return c.json({
      event: card(row, taken, now),
      summary: row.summary,
      background: row.background,
      photos: row.photos.filter((photo) => photo.hasConsent).map((photo) => photo.url),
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
      me: mine && {
        status: mine.status,
        waiverSigned: mine.waiverSigned,
        paid: mine.paid,
        cancelNote: mine.status === "cancelled" ? (mine.cancelNote ?? undefined) : undefined,
      },
      // The meeting point is only for people who are going.
      meetup:
        mine?.status === "going" && row.meetupPoint && row.meetupTime ? { point: row.meetupPoint, time: row.meetupTime } : undefined,
      waiver: row.waiverText ? { text: row.waiverText, pdfUrl: row.waiverPdfUrl ?? undefined } : undefined,
    });
  });

  return routes;
}
