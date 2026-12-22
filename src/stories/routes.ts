import { and, asc, desc, eq, gt, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Db } from "../db/client.ts";
import { event, registration, story, type StoryMedia } from "../db/schema.ts";
import type { PhotoLinks } from "./photos.ts";
import { card, holdsPlace, iso, published as eventPublished, readLimit } from "../events/routes.ts";

type StoryRow = typeof story.$inferSelect;

const pageSize = 20;

export const storyPublished = (now: Date) => and(isNotNull(story.publishedAt), lte(story.publishedAt, now));

// Milliseconds, so the cursor (a JavaScript date) matches exactly even if a time was saved with microseconds.
const publishedMs = sql`date_trunc('milliseconds', ${story.publishedAt})`;

const isHttps = (url: string | undefined) => url?.startsWith("https://") === true;

/** Only media the family agreed to show, at an https link; the rest never leaves the server. */
const shown = (media: StoryMedia[], links: PhotoLinks) =>
  media
    .map((item) => {
      if (!item.url?.startsWith("photo:")) return item;
      const id = item.url.slice("photo:".length);
      return { ...item, url: links.to(id, "large"), thumbnailUrl: links.to(id, "small"), isOurs: true };
    })
    .filter((item) => item.hasConsent === true && (isHttps(item.url) || "isOurs" in item))
    // Ours first, so the cover an admin picks comes before any old web links.
    .sort((a, b) => Number("isOurs" in b) - Number("isOurs" in a))
    .map((item) => ({ ...item, thumbnailUrl: isHttps(item.thumbnailUrl) || "isOurs" in item ? item.thumbnailUrl : undefined }));

/** The soonest published event of each kind that hasn't started, as the app's event card. */
async function nextTrips(db: Db, kinds: string[], now: Date, links: PhotoLinks) {
  const eventKinds = kinds.filter((kind): kind is "trip" | "camp" => kind === "trip" || kind === "camp");
  const found = new Map<string, ReturnType<typeof card>>();
  for (const kind of new Set(eventKinds)) {
    const [next] = await db
      .select()
      .from(event)
      .where(and(eq(event.kind, kind), eventPublished(now), gt(event.startsAt, now)))
      .orderBy(asc(event.startsAt), asc(event.id))
      .limit(1);
    if (!next) continue;
    const [counted] = await db
      .select({ taken: sql<number>`count(*)::int` })
      .from(registration)
      .where(and(eq(registration.eventId, next.id), holdsPlace));
    found.set(kind, card(next, counted?.taken ?? 0, now, links));
  }
  return found;
}

/** The app's `StoryDTO`. */
function storyBody(row: StoryRow, next: Map<string, ReturnType<typeof card>>, links: PhotoLinks) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    byline: row.byline ?? undefined,
    publishedAt: iso(row.publishedAt!),
    paragraphs: row.paragraphs.filter((paragraph) => paragraph.trim() !== ""),
    quote: row.quote ?? undefined,
    quoteCaption: row.quoteCaption ?? undefined,
    filmCredit: row.filmCredit ?? undefined,
    media: shown(row.media, links).map((item) => ({
      id: item.id,
      kind: item.kind,
      url: item.url,
      thumbnailURL: item.thumbnailUrl,
      caption: item.caption,
      hasConsent: true,
    })),
    nextTrip: next.get(row.kind),
  };
}

/** The app's `HomeStoryDTO`: a card with a consented photo (or a film's picture) and the film link. */
export function storyCard(row: StoryRow, links: PhotoLinks) {
  const media = shown(row.media, links);
  const photo = media.find((item) => item.kind === "photo");
  const film = media.find((item) => item.kind === "video");
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    quote: row.quote ?? undefined,
    madeBy: row.filmCredit ?? undefined,
    imageURL: photo?.url ?? film?.thumbnailUrl,
    filmURL: film?.url,
    // Everything on the card has consent; the app hides a card without it.
    hasConsent: true,
  };
}

/** The newest published stories, for Home. */
export function latestStories(db: Db, now: Date, count: number) {
  return db.select().from(story).where(storyPublished(now)).orderBy(desc(publishedMs), desc(story.id)).limit(count);
}

/** The newest published story about each of these events, for My Trips' "Read the story". */
export async function storiesAbout(db: Db, eventIds: string[], now: Date) {
  if (!eventIds.length) return new Map<string, string>();
  const rows = await db
    .select({ id: story.id, eventId: story.eventId })
    .from(story)
    .where(and(inArray(story.eventId, eventIds), storyPublished(now)))
    .orderBy(asc(publishedMs), asc(story.id));
  // Later rows win, so each event keeps its newest story.
  return new Map(rows.map((row) => [row.eventId!, row.id]));
}

/** An opaque cursor: where the last page ended (time and id). */
const encodeCursor = (row: StoryRow) => Buffer.from(`${row.publishedAt!.toISOString()}|${row.id}`).toString("base64url");

function decodeCursor(cursor: string) {
  const bad = new HTTPException(400, { message: "Check the details and try again." });
  if (cursor.length > 300) throw bad;
  const text = Buffer.from(cursor, "base64url").toString();
  const split = text.indexOf("|");
  const at = new Date(text.slice(0, split));
  const id = text.slice(split + 1);
  if (split < 0 || Number.isNaN(at.getTime()) || id.length < 1 || id.length > 100) throw bad;
  return { at, id };
}

/** `GET stories?cursor=` and `GET stories/{id}`: public. */
export function storyRoutes(db: Db, links: PhotoLinks) {
  const routes = new Hono();
  routes.use(readLimit(db));

  routes.get("/", async (c) => {
    const now = new Date();
    const cursor = c.req.query("cursor");
    const after = cursor ? decodeCursor(cursor) : undefined;
    const rows = await db
      .select()
      .from(story)
      .where(
        and(
          storyPublished(now),
          after ? or(sql`${publishedMs} < ${after.at.toISOString()}::timestamptz`, and(sql`${publishedMs} = ${after.at.toISOString()}::timestamptz`, sql`${story.id} < ${after.id}`)) : undefined,
        ),
      )
      .orderBy(desc(publishedMs), desc(story.id))
      .limit(pageSize + 1);
    const page = rows.slice(0, pageSize);
    const next = await nextTrips(db, page.map((row) => row.kind), now, links);
    return c.json({
      items: page.map((row) => storyBody(row, next, links)),
      nextCursor: rows.length > pageSize ? encodeCursor(page.at(-1)!) : undefined,
    });
  });

  routes.get("/:id", async (c) => {
    const now = new Date();
    const id = c.req.param("id");
    const [row] = id.length > 100 ? [] : await db.select().from(story).where(and(eq(story.id, id), storyPublished(now)));
    if (!row) throw new HTTPException(404, { message: "We couldn't find that story." });
    return c.json(storyBody(row, await nextTrips(db, [row.kind], now, links), links));
  });

  return routes;
}
