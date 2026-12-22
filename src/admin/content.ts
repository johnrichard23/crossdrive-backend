import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { event, prayerItem, story } from "../db/schema.ts";
import { contentListPage, day, type Errors, missingPage, prayerPage, storyPage, type Values } from "./contentPages.ts";

/** Text from a form: one kind of line break, trimmed, and none of the zero characters Postgres refuses. */
export const text = (max: number) =>
  z
    .string()
    .default("")
    .transform((value) => value.replace(/\r\n?/g, "\n").replaceAll("\0", "").trim())
    .pipe(z.string().max(max, `Use ${max.toLocaleString("en")} characters or fewer.`));
export const optional = (max: number) => text(max).transform((value) => value || null);

const storyForm = z.object({
  kind: z.enum(["trip", "camp", "conference"], "Pick a kind."),
  title: text(100).pipe(z.string().min(1, "Enter a title.")),
  summary: text(200),
  byline: optional(100),
  body: text(20_000),
  quote: optional(300),
  quoteCaption: optional(100),
  filmCredit: optional(100),
  eventId: optional(100),
});

const prayerForm = z.object({
  body: text(1000).pipe(z.string().min(1, "Write the prayer.")),
  tag: optional(40),
  eventId: optional(100),
  todayOn: optional(20).pipe(z.iso.date("Pick a day.").nullable()),
});

/** The first problem with each field. */
export const errorsOf = (error: z.ZodError): Errors =>
  Object.fromEntries(error.issues.toReversed().map((issue) => [String(issue.path[0]), issue.message]));

