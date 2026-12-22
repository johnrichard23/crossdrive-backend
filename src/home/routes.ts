import { and, asc, eq, gt, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Auth } from "../auth/auth.ts";
import { optionalUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import { event, registration } from "../db/schema.ts";
import { card, holdsPlace, meBlock, meetupBlock, published, readLimit, visible } from "../events/routes.ts";
import type { PhotoLinks } from "../stories/photos.ts";
import { latestStories, storyCard } from "../stories/routes.ts";

const liveFirst = sql`case ${registration.status} when 'cancelled' then 2 when 'waitlisted' then 1 else 0 end`;

/** `GET home`: the app's `HomeDTO`: the next event and the newest stories. */
export function homeRoutes(auth: Auth, db: Db, links: PhotoLinks) {
  const routes = new Hono();
  routes.use(readLimit(db));

  routes.get("/", async (c) => {
    // It can carry the caller's own registration.
    c.header("Cache-Control", "no-store");
    const now = new Date();
    const user = await optionalUser(auth, c);

    // Your event that isn't over, a live one first (going or pending, then the waiting list, then
    // cancelled), soonest within each; else the soonest event that hasn't started.
    const [mine] = user
      ? await db
          .select({ event, registration })
          .from(registration)
          .innerJoin(event, eq(event.id, registration.eventId))
          .where(and(eq(registration.userId, user.id), visible(now)))
          .orderBy(asc(liveFirst), asc(event.startsAt), asc(event.id))
          .limit(1)
      : [];
    const [next] = mine
      ? [mine.event]
      : await db.select().from(event).where(and(published(now), gt(event.startsAt, now))).orderBy(asc(event.startsAt), asc(event.id)).limit(1);
    const [counted] = next
      ? await db
          .select({ taken: sql<number>`count(*)::int` })
          .from(registration)
          .where(and(eq(registration.eventId, next.id), holdsPlace))
      : [];
    // The app shows the newest story big and up to 3 more.
    const [latest, ...earlier] = await latestStories(db, now, 4);

    return c.json({
      nextTrip: next
        ? {
            event: card(next, counted?.taken ?? 0, now, links),
            fromPlace: next.meetupTown ?? undefined,
            me: meBlock(mine?.registration),
            meetup: meetupBlock(next, mine?.registration),
          }
        : undefined,
      latestStory: latest ? storyCard(latest, links) : undefined,
      earlierStories: earlier.length ? earlier.map((row) => storyCard(row, links)) : undefined,
    });
  });

  return routes;
}
