import { and, eq, exists, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { device, event, registration } from "../db/schema.ts";
import { published } from "../events/routes.ts";
import { manilaDay } from "../nations/job.ts";
import { linkSchemes } from "./devices.ts";
import type { Push } from "./push.ts";

const dayMs = 24 * 3_600_000;
/** 6 pm to 10 pm in Manila: after 6 the job only catches what was missed. */
const isEvening = (now: Date) => {
  const hour = (now.getUTCHours() + 8) % 24;
  return hour >= 18 && hour < 22;
};
/** People handled at the same moment. */
const batchSize = 20;

export type ReminderJobResult = "off" | "waiting" | "failed" | { sent: number; failed: number };

/**
 * The night-before reminder: "Your trip is tomorrow", to people going who left
 * it on and have a phone we can reach. Safe to run as often as you like: each
 * person is marked just before their message goes, so nobody gets it twice, and
 * unmarked if no phone could be reached, so the next run tries again.
 * `anyHour` is for running it by hand.
 */
export async function runReminderJob(db: Db, push: Push, { now = new Date(), anyHour = false } = {}): Promise<ReminderJobResult> {
  const platforms = (["ios", "android"] as const).filter((platform) => push[platform]);
  if (platforms.length === 0) return "off";
  if (!anyHour && !isEvening(now)) return "waiting";
  const tomorrow = manilaDay(new Date(now.getTime() + dayMs));
  // A trip that moves to another day reminds again.
  const due = and(
    eq(registration.status, "going"),
    eq(registration.remindNightBefore, true),
    sql`${registration.remindedFor} is distinct from ${tomorrow}`,
  );
  // The name only: a database error can carry tokens and ids.
  const log = (error: unknown) => console.error("Trip reminders failed:", error instanceof Error ? error.name : "unknown");

  const findPeople = () =>
    db
      .select({ id: registration.id, userId: registration.userId, eventId: event.id, kind: event.kind, meetupAt: event.meetupAt, startsAt: event.startsAt })
      .from(registration)
      .innerJoin(event, eq(event.id, registration.eventId))
      .where(
        and(
          due,
          published(now),
          sql`(coalesce(${event.meetupAt}, ${event.startsAt}) at time zone 'Asia/Manila')::date = ${tomorrow}`,
          exists(db.select({ one: sql`1` }).from(device).where(and(eq(device.userId, registration.userId), inArray(device.platform, platforms)))),
        ),
      );
  type Person = Awaited<ReturnType<typeof findPeople>>[number];

  async function remind(person: Person): Promise<"sent" | "failed" | "skipped"> {
    // Marked in one statement: if another run got here first, this one finds nothing.
    const marked = await db.update(registration).set({ remindedFor: tomorrow }).where(and(eq(registration.id, person.id), due)).returning({ id: registration.id });
    if (marked.length === 0) return "skipped";
    let sent = false;
    try {
      const phones = await db.select().from(device).where(and(eq(device.userId, person.userId), inArray(device.platform, platforms)));
      const outcomes = await Promise.all(
        phones.map((phone) =>
          push[phone.platform]!(
            { token: phone.token, environment: phone.environment, appId: phone.appId },
            {
              title: `Your ${person.kind} is tomorrow`,
              body: "Tap to see where and when to meet.",
              link: `${linkSchemes[phone.appId]}://trips/${encodeURIComponent(person.eventId)}`,
              collapseId: `trip-${person.id}`,
              expiresAt: person.meetupAt ?? person.startsAt,
            },
          ),
        ),
      );
      sent = outcomes.includes("sent");
      for (const [index, phone] of phones.entries()) {
        // Unless the app registered it again while we were sending.
        if (outcomes[index] === "dead") await db.delete(device).where(and(eq(device.token, phone.token), eq(device.updatedAt, phone.updatedAt)));
      }
      return sent ? "sent" : outcomes.includes("failed") ? "failed" : "skipped";
    } finally {
      if (!sent) await db.update(registration).set({ remindedFor: null }).where(eq(registration.id, person.id));
    }
  }

  try {
    const people = await findPeople();
    const totals = { sent: 0, failed: 0 };
    for (let start = 0; start < people.length; start += batchSize) {
      await Promise.all(
        people.slice(start, start + batchSize).map(async (person) => {
          // One person's trouble must not cost anyone else their reminder.
          const outcome = await remind(person).catch((error: unknown) => {
            log(error);
            return "failed" as const;
          });
          if (outcome !== "skipped") totals[outcome]++;
        }),
      );
    }
    return totals;
  } catch (error) {
    log(error);
    return "failed";
  }
}