/** What was typed, to show again. */
export const typed = (form: Record<string, unknown>): Values =>
  Object.fromEntries(Object.entries(form).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

/** Changes whenever anything in the row does, so a save can tell that someone else got there first. */
// Photos have their own page, so adding one doesn't clash with text open in another tab.
const storyVersion = sql<string>`md5((to_jsonb(${story}) - 'media')::text)`;
const prayerVersion = sql<string>`md5(${prayerItem}::text)`;

/** Whether the row already holds these values: a second tap on the same button, not someone else's change. */
export const holds = (row: Record<string, unknown>, values: Record<string, unknown>) =>
  Object.entries(values).every(([name, value]) => JSON.stringify(row[name]) === JSON.stringify(value));

export const isLive = (at: Date | null | undefined) => !!at && at <= new Date();
export const isId = (value: unknown): value is string => z.uuid().safeParse(value).success;

/** Trips to one place repeat, so the name alone isn't enough. */
const dated = (title: string, startsAt: Date) => `${title} (${day.format(startsAt)})`;

/** Another prayer has the day already (`prayer_item_today_idx`). */
const isTaken = (error: unknown) => ((error as { cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code) === "23505";

/**
 * `/admin/stories` and `/admin/prayers`: write, edit, publish and take down.
 * `adminPages` puts its guard in front of every route here. One form saves and
 * publishes, so nothing typed is lost by pressing the other button.
 */
export function contentRoutes(db: Db) {
  const routes = new Hono();
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, pageHeaders);
  const events = async () =>
    (await db.select({ id: event.id, title: event.title, startsAt: event.startsAt }).from(event).orderBy(desc(event.startsAt), event.id)).map(
      ({ id, title, startsAt }) => ({ id, title: dated(title, startsAt) }),
    );
  const findStory = async (id: string) =>
    (await db.select({ ...getTableColumns(story), version: storyVersion }).from(story).where(eq(story.id, id)))[0];
  const findPrayer = async (id: string) =>
    (await db.select({ ...getTableColumns(prayerItem), version: prayerVersion }).from(prayerItem).where(eq(prayerItem.id, id)))[0];

  routes.get("/stories", async (c) => {
    const rows = await db
      .select({ id: story.id, title: story.title, at: story.publishedAt })
      .from(story)
      .orderBy(sql`${story.publishedAt} desc nulls first`, story.title);
    return html(c, contentListPage("stories", rows));
  });

  routes.get("/stories/new", async (c) => html(c, storyPage({ events: await events() })));

  routes.get("/stories/:id", async (c) => {
    const row = await findStory(c.req.param("id"));
    if (!row) return html(c, missingPage(), 404);
    const values = { ...typed(row), body: row.paragraphs.join("\n\n") };
    return html(c, storyPage({ id: row.id, version: row.version, at: row.publishedAt, values, events: await events(), done: c.req.query("done") }));
  });

  routes.post("/stories/:id", async (c) => {
    const form = await c.req.parseBody();
    const isNew = c.req.param("id") === "new";
    // The page picks a new item's id, so tapping twice saves it once.
    const id = isNew ? (isId(form.newId) ? form.newId : crypto.randomUUID()) : c.req.param("id");
    const row = await findStory(id);
    if (!isNew && !row) return html(c, missingPage(), 404);
    // Before any check: taking something down must always work.
    if (row && form.action === "take-down") {
      await db.update(story).set({ publishedAt: null }).where(eq(story.id, id));
      return c.redirect(`/admin/stories/${encodeURIComponent(id)}?done=taken-down`, 303);
    }

    const choices = await events();
    const parsed = storyForm.safeParse(form);
    const errors = parsed.success ? {} : errorsOf(parsed.error);
    const paragraphs = (parsed.data?.body ?? "").split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
    const publish = form.action === "publish";
    if (form.eventId && !choices.some((choice) => choice.id === form.eventId)) errors.eventId = "Pick a trip from the list.";
    if (parsed.success && !paragraphs.length && !row?.media.length && (publish || isLive(row?.publishedAt))) {
      errors.body = "Write the story before you publish it.";
    }
    if (!parsed.success || Object.keys(errors).length) {
      return html(c, storyPage({ id: row?.id, version: typed(form).version, newId: id, at: row?.publishedAt, values: typed(form), errors, events: choices }), 400);
    }

    const { body: _, ...columns } = parsed.data;
    const values = { ...columns, paragraphs };
    const saved = row
      ? await db
          .update(story)
          // `least` skips an empty date, so a live story keeps the day it came out.
          .set({ ...values, ...(publish && { publishedAt: sql`least(${story.publishedAt}, ${new Date().toISOString()}::timestamptz)` }) })
          .where(and(eq(story.id, id), eq(storyVersion, typed(form).version ?? "")))
          .returning({ id: story.id })
      : await db
          .insert(story)
          .values({ ...values, id, publishedAt: publish ? new Date() : null })
          .onConflictDoNothing({ target: story.id })
          .returning({ id: story.id });
    if (!saved.length) {
      const now = await findStory(id);
      if (!now) return html(c, missingPage(), 404);
      if (!holds(now, values) || (publish && !isLive(now.publishedAt))) {
        return html(c, storyPage({ id, version: now.version, at: now.publishedAt, values: typed(form), events: choices, changed: true }), 409);
      }
    }
    return c.redirect(`/admin/stories/${encodeURIComponent(id)}?done=${publish ? "published" : "saved"}`, 303);
  });

  routes.get("/prayers", async (c) => {
    const rows = await db
      .select({ id: prayerItem.id, title: prayerItem.body, at: prayerItem.postedAt, team: event.title, startsAt: event.startsAt, todayOn: prayerItem.todayOn })
      .from(prayerItem)
      .leftJoin(event, eq(event.id, prayerItem.eventId))
      .orderBy(sql`${prayerItem.postedAt} desc nulls first`, prayerItem.body);
    return html(c, contentListPage("prayers", rows.map((row) => ({ ...row, team: row.team && row.startsAt && dated(row.team, row.startsAt) }))));
  });

  routes.get("/prayers/new", async (c) => html(c, prayerPage({ events: await events() })));

  routes.get("/prayers/:id", async (c) => {
    const row = await findPrayer(c.req.param("id"));
    if (!row) return html(c, missingPage(), 404);
    return html(c, prayerPage({ id: row.id, version: row.version, at: row.postedAt, values: typed(row), events: await events(), done: c.req.query("done") }));
  });

  routes.post("/prayers/:id", async (c) => {
    const form = await c.req.parseBody();
    const isNew = c.req.param("id") === "new";
    const id = isNew ? (isId(form.newId) ? form.newId : crypto.randomUUID()) : c.req.param("id");
    const row = await findPrayer(id);
    if (!isNew && !row) return html(c, missingPage(), 404);
    if (row && form.action === "take-down") {
      await db.update(prayerItem).set({ postedAt: null }).where(eq(prayerItem.id, id));
      return c.redirect(`/admin/prayers/${encodeURIComponent(id)}?done=taken-down`, 303);
    }

    // A posted item keeps its audience, so one wrong tap can't show a team's prayer to everyone.
    // Its page has no audience field: a form without one must never mean "everyone".
    if (row && (isLive(row.postedAt) || form.eventId === undefined)) form.eventId = row.eventId ?? "";
    const choices = await events();
    const parsed = prayerForm.safeParse(form);
    const errors = parsed.success ? {} : errorsOf(parsed.error);
    const publish = form.action === "publish";
    const again = () => html(c, prayerPage({ id: row?.id, version: typed(form).version, newId: id, at: row?.postedAt, values: typed(form), errors, events: choices }), 400);
    if (form.eventId && !choices.some((choice) => choice.id === form.eventId)) errors.eventId = "Pick a trip from the list.";
    if (parsed.data?.eventId && parsed.data.todayOn) errors.todayOn = "The prayer for a day is for everyone. Clear the day, or pick Everyone.";
    if (!parsed.success || Object.keys(errors).length) return again();

    try {
      const saved = row
        ? await db
            .update(prayerItem)
            .set({ ...parsed.data, ...(publish && { postedAt: sql`least(${prayerItem.postedAt}, ${new Date().toISOString()}::timestamptz)` }) })
            .where(and(eq(prayerItem.id, id), eq(prayerVersion, typed(form).version ?? "")))
            .returning({ id: prayerItem.id })
        : await db
            .insert(prayerItem)
            .values({ ...parsed.data, id, postedAt: publish ? new Date() : null })
            .onConflictDoNothing({ target: prayerItem.id })
            .returning({ id: prayerItem.id });
      if (!saved.length) {
        const now = await findPrayer(id);
        if (!now) return html(c, missingPage(), 404);
        if (!holds(now, parsed.data) || (publish && !isLive(now.postedAt))) {
          return html(c, prayerPage({ id, version: now.version, at: now.postedAt, values: typed(form), events: choices, changed: true }), 409);
        }
      }
    } catch (error) {
      if (!isTaken(error)) throw error;
      errors.todayOn = "Another prayer already has this day. Pick a different one.";
      return again();
    }
    return c.redirect(`/admin/prayers/${encodeURIComponent(id)}?done=${publish ? "published" : "saved"}`, 303);
  });

  return routes;
}
