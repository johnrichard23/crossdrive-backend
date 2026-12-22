import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { nationOfDay } from "../db/schema.ts";

/** What `fetch` gives us, so a test can stand in for Joshua Project. */
export type Fetcher = (url: string, init: { signal: AbortSignal; redirect: "error" }) => Promise<Response>;

const api = "https://api.joshuaproject.net/v1";
/** Joshua Project's code for the Philippines (FIPS 10-4). */
const philippines = "RP";
/** Never wait longer than this for Joshua Project. */
const timeoutMs = 15_000;

const bibleStatus: Record<number, string> = {
  1: "Translation needed",
  2: "Translation started",
  3: "Portions",
  4: "New Testament",
  5: "Complete Bible",
};

/** Plain text from one of their fields: tags and entities out, spaces tidied, cut to `max`. Empty is undefined. */
function cleanText(value: unknown, max: number) {
  if (typeof value !== "string") return undefined;
  const text = value
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  return text || undefined;
}

const code = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9]{1,10}$/.test(value) ? value : undefined);
const photoName = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9_-]{1,100}\.(jpg|jpeg|png)$/i.test(value) ? value : undefined);
const count = (value: unknown, max: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), max) : 0);

/** One group as their API sends it. Each field is checked when it's used. */
const groupShape = z.looseObject({ PeopleID3: z.number().int().positive() });
type Group = z.infer<typeof groupShape>;

/** The app's day: Manila is UTC+8 all year, with no daylight saving. */
export const manilaDay = (now: Date) => new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);

async function getList(fetcher: Fetcher, url: string): Promise<Group[]> {
  // The address holds the key, so never follow it to another host.
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!response.ok) throw new Error(`Joshua Project answered ${response.status}`);
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new Error("Joshua Project sent something unexpected");
  return body.flatMap((item) => {
    const group = groupShape.safeParse(item);
    return group.success && cleanText(group.data.PeopNameInCountry, 200) && cleanText(group.data.Ctry, 100) ? [group.data] : [];
  });
}

/**
 * Today's group: one of the least-reached groups in the Philippines, a
 * different one each day in a fixed order; if there are none, Joshua
 * Project's own "unreached of the day" for today's date.
 */
async function pickGroup(fetcher: Fetcher, key: string, day: string): Promise<Group | undefined> {
  const [year = 0, month = 0, date = 0] = day.split("-").map(Number);
  const dayNumber = Math.floor(Date.UTC(year, month - 1, date) / 86_400_000);
  const local = new URLSearchParams({ api_key: key, countries: philippines, least_reached: "Y", include_profile_text: "Y", limit: "500" });
  const groups = await getList(fetcher, `${api}/people_groups.json?${local}`).catch(() => []);
  if (groups.length > 0) {
    groups.sort((a, b) => a.PeopleID3 - b.PeopleID3);
    return groups[dayNumber % groups.length];
  }
  const daily = new URLSearchParams({ api_key: key, month: String(month).padStart(2, "0"), day: String(date).padStart(2, "0"), include_profile_text: "Y" });
  return (await getList(fetcher, `${api}/people_groups/daily_unreached.json?${daily}`))[0];
}

/** Turns their group into our row, keeping only what is safe and licensed to show. */
function toRow(group: Group, day: string) {
  const rog3 = code(group.ROG3);
  const photo = photoName(group.PhotoAddress);
  const licensed = group.PhotoCreativeCommons === "Y" && photo !== undefined;
  const points = [group.PrayForPG, group.PrayForChurch].map((text) => cleanText(text, 600)).filter((text): text is string => text !== undefined);
  return {
    id: `jp-${group.PeopleID3}-${rog3 ?? "XX"}-${day.replaceAll("-", "")}`,
    day,
    name: cleanText(group.PeopNameInCountry, 200)!,
    country: cleanText(group.Ctry, 100)!,
    population: Math.round(count(group.Population, 2_000_000_000)),
    percentEvangelical: count(group.PercentEvangelical, 100),
    photoUrl: licensed ? `https://joshuaproject.net/assets/media/profiles/photos/${photo}` : null,
    photoCredit: licensed ? (cleanText(group.PhotoCredits, 200) ?? null) : null,
    readMoreUrl: rog3 ? `https://joshuaproject.net/people_groups/${group.PeopleID3}/${rog3}` : null,
    summary: cleanText(group.Summary, 4000) ?? null,
    religion: cleanText(group.PrimaryReligion, 100) ?? null,
    language: cleanText(group.PrimaryLanguageName, 100) ?? null,
    bibleStatus: typeof group.BibleStatus === "number" ? (bibleStatus[group.BibleStatus] ?? null) : null,
    prayerPoints: points,
  };
}

export type NationJobResult = "added" | "skipped" | "failed" | "off";

/**
 * Gets today's people group from Joshua Project once a Manila day. Safe to
 * run as often as you like: it asks them only while today has no group yet.
 * It never throws, and never logs the key.
 */
export async function runNationJob(db: Db, { key, fetcher = fetch, now = new Date() }: { key: string | undefined; fetcher?: Fetcher; now?: Date }): Promise<NationJobResult> {
  if (!key) return "off";
  const day = manilaDay(now);
  try {
    const [have] = await db.select({ id: nationOfDay.id }).from(nationOfDay).where(eq(nationOfDay.day, day));
    if (have) return "skipped";
    const group = await pickGroup(fetcher, key, day);
    if (!group) throw new Error("no people group found");
    // Two runs at once: the second hits the unique day and changes nothing.
    await db.insert(nationOfDay).values(toRow(group, day)).onConflictDoNothing();
    return "added";
  } catch (error) {
    // The message only: an error object can carry the address, and the address holds the key.
    console.error("People group of the day failed:", error instanceof Error ? error.message.replaceAll(key, "***") : "unknown");
    return "failed";
  }
}
