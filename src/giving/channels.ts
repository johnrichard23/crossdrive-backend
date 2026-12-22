import { and, eq, gte } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { givingChannel } from "../db/schema.ts";

const ninetyDays = 90 * 24 * 60 * 60 * 1000;

/** When a check runs out and the app stops showing the channel. */
export const checkEnds = (checkedAt: Date) => new Date(checkedAt.getTime() + ninetyDays);

/**
 * The GCash number and bank account people may be shown: verified by an admin
 * in the last 90 days (app security §3.2). Pending, hidden or stale ones are left out.
 */
export async function shownChannels(db: Db, now: Date) {
  const rows = await db
    .select()
    .from(givingChannel)
    .where(and(eq(givingChannel.status, "verified"), gte(givingChannel.lastCheckedAt, new Date(now.getTime() - ninetyDays))));
  return { gcash: rows.find((row) => row.kind === "gcash"), bank: rows.find((row) => row.kind === "bank") };
}
