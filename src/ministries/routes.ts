import { and, asc, count, desc, eq, isNotNull, lte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import { signedInUser, tooManyTries } from "../auth/routes.ts";
import { countEvent, hashedKey, secondsToWait } from "../auth/throttle.ts";
import { ministry, ministryPrayed, ministryPrayer, ministryUpdate, pledge } from "../db/schema.ts";
import { iso, readLimit } from "../events/routes.ts";
import { shownChannels } from "../giving/channels.ts";
import type { PhotoLinks } from "../stories/photos.ts";

const pledgesPer10Minutes = 10;

/** What the app's giving sheet sends: whole pesos from ₱300, up to ₱1,000,000 so a typo can't make a huge pledge. */
const pledgeBody = z.object({
  frequency: z.enum(["once", "monthly", "yearly"]),
  amountMinor: z.number().int(),
  currency: z.literal("PHP"),
});

type MinistryRow = typeof ministry.$inferSelect;

export const published = (now: Date) => and(isNotNull(ministry.publishedAt), lte(ministry.publishedAt, now));

/** The app's `MinistryDTO`. Photos without recorded consent are never sent. */
function card(row: MinistryRow, links: PhotoLinks) {
  const money = (amountMinor: number) => ({ amountMinor, currency: row.currency });
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    schedule: row.schedule ?? undefined,
    place: row.place ?? undefined,
    summary: row.summary,
    imageURL: links.cover(row.photos) ?? (row.imageUrl && row.imageHasConsent ? row.imageUrl : undefined),
    // The list draws the first one big and two small.
    photos: links.shown(row.photos).map((photo, at) => (at ? photo.smallUrl : photo.url)),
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
export function ministryRoutes(auth: Auth, db: Db, links: PhotoLinks) {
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
    return c.json(rows.map((row) => card(row, links)));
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
      ministry: card(row, links),
      photos: links.shown(row.photos).map((photo) => ({ url: photo.url, caption: photo.caption ?? "" })),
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

  routes.post("/:id/pledges", async (c) => {
    const user = await signedInUser(auth, c);
    const tries = hashedKey("pledge", user.id);
    if ((await countEvent(db, tries, 10 * 60)) > pledgesPer10Minutes) {
      throw tooManyTries(await secondsToWait(db, tries, pledgesPer10Minutes, 10 * 60));
    }
    const key = c.req.header("Idempotency-Key")?.trim();
    const parsed = pledgeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!key || key.length > 200 || !parsed.success) throw new HTTPException(400, { message: "Check the details and try again." });
    const gift = parsed.data;
    if (gift.amountMinor < 30000 || gift.amountMinor % 100 !== 0) {
      throw new HTTPException(400, { message: "Give ₱300 or more, in whole pesos." });
    }
    if (gift.amountMinor > 100000000) throw new HTTPException(400, { message: "Give ₱1,000,000 or less." });

    const now = new Date();
    const row = await publishedMinistry(c.req.param("id"), now);
    if (!row) throw new HTTPException(404, { message: "We couldn't find that ministry." });
    // Never save a pledge we can't tell the person where to send.
    const { gcash, bank } = await shownChannels(db, now);
    if (!gcash) throw new HTTPException(503, { message: "Giving details are being checked by the team. Try again later." });

    // A retry with the same key (even two at once) gets the first pledge back: the unique key decides.
    await db
      .insert(pledge)
      .values({ userId: user.id, ministryId: row.id, ...gift, idempotencyKey: key, createdAt: now })
      .onConflictDoNothing({ target: [pledge.userId, pledge.idempotencyKey] });
    const [saved] = await db.select().from(pledge).where(and(eq(pledge.userId, user.id), eq(pledge.idempotencyKey, key)));
    if (!saved || saved.ministryId !== row.id) throw new HTTPException(400, { message: "Check the details and try again." });

    return c.json(
      {
        reference: saved.reference,
        frequency: saved.frequency,
        amountMinor: saved.amountMinor,
        gcashNumber: gcash.number,
        accountName: gcash.accountName,
        bankName: bank?.bankName ?? undefined,
        bankAccount: bank?.number,
      },
      201,
    );
  });

  return routes;
}
