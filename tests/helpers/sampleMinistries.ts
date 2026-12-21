import * as schema from "../../src/db/schema.ts";
import type { Db } from "../../src/db/client.ts";

const published = new Date("2026-11-01T00:00:00Z");
const photo = (id: number) => `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg`;
export const childPhotoNoConsent = photo(999);

/** The owner's ministries (2026-11-27), plus one not published yet. */
export const sampleMinistries = [
  {
    id: "bible-studies",
    kind: "bibleStudy",
    name: "Gatbo",
    schedule: "Every week",
    place: "Bacon, Sorsogon City",
    summary: "We visit a community each week and study the Bible in their place.",
    imageUrl: photo(13011294),
    imageHasConsent: true,
    photos: [
      { url: photo(13011294), caption: "Bible study on Sunday", hasConsent: true },
      { url: childPhotoNoConsent, caption: "Kids' class", hasConsent: false },
      { url: photo(16934870), hasConsent: true },
    ],
    need: { title: "Bibles for new believers", raisedMinor: 300000, goalMinor: 1000000 },
    position: 1,
    publishedAt: published,
  },
  {
    id: "community-2",
    kind: "bibleStudy",
    name: "San Isidro",
    schedule: "Every week",
    place: "Katorse, Sorsogon",
    summary: "We visit a community each week and study the Bible in their place.",
    // A cover of children with no consent recorded: never sent.
    imageUrl: childPhotoNoConsent,
    position: 2,
    publishedAt: published,
  },
  {
    id: "school-fund",
    kind: "school",
    name: "School fund",
    schedule: "Every month",
    place: "Gatbo and Bacon",
    summary: "Your gift pays school fees, jeepney fare and notebooks for kids in Gatbo and Bacon.",
    fund: {
      kidsPaid: 12,
      kidsGoal: 20,
      raisedMinor: 9600000,
      goalMinor: 16000000,
      costs: [
        { title: "School fees", amountMinor: 45000 },
        { title: "Jeepney fare to school", amountMinor: 25000 },
      ],
    },
    position: 3,
    publishedAt: published,
  },
  {
    id: "crochet",
    kind: "skill",
    name: "Crochet",
    partner: "Studio_rae",
    summary: "Make things to sell.",
    position: 4,
    publishedAt: published,
  },
  { id: "draft", kind: "skill", name: "Computer literacy", position: 5, publishedAt: null },
] satisfies (typeof schema.ministry.$inferInsert)[];

export async function addSampleMinistries(db: Db) {
  await db.insert(schema.ministry).values(sampleMinistries);
  await db.insert(schema.ministryUpdate).values([
    { ministryId: "bible-studies", id: "u1", text: "Twelve families came this week.", postedAt: new Date("2026-11-20T10:00:00Z") },
    {
      ministryId: "bible-studies",
      id: "u2",
      text: "We finished the book of Mark.",
      postedAt: new Date("2026-11-27T10:00:00Z"),
      imageUrl: photo(38186695),
      imageHasConsent: true,
    },
    {
      ministryId: "bible-studies",
      id: "u3",
      text: "The kids sang for their parents.",
      postedAt: new Date("2026-11-25T10:00:00Z"),
      imageUrl: childPhotoNoConsent,
    },
  ]);
  await db.insert(schema.ministryPrayer).values([
    { ministryId: "bible-studies", id: "p-old", body: "Pray for rain.", postedAt: new Date("2026-11-01T00:00:00Z") },
    { ministryId: "bible-studies", id: "p1", body: "Pray for the families of Gatbo.", postedAt: new Date("2026-11-28T00:00:00Z") },
    { ministryId: "crochet", id: "p2", body: "Pray for buyers at the market.", postedAt: new Date("2026-11-28T00:00:00Z") },
    { ministryId: "draft", id: "p3", body: "Not published yet.", postedAt: new Date("2026-11-28T00:00:00Z") },
  ]);
}
