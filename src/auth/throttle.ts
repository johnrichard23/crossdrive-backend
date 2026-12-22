import { createHash } from "node:crypto";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { throttle } from "../db/schema.ts";

/** A counter name for one purpose and one value. The value is hashed, never stored. */
export function hashedKey(purpose: string, value: string) {
  return `${purpose}:${createHash("sha256").update(value).digest("hex")}`;
}

/** Every purpose counted per email. Deleting an account clears these; add new ones here. */
export const emailCounters = ["sign-in-failures", "sign-up-email", "confirm-email", "reset-email", "giving-check"] as const;

/** A counter name for one person and one purpose: any capitals or spaces count as the same email. */
export function emailKey(purpose: (typeof emailCounters)[number], email: string) {
  return hashedKey(purpose, email.trim().toLowerCase());
}

/**
 * Adds one to `key` and returns the new count. The count starts again at 1
 * once `windowSeconds` have passed since its first event. One statement, so
 * two requests at once can't both read the same old count.
 */
export async function countEvent(db: Db, key: string, windowSeconds: number) {
  const expired = sql`${throttle.windowStart} <= now() - ${windowSeconds} * interval '1 second'`;
  const [row] = await db
    .insert(throttle)
    .values({ key, count: 1, windowStart: sql`now()` })
    .onConflictDoUpdate({
      target: throttle.key,
      set: {
        count: sql`case when ${expired} then 1 else ${throttle.count} + 1 end`,
        windowStart: sql`case when ${expired} then now() else ${throttle.windowStart} end`,
      },
    })
    .returning({ count: throttle.count });
  // Old counters are useless; clear them out while we're here.
  await db.delete(throttle).where(lt(throttle.windowStart, sql`now() - interval '1 day'`));
  return row?.count ?? 1;
}

/** Seconds until `key` may try again: 0 while it's under `max` in the current window. */
export async function secondsToWait(db: Db, key: string, max: number, windowSeconds: number) {
  const [row] = await db
    .select({
      seconds: sql<number>`ceil(extract(epoch from ${throttle.windowStart} + ${windowSeconds} * interval '1 second' - now()))::int`,
    })
    .from(throttle)
    .where(
      and(
        eq(throttle.key, key),
        gte(throttle.count, max),
        sql`${throttle.windowStart} > now() - ${windowSeconds} * interval '1 second'`,
      ),
    );
  return row?.seconds ?? 0;
}

/** Forgets `key`'s count, as after a successful sign-in. */
export async function clearCount(db: Db, key: string) {
  await db.delete(throttle).where(eq(throttle.key, key));
}
