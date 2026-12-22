import { and, asc, eq, getTableColumns, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { event, eventRole, scheduleItem } from "../db/schema.ts";
import type { EventRow } from "../events/routes.ts";
import { errorsOf, holds, isId, optional, text, typed } from "./content.ts";
import { day, type Errors, missingPage } from "./contentPages.ts";
import { isDuringTrip, local, mapPoint, midnight, mobile, moment, pointText } from "./events.ts";
import { schedulePage, schedulePartPage } from "./schedulePages.ts";

const partForm = z.object({
  title: text(100).pipe(z.string().min(1, "Enter a title.")),
  startsAt: moment.pipe(z.date("Pick when it starts.")),
  endsAt: moment,
  teamId: optional(100),
  place: optional(100),
  map: mapPoint,
  summary: optional(1000),
  bring: optional(200),
  askName: optional(100),
  askPhone: mobile,
});
type PartForm = z.output<typeof partForm>;

/** What is wrong between fields that are fine on their own. */
function clashes(form: PartForm, trip: EventRow, teams: { id: string }[]) {
  const errors: Errors = {};
  const during = `Pick a time during the trip, ${day.format(trip.startsAt)} to ${day.format(trip.endsAt ?? trip.startsAt)}.`;
  if (!isDuringTrip(trip, form.startsAt)) errors.startsAt = during;
  if (form.endsAt && !isDuringTrip(trip, form.endsAt)) errors.endsAt = during;
  if (form.endsAt && form.endsAt <= form.startsAt) errors.endsAt = "Pick an end after the start.";
  if (form.teamId && !teams.some((team) => team.id === form.teamId)) errors.teamId = "Pick a team from the list.";
  if (form.map && !form.place) errors.place = "Name the place too, or clear the map point.";
  if (form.askPhone && !form.askName) errors.askName = "Enter their name too.";
  return errors;
}

const version = sql<string>`md5(${scheduleItem}::text)`;

/** `/admin/events/{id}/schedule`: a trip's parts, and showing them to people going. `adminPages` puts its guard in front. */
export function scheduleAdminRoutes(db: Db) {
  const routes = new Hono();
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, pageHeaders);
  const listPath = (id: string, done: string) => `/admin/events/${encodeURIComponent(id)}/schedule?done=${done}`;

  /** Inside a transaction it locks the trip, so its dates and teams can't change halfway. */
  async function findTrip(from: Db | Tx, id: string, lock = false) {
    const query = from.select().from(event).where(eq(event.id, id));
    return (await (lock ? query.for("update") : query))[0];
  }
  const teamsOf = (from: Db | Tx, id: string) =>
    from.select({ id: eventRole.id, name: eventRole.name }).from(eventRole).where(eq(eventRole.eventId, id)).orderBy(eventRole.position, eventRole.id);
  const thisPart = (eventId: string, id: string) => and(eq(scheduleItem.eventId, eventId), eq(scheduleItem.id, id));
  const findPart = async (from: Db | Tx, eventId: string, id: string) =>
    (await from.select({ ...getTableColumns(scheduleItem), version }).from(scheduleItem).where(thisPart(eventId, id)))[0];

  async function list(from: Db | Tx, trip: EventRow, more: { done?: string | undefined; error?: string } = {}) {
    const items = await from
      .select({ id: scheduleItem.id, title: scheduleItem.title, startsAt: scheduleItem.startsAt, team: eventRole.name })
      .from(scheduleItem)
      .leftJoin(eventRole, and(eq(eventRole.eventId, scheduleItem.eventId), eq(eventRole.id, scheduleItem.roleId)))
      .where(eq(scheduleItem.eventId, trip.id))
      .orderBy(asc(scheduleItem.startsAt), scheduleItem.id);
    return schedulePage({ trip, shown: trip.schedulePublished, items: items.map((item) => ({ ...item, isOutside: !isDuringTrip(trip, item.startsAt) })), ...more });
  }

  routes.get("/:id/schedule", async (c) => {
    const trip = await findTrip(db, c.req.param("id"));
    return trip ? html(c, await list(db, trip, { done: c.req.query("done") })) : html(c, missingPage(), 404);
  });

  routes.post("/:id/schedule", async (c) => {
    const id = c.req.param("id");
    const show = (await c.req.parseBody()).action === "publish";
    return db.transaction(async (tx) => {
      const trip = await findTrip(tx, id, true);
      if (!trip) return html(c, missingPage(), 404);
      const [any] = await tx.select({ id: scheduleItem.id }).from(scheduleItem).where(eq(scheduleItem.eventId, id)).limit(1);
      if (show && !any) return html(c, await list(tx, trip, { error: "Add a part first." }), 400);
      if (show !== trip.schedulePublished) {
        await tx.update(event).set({ schedulePublished: show, ...(show && { scheduleUpdatedAt: new Date() }) }).where(eq(event.id, id));
      }
      return c.redirect(listPath(id, show ? "shown" : "hidden"), 303);
    });
  });

  routes.get("/:id/schedule/:partId", async (c) => {
    const { id, partId } = c.req.param();
    const trip = await findTrip(db, id);
    const part = partId === "new" ? undefined : await findPart(db, id, partId);
    if (!trip || (partId !== "new" && !part)) return html(c, missingPage(), 404);
    const teams = await teamsOf(db, id);
    if (!part) return html(c, schedulePartPage({ trip, teams, values: { startsAt: local(trip.startsAt) } }));
    const values = { ...typed(part), startsAt: local(part.startsAt), endsAt: local(part.endsAt), teamId: part.roleId ?? "", map: pointText(part.latitude, part.longitude) };
    return html(c, schedulePartPage({ trip, teams, id: part.id, version: part.version, values }));
  });

  routes.post("/:id/schedule/:partId", async (c) => {
    const { id: eventId, partId } = c.req.param();
    const form = await c.req.parseBody();
    const isNew = partId === "new";
    // The page picks a new part's id, so tapping twice adds it once.
    const id = isNew ? (isId(form.newId) ? form.newId : crypto.randomUUID()) : partId;
    const values = typed(form);
    const parsed = partForm.safeParse(form);

    return db.transaction(async (tx) => {
      const trip = await findTrip(tx, eventId, true);
      const now = trip && (await findPart(tx, eventId, id));
      if (!trip || (!isNew && !now)) return html(c, missingPage(), 404);
      const teams = await teamsOf(tx, eventId);
      const show = (status: 400 | 409, more: { errors?: Errors; changed?: boolean; version?: string }) =>
        html(c, schedulePartPage({ trip, teams, id: now?.id, newId: id, version: values.version, values, ...more }), status);
      const errors = parsed.success ? clashes(parsed.data, trip, teams) : errorsOf(parsed.error);
      if (!parsed.success || Object.keys(errors).length) return show(400, { errors });

      const { teamId, map, ...rest } = parsed.data;
      const columns = { ...rest, roleId: teamId, latitude: map?.latitude ?? null, longitude: map?.longitude ?? null };
      const saved = () => c.redirect(listPath(eventId, "saved"), 303);
      if (now && now.version !== values.version) {
        return holds(now, columns) ? saved() : show(409, { version: now.version, changed: true });
      }
      // "Moved from" is for people who saw the old time. The app shows only its hour, so another day would confuse.
      const before = now && (now.movedFrom ?? (trip.schedulePublished ? now.startsAt : null));
      const isMoved = before && before.getTime() !== columns.startsAt.getTime() && midnight(before) === midnight(columns.startsAt);
      const movedFrom = isMoved ? before : null;
      if (now) await tx.update(scheduleItem).set({ ...columns, movedFrom }).where(thisPart(eventId, id));
      else await tx.insert(scheduleItem).values({ ...columns, id, eventId });
      await tx.update(event).set({ scheduleUpdatedAt: new Date() }).where(eq(event.id, eventId));
      return saved();
    });
  });

  routes.post("/:id/schedule/:partId/delete", async (c) => {
    const { id, partId } = c.req.param();
    await db.transaction(async (tx) => {
      await findTrip(tx, id, true);
      const deleted = await tx.delete(scheduleItem).where(thisPart(id, partId)).returning({ id: scheduleItem.id });
      if (deleted.length) await tx.update(event).set({ scheduleUpdatedAt: new Date() }).where(eq(event.id, id));
    });
    return c.redirect(listPath(id, "deleted"), 303);
  });

  return routes;
}
