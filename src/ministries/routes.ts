import { and, asc, count, desc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Auth } from "../auth/auth.ts";
import { signedInUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import { ministry, ministryPrayed, ministryPrayer, ministryUpdate } from "../db/schema.ts";
import { iso, readLimit } from "../events/routes.ts";

type MinistryRow = typeof ministry.$inferSelect;

const published = (now: Date) => and(isNotNull(ministry.publishedAt), lte(ministry.publishedAt, now));

/** The app's `MinistryDTO`. Photos without recorded consent are never sent. */
function card(row: MinistryRow) {
  const money = (amountMinor: number) => ({ amountMinor, currency: row.currency });
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    schedule: row.schedule ?? undefined,
    place: row.place ?? undefined,
    summary: row.summary,
    imageURL: row.imageUrl && row.imageHasConsent ? row.imageUrl : undefined,
    photos: row.photos.filter((photo) => photo.hasConsent).map((photo) => photo.url),
    partner: row.partner ?? undefined,
    fund: row.fund
      ? {
          kidsPaid: row.fund.kidsPaid,
          kidsGoal: row.fund.kidsGoal,
          raised: money(row.fund.raisedMinor),
          goal: money(row.fund.goalMinor),
          costs: row.fund.costs.map((cost) => ({ title: cost.title, amount: money(cost.amountMinor) })),
        }
      : undefined,
  };
}

/** `GET ministries`, `GET ministries/{id}` and "I prayed" on a ministry's prayer point. */
export function ministryRoutes(auth: Auth, db: Db) {
  const routes = new Hono();
  routes.use(readLimit(db));

  async function publishedMinistry(id: string, now: Date) {
    if (id.length > 100) return undefined;
    const [row] = await db.select().from(ministry).where(and(eq(ministry.id, id), published(now)));
    return row;
  }

  routes.get("/", async (c) => {
    // shortcut: no paging, capped at 100; CrossDrive runs a handful of ministries.
    const rows = await db
      .select()
      .from(ministry)
      .where(published(new Date()))
      .orderBy(asc(ministry.position), asc(ministry.id))
      .limit(100);
    return c.json(rows.map(card));
  });

  routes.get("/:id", async (c) => {
    const row = await publishedMinistry(c.req.param("id"), new Date());
    if (!row) throw new HTTPException(404, { message: "We couldn't find that ministry." });

    const updates = await db
      .select()
      .from(ministryUpdate)
      .where(eq(ministryUpdate.ministryId, row.id))
      .orderBy(desc(ministryUpdate.postedAt), asc(ministryUpdate.id))
      .limit(20);
    const [prayer] = await db
      .select({ id: ministryPrayer.id, body: ministryPrayer.body, prayedCount: count(ministryPrayed.day) })
      .from(ministryPrayer)
      .leftJoin(
        ministryPrayed,
        and(eq(ministryPrayed.ministryId, ministryPrayer.ministryId), eq(ministryPrayed.prayerId, ministryPrayer.id)),
      )
      .where(eq(ministryPrayer.ministryId, row.id))
      .groupBy(ministryPrayer.ministryId, ministryPrayer.id)
      .orderBy(desc(ministryPrayer.postedAt), asc(ministryPrayer.id))
      .limit(1);
    const money = (amountMinor: number) => ({ amountMinor, currency: row.currency });

    return c.json({
      ministry: card(row),
      photos: row.photos.filter((photo) => photo.hasConsent).map((photo) => ({ url: photo.url, caption: photo.caption ?? "" })),
      updates: updates.map((update) => ({
        id: update.id,
        text: update.text,
        postedAt: iso(update.postedAt),
        imageURL: update.imageUrl && update.imageHasConsent ? update.imageUrl : undefined,
      })),
      prayer,
      need: row.need ? { title: row.need.title, raised: money(row.need.raisedMinor), goal: money(row.need.goalMinor) } : undefined,
    });
  });

  routes.post("/:id/prayers/:prayerId/prayed", async (c) => {
    const user = await signedInUser(auth, c);
    const now = new Date();
    const notFound = new HTTPException(404, { message: "We couldn't find that prayer point." });
    const row = await publishedMinistry(c.req.param("id"), now);
    const prayerId = c.req.param("prayerId");
    if (!row || prayerId.length > 100) throw notFound;
    const [prayer] = await db
      .select({ id: ministryPrayer.id })
      .from(ministryPrayer)
      .where(and(eq(ministryPrayer.ministryId, row.id), eq(ministryPrayer.id, prayerId)));
    if (!prayer) throw notFound;

    // Once a Manila day each: a second tap that day hits the primary key and changes nothing.
    await db
      .insert(ministryPrayed)
      .values({ ministryId: row.id, prayerId, userId: user.id, day: sql`(${now.toISOString()}::timestamptz at time zone 'Asia/Manila')::date` })
      .onConflictDoNothing();
    return c.json({});
  });

  return routes;
}
