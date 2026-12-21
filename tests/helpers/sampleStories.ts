import type { Db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";

const photo = (id: number) => `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg`;
export const childPhotoNoConsent = photo(998);
export const childFilmNoConsent = "https://www.facebook.com/watch/?v=no-consent";
const film = "https://www.facebook.com/profile.php?id=61555548324105";

/** The app's sample stories (SampleStub+Stories), plus a draft and one not published yet. */
export const sampleStories: (typeof schema.story.$inferInsert)[] = [
  {
    id: "behia-story",
    kind: "trip",
    title: "Kwento ng Behia",
    summary: "A weekend on Bagatao: songs in the chapel yard, meals with the families, and a film the kids made themselves.",
    byline: "The CrossDrive team, from the last trip to Behia",
    paragraphs: ["We left Magallanes before sunrise.", "", "On the last night the kids showed the film they made."],
    quote: "Salamat, Behia.",
    quoteCaption: "The last line of the film the kids made",
    filmCredit: "Made by the youth of Behia.",
    media: [
      { id: "b0", kind: "photo", url: childPhotoNoConsent, caption: "Kids' class", hasConsent: false },
      { id: "b1", kind: "photo", url: photo(1739842), caption: "The chapel yard", hasConsent: true },
      { id: "b2", kind: "video", url: childFilmNoConsent, thumbnailUrl: photo(997), hasConsent: false },
      { id: "behia-film", kind: "video", url: film, thumbnailUrl: photo(23499309), hasConsent: true },
    ],
    eventId: "ended",
    publishedAt: new Date("2026-11-20T08:00:00Z"),
  },
  {
    id: "behia-film-story",
    kind: "trip",
    title: "The film from Behia",
    summary: "Made by the youth of Behia.",
    media: [{ id: "behia-film", kind: "video", url: film, thumbnailUrl: photo(23499309), hasConsent: true }],
    publishedAt: new Date("2026-11-19T08:00:00Z"),
  },
  {
    id: "camp-story",
    kind: "camp",
    title: "Young Missionaries Camp",
    media: [{ id: "c1", kind: "photo", url: childPhotoNoConsent, hasConsent: false }],
    publishedAt: new Date("2026-11-18T08:00:00Z"),
  },
  { id: "conference-story", kind: "conference", title: "Mission conference", publishedAt: new Date("2026-11-17T08:00:00Z") },
  { id: "draft-story", kind: "trip", title: "Not written yet", publishedAt: null },
  { id: "scheduled-story", kind: "trip", title: "Out next week", publishedAt: new Date("2026-12-05T00:00:00Z") },
];

/** Without the sample events, stories can't name them. */
export async function addSampleStories(db: Db, { linkEvents = true } = {}) {
  await db.insert(schema.story).values(linkEvents ? sampleStories : sampleStories.map((row) => ({ ...row, eventId: null })));
}
