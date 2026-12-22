import type { Fetcher } from "../../src/nations/job.ts";

export const testKey = "abc123def456";

/** A Joshua Project people group in the shape their API sends (only the fields we read). */
export const group = (over: Record<string, unknown> = {}) => ({
  PeopleID3: 15394,
  ROG3: "RP",
  PeopNameInCountry: "Tausug",
  Ctry: "Philippines",
  Population: 1300000,
  PercentEvangelical: 0.1,
  PrimaryReligion: "Islam",
  PrimaryLanguageName: "Tausug",
  BibleStatus: 4,
  PhotoAddress: "p15394.jpg",
  PhotoCredits: "Joshua Project",
  PhotoCreativeCommons: "Y",
  PhotoPermission: "Y",
  Summary: "The Tausug are a Muslim people of the Sulu Archipelago.",
  PrayForPG: "Pray for Tausug believers to stand firm.",
  PrayForChurch: "Pray for peace across the Sulu islands.",
  ...over,
});

export const philippines = [
  group({ PeopleID3: 15394 }),
  group({ PeopleID3: 15000, PeopNameInCountry: "Sama, Bajau", ROG3: "RP" }),
  group({ PeopleID3: 16000, PeopNameInCountry: "Maranao", ROG3: "RP" }),
];

type Reply = { status?: number; body?: unknown; text?: string; throws?: boolean };

/**
 * A fake Joshua Project. `ph` answers the Philippines search, `daily` the
 * "unreached of the day". `urls` lists every address asked for, in order.
 */
export function fakeJoshuaProject({ ph, daily }: { ph?: Reply; daily?: Reply } = {}) {
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    const reply = (url.includes("/daily_unreached") ? daily : ph) ?? { body: [] };
    if (reply.throws) throw new TypeError("fetch failed");
    return new Response(reply.text ?? JSON.stringify(reply.body ?? []), { status: reply.status ?? 200 });
  };
  return { fetcher, urls };
}
