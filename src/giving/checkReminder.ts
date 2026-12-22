import { day } from "../admin/contentPages.ts";
import { channelNames, ending } from "../admin/givingPages.ts";
import { clearCount, countEvent, emailKey } from "../auth/throttle.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import type { SendEmail } from "../email.ts";
import { checkEnds, shownChannels } from "./channels.ts";

const weekMs = 7 * 24 * 3_600_000;
/** Under a day, so the hourly run at the same time tomorrow sends again. */
const oncePerSeconds = 23 * 3600;

/**
 * Emails every admin, once a day, in the last week before the GCash number's or
 * bank account's check runs out and the app stops showing it. Stops once it's
 * checked or hidden. Safe to run as often as you like; it never throws.
 */
export async function remindToCheckGiving(
  db: Db,
  { adminEmails, appOrigin, sendEmail, now = new Date() }: Pick<Config, "adminEmails" | "appOrigin"> & { sendEmail: SendEmail; now?: Date },
) {
  // The name only: an error's message can hold an email address.
  const log = (error: unknown) => console.error("Giving check reminder failed:", error instanceof Error ? error.name : "unknown");
  // From 8 am to midnight in Manila.
  if ((now.getUTCHours() + 8) % 24 < 8) return;
  try {
    const { gcash, bank } = await shownChannels(db, now);
    const lines = [gcash, bank].flatMap((row) => {
      const ends = row?.lastCheckedAt && checkEnds(row.lastCheckedAt);
      return ends && ends.getTime() - now.getTime() <= weekMs ? [`${channelNames[row.kind]} ${ending(row)}: check it by ${day.format(ends)}.`] : [];
    });
    if (lines.length === 0) return;
    const text = `The app stops showing a giving account 90 days after its last check, so people can't give to it.\n\n${lines.join("\n")}\n\nSign in, open it, and type its number again to check it:\n${appOrigin}/admin/giving\n\nYou'll get this once a day until someone checks it or the time runs out.`;
    for (const to of adminEmails) {
      const key = emailKey("giving-check", to);
      try {
        if ((await countEvent(db, key, oncePerSeconds)) > 1) continue;
        await sendEmail({ to, subject: "Check the giving account soon", text });
      } catch (error) {
        log(error);
        // Forgotten, so the next run tries this person again.
        await clearCount(db, key);
      }
    }
  } catch (error) {
    log(error);
  }
}
