import { and, count, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Auth } from "../auth/auth.ts";
import { optionalUser, signedInUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import { nationOfDay, nationPrayed, prayerItem, prayerPrayed, registration } from "../db/schema.ts";
import { iso, readLimit } from "../events/routes.ts";
import { manilaDay } from "../nations/job.ts";

/** The app shows at most this many requests; it has no paging for them. */
const listSize = 50;

/** Today's date in Manila, as Postgres works it out. */
const manilaDaySql = (now: Date) => sql`(${now.toISOString()}::timestamptz at time zone 'Asia/Manila')::date`;

/** Posted, and either for everyone or for a trip this person is going on (not only registered, which anyone can do). */
function shownTo(userId: string | undefined, now: Date) {
  const team = userId
    ? inArray(
        prayerItem.eventId,
        sql`(select ${registration.eventId} from ${registration} where ${registration.userId} = ${userId} and ${registration.status} = 'going')`,
      )
    : undefined;
  return and(lte(prayerItem.postedAt, now), team ? or(isNull(prayerItem.eventId), team) : isNull(prayerItem.eventId));
}

/** The app's `NationDTO`. */
function nationBody(row: typeof nationOfDay.$inferSelect, prayedCount: number) {
  return {
    id: row.id,
    name: row.name,
    country: row.country,
    population: row.population,
    percentEvangelical: row.percentEvangelical,
    photoURL: row.photoUrl ?? undefined,
    photoLicensed: row.photoUrl !== null,
    photoCredit: row.photoCredit ?? undefined,
    readMoreURL: row.readMoreUrl ?? undefined,
    prayedCount,
    summary: row.summary ?? undefined,
    religion: row.religion ?? undefined,
    language: row.language ?? undefined,
    bibleStatus: row.bibleStatus ?? undefined,
    prayerPoints: row.prayerPoints.length > 0 ? row.prayerPoints : undefined,
  };
}

/** `GET prayer` (public, more when signed in) and `POST prayers/{id}/prayed` (signed in). */
export function prayerRoutes(auth: Auth, db: Db) {
  const feed = new Hono();
  feed.use(readLimit(db));

  feed.get("/", async (c) => {
    const user = await optionalUser(auth, c);
    const now = new Date();
    const today = manilaDaySql(now);
    const shown = shownTo(user?.id, now);
    const columns = {
      id: prayerItem.id,
      body: prayerItem.body,
      tag: prayerItem.tag,
      postedAt: prayerItem.postedAt,
      // Numbers only: who prayed never leaves the server.
      prayedCount: sql<number>`(select count(*)::int from ${prayerPrayed} where ${prayerPrayed.prayerId} = ${prayerItem.id})`,
    };
    const [todays] = await db
      .select(columns)
      .from(prayerItem)
      .where(and(shown, eq(prayerItem.todayOn, today)));
    const requests = await db
      .select(columns)
      .from(prayerItem)
      .where(and(shown, todays ? ne(prayerItem.id, todays.id) : undefined))
      .orderBy(desc(prayerItem.postedAt), desc(prayerItem.id))
      .limit(listSize);
    const [nation] = await db
      .select({
        row: nationOfDay,
        // Numbers only: who prayed never leaves the server.
        prayedCount: sql<number>`(select count(*)::int from ${nationPrayed} where ${nationPrayed.nationId} = ${nationOfDay.id})`,
      })
      .from(nationOfDay)
      .where(eq(nationOfDay.day, today));
    const prayedItems = user
      ? await db
          .select({ id: prayerPrayed.prayerId })
          .from(prayerPrayed)
          .where(and(eq(prayerPrayed.userId, user.id), eq(prayerPrayed.day, today)))
          .orderBy(prayerPrayed.prayerId)
      : undefined;
    const prayedNation =
      user && nation
        ? await db.select({ id: nationPrayed.nationId }).from(nationPrayed).where(and(eq(nationPrayed.userId, user.id), eq(nationPrayed.nationId, nation.row.id)))
        : [];
    const prayedToday = prayedItems && [...prayedItems, ...prayedNation].map((row) => row.id);

    const item = (row: typeof requests[number]) => ({
      id: row.id,
      body: row.body,
      tag: row.tag ?? undefined,
      prayedCount: row.prayedCount,
      postedAt: iso(row.postedAt!),
    });
    return c.json({
      today: todays ? item(todays) : undefined,
      requests: requests.map(item),
      nation: nation ? nationBody(nation.row, nation.prayedCount) : undefined,
      prayedToday,
    });
  });

  const prayers = new Hono();
  prayers.post("/:id/prayed", async (c) => {
    const user = await signedInUser(auth, c);
    const now = new Date();
    const id = c.req.param("id");
    // The people group of the day can be prayed for on its own day only.
    const [nation] = id.length > 100 ? [] : await db.select({ id: nationOfDay.id }).from(nationOfDay).where(and(eq(nationOfDay.id, id), eq(nationOfDay.day, manilaDay(now))));
    if (nation) {
      await db.insert(nationPrayed).values({ nationId: nation.id, userId: user.id }).onConflictDoNothing();
      return c.json({});
    }
    // Someone else's team item answers the same as a missing one.
    const [row] =
      id.length > 100 ? [] : await db.select({ found: count() }).from(prayerItem).where(and(eq(prayerItem.id, id), shownTo(user.id, now))).having(sql`count(*) > 0`);
    if (!row) throw new HTTPException(404, { message: "We couldn't find that prayer." });

    // Once a Manila day each: a second tap that day hits the primary key and changes nothing.
    await db.insert(prayerPrayed).values({ prayerId: id, userId: user.id, day: manilaDaySql(now) }).onConflictDoNothing();
    return c.json({});
  });

  return { feed, prayers };
}
