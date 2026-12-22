import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import { signedInUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import { event, eventRole, registration, scheduleItem } from "../db/schema.ts";
import { iso, published } from "../events/routes.ts";
import { storiesAbout } from "../stories/routes.ts";
import type { PhotoLinks } from "../stories/photos.ts";

/** A bring-list item's id: its title in lowercase with dashes ("Water bottle" → "water-bottle"). */
export const bringId = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const notFound = new HTTPException(404, { message: "We couldn't find that registration." });
const badBody = () => new HTTPException(400, { message: "Check the details and try again." });
const optionalIso = (date: Date | null) => (date ? iso(date) : undefined);

/**
 * My Trips: `GET me/trips`, the packing ticks and the night-before reminder.
 * The meetup, the lead's phone and the schedule go only to people going.
 */
export function tripRoutes(auth: Auth, db: Db, links: PhotoLinks) {
  const routes = new Hono();

  routes.get("/trips", async (c) => {
    const { id: userId } = await signedInUser(auth, c);
    const rows = await db
      .select({ registration, event, team: eventRole })
      .from(registration)
      .innerJoin(event, eq(event.id, registration.eventId))
      .leftJoin(eventRole, and(eq(eventRole.eventId, registration.eventId), eq(eventRole.id, registration.roleId)))
      .where(and(eq(registration.userId, userId), published(new Date())))
      .orderBy(asc(event.startsAt));

    const goingTo = rows.filter((row) => row.registration.status === "going").map((row) => row.event.id);
    const items = goingTo.length
      ? await db
          .select({ item: scheduleItem, team: eventRole })
          .from(scheduleItem)
          .leftJoin(eventRole, and(eq(eventRole.eventId, scheduleItem.eventId), eq(eventRole.id, scheduleItem.roleId)))
          .where(inArray(scheduleItem.eventId, goingTo))
          .orderBy(asc(scheduleItem.startsAt))
      : [];

    const storyOf = await storiesAbout(db, rows.map((row) => row.event.id), new Date());

    return c.json(
      rows.map(({ registration: r, event: e, team }) => {
        const going = r.status === "going";
        return {
          registration: {
            id: r.id,
            status: r.status,
            paid: r.paid,
            cancelNote: r.status === "cancelled" ? (r.cancelNote ?? undefined) : undefined,
          },
          event: {
            id: e.id,
            kind: e.kind,
            name: e.title,
            place: e.place ?? undefined,
            heroImageURL: links.cover(e.photos) ?? e.heroImageUrl ?? undefined,
            startsAt: iso(e.startsAt),
            endsAt: optionalIso(e.endsAt),
            fee: e.feeMinor === null ? undefined : { amountMinor: e.feeMinor, currency: e.feeCurrency },
            payBy: optionalIso(e.payBy),
          },
          meetup:
            going && e.meetupPoint && e.meetupAt
              ? {
                  point: e.meetupPoint,
                  startsAt: iso(e.meetupAt),
                  latitude: e.meetupLatitude ?? undefined,
                  longitude: e.meetupLongitude ?? undefined,
                }
              : undefined,
          lead: e.leadName ? { name: e.leadName, phone: going ? (e.leadPhone ?? undefined) : undefined } : undefined,
          team: team ? { id: team.id, name: team.name } : undefined,
          storyId: storyOf.get(e.id),
          schedule: going
            ? e.schedulePublished
              ? {
                  published: true,
                  updatedAt: optionalIso(e.scheduleUpdatedAt),
                  items: items
                    .filter(({ item }) => item.eventId === e.id)
                    .map(({ item, team: itemTeam }) => ({
                      id: item.id,
                      startsAt: iso(item.startsAt),
                      endsAt: optionalIso(item.endsAt),
                      title: item.title,
                      summary: item.summary ?? undefined,
                      place: item.place ?? undefined,
                      latitude: item.latitude ?? undefined,
                      longitude: item.longitude ?? undefined,
                      team: itemTeam ? { id: itemTeam.id, name: itemTeam.name } : undefined,
                      bring: item.bring ?? undefined,
                      ask: item.askName ? { name: item.askName, phone: item.askPhone ?? undefined } : undefined,
                      movedFrom: optionalIso(item.movedFrom),
                    })),
                }
              : { published: false }
            : undefined,
          bring: e.bringList.map((title) => ({ id: bringId(title), title })),
          packed: r.packed,
          remindNightBefore: r.remindNightBefore,
        };
      }),
    );
  });

  /** The caller's own registration, unless cancelled, with its trip's bring list. */
  async function ownRegistration(userId: string, registrationId: string) {
    const [row] = await db
      .select({ id: registration.id, bringList: event.bringList })
      .from(registration)
      .innerJoin(event, eq(event.id, registration.eventId))
      .where(and(eq(registration.id, registrationId), eq(registration.userId, userId), ne(registration.status, "cancelled")));
    if (!row) throw notFound;
    return row;
  }

  routes.put("/registrations/:id/packed/:itemId", async (c) => {
    const { id: userId } = await signedInUser(auth, c);
    const body = z.object({ packed: z.boolean() }).safeParse(await c.req.json());
    if (!body.success) throw badBody();
    const own = await ownRegistration(userId, c.req.param("id"));
    const item = c.req.param("itemId");
    if (!own.bringList.some((title) => bringId(title) === item)) {
      throw new HTTPException(404, { message: "We couldn't find that item." });
    }
    // One statement: the item is removed, then added back when ticked, so it's never there twice.
    const without = sql`array_remove(${registration.packed}, ${item})`;
    await db
      .update(registration)
      .set({ packed: body.data.packed ? sql`array_append(${without}, ${item})` : without })
      .where(eq(registration.id, own.id));
    return c.json({});
  });

  routes.put("/registrations/:id/reminder", async (c) => {
    const { id: userId } = await signedInUser(auth, c);
    const body = z.object({ on: z.boolean() }).safeParse(await c.req.json());
    if (!body.success) throw badBody();
    const own = await ownRegistration(userId, c.req.param("id"));
    await db.update(registration).set({ remindNightBefore: body.data.on }).where(eq(registration.id, own.id));
    return c.json({});
  });

  return routes;
}
