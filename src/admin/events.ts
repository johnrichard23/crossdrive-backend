import { and, count, desc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { mobileProblem, normalizedMobile } from "../account/mobile.ts";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { event, eventRole, registration, scheduleItem } from "../db/schema.ts";
import { type EventRow, holdsPlace } from "../events/routes.ts";
import { bringId } from "../trips/routes.ts";
import { errorsOf, holds, isId, isLive, optional, text, typed } from "./content.ts";
import { contentListPage, day, type Errors, missingPage, type Values } from "./contentPages.ts";
import { eventPage, maxTeams, people, teamIcons } from "./eventPages.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A whole number, typed with or without commas and a peso sign. */
export const whole = (min: number, max: number, message: string) =>
  optional(20).transform((value, ctx) => {
    if (!value) return null;
    const digits = value.replace(/[₱,\s]/g, "");
    if (/^\d{1,9}$/.test(digits) && Number(digits) >= min && Number(digits) <= max) return Number(digits);
    ctx.addIssue(message);
    return z.NEVER;
  });
const amount = () => whole(1, 10_000_000, "Enter a number from 1 to 10,000,000.");

/** What a `datetime-local` field sends, read as Philippine time, which has no daylight saving. */
export const moment = optional(30)
  .pipe(z.iso.datetime({ local: true, error: "Pick a date and time." }).nullable())
  .transform((value) => (value ? new Date(`${value}+08:00`) : null))
  .refine((at) => !at || (at.getUTCFullYear() >= 2000 && at.getUTCFullYear() < 2100), "Check the year.");

export const mapPoint = optional(60).transform((value, ctx) => {
  if (!value) return null;
  const [, latitude, longitude] = /^\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/.exec(value) ?? [];
  if (latitude && longitude && Math.abs(Number(latitude)) <= 90 && Math.abs(Number(longitude)) <= 180) {
    return { latitude: Number(latitude), longitude: Number(longitude) };
  }
  ctx.addIssue("Paste two numbers, such as 12.8301, 123.8202.");
  return z.NEVER;
});

/** One item on each line. The app tells items apart by `bringId`, so each needs its own. */
const lines = (max: number) =>
  text(max).transform((value, ctx) => {
    const items = value.split("\n").map((item) => item.trim()).filter(Boolean);
    if (items.some((item) => !bringId(item))) ctx.addIssue("Start each line with a word.");
    return [...new Map(items.toReversed().map((item) => [bringId(item), item])).values()].toReversed();
  });

export const mobile = optional(20).transform((value, ctx) => {
  const problem = value && mobileProblem(value);
  if (problem) ctx.addIssue(problem);
  return value && (normalizedMobile(value) ?? null);
});

const dayMs = 24 * 60 * 60 * 1000;

const eventForm = z.object({
  kind: z.enum(["trip", "camp"], "Pick a kind."),
  title: text(100).pipe(z.string().min(1, "Enter a title.")),
  place: optional(100),
  travelTime: optional(60),
  startsAt: moment.pipe(z.date("Pick when it starts.")),
  // My Trips in the app drops a trip without an end.
  endsAt: moment.pipe(z.date("Pick when it ends.")),
  fee: whole(0, 1_000_000, "Use whole pesos, up to 1,000,000."),
  payBy: optional(20)
    .pipe(z.iso.date("Pick a day.").nullable())
    .transform((value) => (value ? new Date(`${value}T00:00+08:00`) : null)),
  capacity: amount(),
  closed: z.literal("yes").optional().transform(Boolean),
  summary: text(500),
  background: text(5000),
  people: amount(),
  locationName: optional(100),
  locationArea: optional(100),
  locationMap: mapPoint,
  covers: lines(1000),
  notCovered: optional(200),
  bringList: lines(2000),
  meetupTown: optional(100),
  meetupPoint: optional(100),
  meetupAt: moment,
  meetupMap: mapPoint,
  leadName: optional(100),
  leadPhone: mobile,
});
type EventForm = z.output<typeof eventForm>;

/** What is wrong between fields that are fine on their own. */
function clashes(form: EventForm) {
  const errors: Errors = {};
  if (form.endsAt <= form.startsAt) errors.endsAt = "Pick an end after the start.";
  if (form.payBy && form.payBy > form.startsAt) errors.payBy = "Pick a day before it starts.";
  if (form.locationName && !form.locationMap) errors.locationMap = "Add the map point too, or clear the place on the map.";
  if (form.locationMap && !form.locationName) errors.locationName = "Name the place too, or clear the map point.";
  if (form.meetupPoint && !form.meetupAt) errors.meetupAt = "Pick when to meet.";
  if (!form.meetupPoint && (form.meetupAt || form.meetupMap)) errors.meetupPoint = "Enter where to meet.";
  // The night-before reminder goes by this time.
  const early = form.meetupAt ? form.startsAt.getTime() - form.meetupAt.getTime() : 0;
  if (early < 0 || early > dayMs) errors.meetupAt = "Pick a time in the 24 hours before it starts.";
  if (form.leadPhone && !form.leadName) errors.leadName = "Enter the lead’s name too.";
  return errors;
}

const teamForm = z.object({
  id: optional(100),
  name: optional(60),
  summary: text(200),
  icon: optional(20).refine((icon) => !icon || teamIcons.some((each) => each.id === icon), "Pick a picture."),
  slots: amount(),
});
type Team = { row: number; id: string | null; name: string; summary: string; icon: string | null; slots: number | null };

/** The teams typed, without the rows left empty or cleared. */
function teamsOf(form: Record<string, unknown>, errors: Errors) {
  const teams: Team[] = [];
  for (let row = 0; row < maxTeams; row++) {
    const at = (part: string) => `team${row}-${part}`;
    const parsed = teamForm.safeParse(Object.fromEntries(Object.keys(teamForm.shape).map((part) => [part, form[at(part)]])));
    if (!parsed.success) {
      for (const [part, message] of Object.entries(errorsOf(parsed.error))) errors[at(part)] = message;
    } else if (parsed.data.name) {
      teams.push({ ...parsed.data, name: parsed.data.name, row });
    } else if (!parsed.data.id && (parsed.data.summary || parsed.data.slots)) {
      errors[at("name")] = "Name this team, or clear the rest.";
    }
  }
  return teams;
}

/** The picture the app has for something the fee covers (`EventIcon`). */
const coverIcon = (name: string) =>
  ([["boat", /\bboat/i], ["van", /\b(van|bus|jeep|transport)/i], ["meals", /\b(meal|food|snack)/i], ["stay", /\b(stay|billet|lodging)/i]] as const).find(
    ([, words]) => words.test(name),
  )?.[0];

const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" });

function columnsOf({ fee, covers, locationMap, meetupMap, ...form }: EventForm) {
  return {
    ...form,
    feeMinor: fee ? fee * 100 : null,
    // Postgres keeps an object's keys in this order, which `holds` compares.
    covers: covers.map((name) => {
      const icon = coverIcon(name);
      return { id: bringId(name), ...(icon && { icon }), name };
    }),
    latitude: locationMap?.latitude ?? null,
    longitude: locationMap?.longitude ?? null,
    // Trip details show this text, My Trips the time itself. A plain space: newer Node versions put a narrow one before AM.
    meetupTime: form.meetupAt && clock.format(form.meetupAt).replace(/\s/g, " "),
    meetupLatitude: meetupMap?.latitude ?? null,
    meetupLongitude: meetupMap?.longitude ?? null,
  };
}

const manilaMs = 8 * 60 * 60 * 1000;
/** A time as a `datetime-local` field shows it, in Philippine time. */
export const local = (at: Date | null) => (at ? new Date(at.getTime() + manilaMs).toISOString().slice(0, 16) : "");
export const pointText = (latitude: number | null, longitude: number | null) => (latitude === null || longitude === null ? "" : `${latitude}, ${longitude}`);

/** When a time's day began in the Philippines. */
export const midnight = (at: Date) => Math.floor((at.getTime() + manilaMs) / dayMs) * dayMs - manilaMs;

/** Whether a time is on one of the trip's days, from the day people meet. */
export function isDuringTrip(trip: Pick<EventRow, "startsAt" | "endsAt" | "meetupAt">, at: Date) {
  const first = trip.meetupAt && trip.meetupAt < trip.startsAt ? trip.meetupAt : trip.startsAt;
  return at.getTime() >= midnight(first) && at.getTime() < midnight(trip.endsAt ?? trip.startsAt) + dayMs;
}

/** A stored trip as the form shows it. */
function valuesOf(row: EventRow, teams: (typeof eventRole.$inferSelect)[]): Values {
  return {
    ...typed(row),
    startsAt: local(row.startsAt),
    endsAt: local(row.endsAt),
    fee: row.feeMinor ? String(row.feeMinor / 100) : "",
    payBy: local(row.payBy).slice(0, 10),
    capacity: String(row.capacity ?? ""),
    closed: row.closed ? "yes" : "",
    people: String(row.people ?? ""),
    locationMap: pointText(row.latitude, row.longitude),
    covers: row.covers.map((cover) => cover.name).join("\n"),
    bringList: row.bringList.join("\n"),
    meetupAt: local(row.meetupAt),
    meetupMap: pointText(row.meetupLatitude, row.meetupLongitude),
    ...Object.fromEntries(
      teams.flatMap((team, row) =>
        Object.entries({ id: team.id, name: team.name, summary: team.summary, icon: team.icon ?? "", slots: String(team.slots ?? "") }).map(([part, value]) => [`team${row}-${part}`, value]),
      ),
    ),
  };
}

/** Someone with a place sent a receipt that no admin has marked as paid. */
const receiptToCheck = and(gt(event.feeMinor, 0), holdsPlace, eq(registration.paid, false), isNotNull(registration.paymentSentAt));

const sameTime = (a: Date | null, b: Date | null) => a?.getTime() === b?.getTime();

/** `/admin/events`: trips and camps with their teams. `adminPages` puts its guard in front of every route here. */
export function eventAdminRoutes(db: Db) {
  const routes = new Hono();
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, pageHeaders);

  async function find(from: Db | Tx, id: string) {
    // The schedule and photos have their own pages, so changing them doesn't clash with details open in another tab.
    const version = sql<string>`md5((to_jsonb(${event}) - 'schedule_published' - 'schedule_updated_at' - 'photos')::text || coalesce((select string_agg(r::text, ',' order by r.id) from event_role r where r.event_id = ${id}), ''))`;
    const [found] = await from.select({ row: event, version }).from(event).where(eq(event.id, id));
    if (!found) return undefined;
    const teams = await from.select().from(eventRole).where(eq(eventRole.eventId, id)).orderBy(eventRole.position, eventRole.id);
    const [on] = await from
      .select({ people: sql<number>`count(*) filter (where ${registration.status} <> 'cancelled')::int`, ever: count() })
      .from(registration)
      .where(eq(registration.eventId, id));
    return { ...found, teams, registered: on?.people ?? 0, everRegistered: on?.ever ?? 0 };
  }

  routes.get("/", async (c) => {
    const rows = await db
      .select({ id: event.id, title: event.title, at: event.publishedAt, startsAt: event.startsAt, registered: count(registration.id), toCheck: sql<number>`count(*) filter (where ${receiptToCheck})::int` })
      .from(event)
      .leftJoin(registration, and(eq(registration.eventId, event.id), ne(registration.status, "cancelled")))
      .groupBy(event.id)
      .orderBy(desc(event.startsAt), event.id);
    return html(c, contentListPage("events", rows.map((row) => ({ ...row, note: [day.format(row.startsAt), people(row.registered), row.toCheck && `${row.toCheck} ${row.toCheck === 1 ? "receipt" : "receipts"} to check`].filter(Boolean).join(" · ") }))));
  });

  routes.get("/new", (c) => html(c, eventPage({})));

  routes.get("/:id", async (c) => {
    const found = await find(db, c.req.param("id"));
    if (!found) return html(c, missingPage(), 404);
    const { row, version, teams, registered } = found;
    const parts = await db.select({ at: scheduleItem.startsAt }).from(scheduleItem).where(eq(scheduleItem.eventId, row.id));
    const outside = parts.filter((part) => !isDuringTrip(row, part.at)).length;
    return html(c, eventPage({ id: row.id, version, at: row.publishedAt, values: valuesOf(row, teams), registered, outside, done: c.req.query("done") }));
  });

  routes.post("/:id", async (c) => {
    const form = await c.req.parseBody();
    const isNew = c.req.param("id") === "new";
    // The page picks a new trip's id, so tapping twice saves it once.
    const id = isNew ? (isId(form.newId) ? form.newId : crypto.randomUUID()) : c.req.param("id");
    const action = form.action === "publish" || form.action === "take-down" ? form.action : "save";
    const values = typed(form);
    const parsed = eventForm.safeParse(form);
    const errors = parsed.success ? clashes(parsed.data) : errorsOf(parsed.error);
    const teams = teamsOf(form, errors);

    return db.transaction(async (tx) => {
      // Registering locks the trip too, so nobody can join or pick a team between the checks and the save.
      await tx.select({ id: event.id }).from(event).where(eq(event.id, id)).for("update");
      let now = await find(tx, id);
      if (!isNew && !now) return html(c, missingPage(), 404);
      const show = (status: 400 | 409, more: { errors?: Errors; changed?: boolean; version?: string | undefined }) =>
        html(c, eventPage({ id: now?.row.id, newId: id, at: now?.row.publishedAt, registered: now?.registered ?? 0, version: values.version, values, ...more }), status);
      const done = (what: string) => c.redirect(`/admin/events/${encodeURIComponent(id)}?done=${what}`, 303);
      const askToTell = `${people(now?.registered ?? 0)}. Tick the box to say you’ll tell them.`;

      if (now && action === "take-down") {
        if (now.row.publishedAt && now.registered && form.told !== "yes") return show(400, { errors: { told: askToTell } });
        await tx.update(event).set({ publishedAt: null }).where(eq(event.id, id));
        return done("taken-down");
      }
      if (!parsed.success || Object.keys(errors).length) return show(400, { errors });

      const columns = columnsOf(parsed.data);
      const publish = action === "publish";
      const saved = () => done(publish ? "published" : "saved");
      if (!now) {
        const added = await tx
          .insert(event)
          .values({ ...columns, id, publishedAt: publish ? new Date() : null })
          .onConflictDoNothing({ target: event.id })
          .returning({ id: event.id });
        // Another tap on the same button got there first.
        if (!added.length) now = await find(tx, id);
      }
      if (now) {
        const { row } = now;
        if (now.version !== values.version) {
          const plain = (list: Omit<Team, "row" | "id">[]) => JSON.stringify(list.map(({ name, summary, icon, slots }) => [name, summary, icon, slots]));
          const isSame = holds(row, columns) && plain(now.teams) === plain(teams) && (!publish || isLive(row.publishedAt));
          return isSame ? saved() : show(409, { version: now.version, changed: true });
        }

        const moved = !sameTime(row.startsAt, columns.startsAt) || !sameTime(row.endsAt, columns.endsAt);
        // The nightly job deletes the receipts of a trip that's over, also those of people who cancelled.
        if (now.everRegistered && moved && columns.endsAt <= new Date()) errors.endsAt = "This day has passed. People registered, so pick a later one.";
        const newFee = row.feeMinor !== columns.feeMinor || !sameTime(row.payBy, columns.payBy);
        const newMeetup = row.meetupAt && (!sameTime(row.meetupAt, columns.meetupAt) || row.meetupPoint !== columns.meetupPoint);
        if (now.registered && (moved || newFee || newMeetup) && form.told !== "yes") errors.told = askToTell;

        // After Back, the page doesn't know the ids its teams were given: the name tells.
        for (const team of teams) {
          team.id = (now.teams.find((each) => each.id === team.id) ?? now.teams.find((each) => each.name === team.name && !teams.some((other) => other.id === each.id)))?.id ?? null;
        }
        const removed = now.teams.map((team) => team.id).filter((teamId) => !teams.some((team) => team.id === teamId));
        if (removed.length) {
          const inTeam = (table: typeof registration | typeof scheduleItem) =>
            tx.select({ teamId: table.roleId }).from(table).where(and(eq(table.eventId, id), inArray(table.roleId, removed)));
          const refuse = (rows: { teamId: string | null }[], message: string) => {
            for (const { teamId } of rows) {
              const at = Array.from({ length: maxTeams }, (_, each) => each).find((each) => values[`team${each}-id`] === teamId);
              errors[`team${at ?? 0}-name`] = message;
            }
          };
          refuse(await inTeam(scheduleItem), "The schedule uses this team. Change that part first.");
          refuse(await inTeam(registration), "Someone picked this team, so it can’t be removed.");
        }
        if (Object.keys(errors).length) return show(400, { errors });

        // `least` skips an empty date, so a live trip keeps the day it came out.
        await tx
          .update(event)
          .set({ ...columns, ...(publish && { publishedAt: sql`least(${event.publishedAt}, ${new Date().toISOString()}::timestamptz)` }) })
          .where(eq(event.id, id));
        if (removed.length) await tx.delete(eventRole).where(and(eq(eventRole.eventId, id), inArray(eventRole.id, removed)));
      }

      // Registering sends "anywhere" for no team in particular.
      const taken = new Set(["anywhere", ...(now?.teams.map((team) => team.id) ?? [])]);
      for (const [position, { row: _, id: known, ...team }] of teams.entries()) {
        const base = bringId(team.name) || "team";
        let fresh = base;
        for (let next = 2; taken.has(fresh); next++) fresh = `${base}-${next}`;
        if (!known) taken.add(fresh);
        await tx
          .insert(eventRole)
          .values({ eventId: id, id: known ?? fresh, ...team, position })
          .onConflictDoUpdate({ target: [eventRole.eventId, eventRole.id], set: { ...team, position } });
      }
      return saved();
    });
  });

  return routes;
}
