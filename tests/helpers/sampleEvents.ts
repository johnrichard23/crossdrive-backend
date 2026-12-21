import type { Db } from "../../src/db/client.ts";
import * as schema from "../../src/db/schema.ts";

/** The clock the event tests run at: before every sample trip starts. */
export const testNow = new Date("2026-12-01T00:00:00Z");

const published = new Date("2026-11-01T00:00:00Z");
const behiaHero = "https://images.pexels.com/photos/23499309/pexels-photo-23499309.jpeg?auto=compress&w=1200";
const consentedPhoto = "https://images.example.org/behia-families.jpg";
const noConsentPhoto = "https://images.example.org/behia-children.jpg";

/** The app's sample Behia trip (`SampleStub.behiaJSON`), as an admin would enter it. */
export const behia = {
  id: "behia",
  kind: "trip",
  title: "Behia Mission Trip",
  place: "Bagatao Island",
  travelTime: "1 hr by boat",
  startsAt: new Date("2026-12-11T22:00:00Z"),
  endsAt: new Date("2026-12-14T10:00:00Z"),
  feeMinor: 150000,
  capacity: 34,
  heroImageUrl: behiaHero,
  summary: "Many families here have not heard the good news about Jesus yet.",
  background: "Most families fish for a living.",
  people: 1200,
  locationName: "Bagatao Island",
  locationArea: "Magallanes, Sorsogon",
  latitude: 12.8075,
  longitude: 123.8761,
  covers: [
    { id: "boat", name: "Boat", icon: "boat" },
    { id: "meals", name: "Meals", icon: "meals" },
  ],
  notCovered: "fare to Magallanes and snacks",
  bringList: ["Bible and notebook", "Water bottle"],
  photos: [
    { url: consentedPhoto, hasConsent: true },
    { url: noConsentPhoto, hasConsent: false },
  ],
  meetupTown: "Magallanes",
  meetupPoint: "Magallanes port",
  meetupTime: "5:30 AM",
  meetupAt: new Date("2026-12-11T21:30:00Z"),
  meetupLatitude: 12.827,
  meetupLongitude: 123.836,
  payBy: new Date("2026-12-11T16:00:00Z"),
  leadName: "Mark",
  leadPhone: "09171234567",
  schedulePublished: true,
  scheduleUpdatedAt: new Date("2026-11-30T22:10:00Z"),
  waiverText: "The waiver text from CrossDrive Missions goes here.",
  waiverPdfUrl: "https://files.example.org/behia-waiver.pdf",
  publishedAt: published,
} satisfies typeof schema.event.$inferInsert;

/** Behia's roles, entered out of order to prove `position` sorts them. */
export const behiaRoles = [
  { eventId: "behia", id: "logistics", name: "Logistics", summary: "Boat, bags and the head count", icon: "logistics", slots: 0, position: 4 },
  { eventId: "behia", id: "kids", name: "Kids' camp", summary: "Songs, stories and games", icon: "kids", slots: 3, position: 1 },
  { eventId: "behia", id: "cooking", name: "Cooking", summary: "Cook and eat with the families", icon: "cooking", slots: 4, position: 2 },
  { eventId: "behia", id: "film", name: "Film crew", summary: "Help local youth make a short film", icon: "film", slots: 2, position: 3 },
] satisfies (typeof schema.eventRole.$inferInsert)[];

/** Two of Behia's schedule items (`SampleStub.behiaSchedule`), entered out of order. */
export const behiaSchedule = [
  {
    eventId: "behia",
    id: "film",
    startsAt: new Date("2026-12-12T02:45:00Z"),
    endsAt: new Date("2026-12-12T04:00:00Z"),
    title: "Film workshop with the youth",
    summary: "We teach three local youth to shoot and edit a short film about Behia.",
    place: "Behia school",
    latitude: 12.841,
    longitude: 123.859,
    roleId: "film",
    bring: "The camera kit and spare batteries.",
    askName: "Mark",
    askPhone: "09171234567",
    movedFrom: new Date("2026-12-12T02:30:00Z"),
  },
  {
    eventId: "behia",
    id: "boat",
    startsAt: new Date("2026-12-11T22:00:00Z"),
    title: "Boat to Bagatao Island",
    place: "Magallanes port",
  },
] satisfies (typeof schema.scheduleItem.$inferInsert)[];

/** Every other sample: two more that show, and four that must never show. */
const others = [
  {
    id: "bulan",
    kind: "trip",
    title: "Bulan Mission Trip",
    place: "Bulan, Sorsogon",
    startsAt: new Date("2027-01-15T22:00:00Z"),
    endsAt: new Date("2027-01-18T10:00:00Z"),
    feeMinor: 120000,
    capacity: 30,
    publishedAt: published,
  },
  {
    id: "camp-feb",
    kind: "camp",
    title: "Young Missionaries Camp",
    startsAt: new Date("2027-02-19T22:00:00Z"),
    endsAt: new Date("2027-02-22T04:00:00Z"),
    publishedAt: published,
  },
  { id: "draft", kind: "trip", title: "Draft Trip", startsAt: new Date("2027-03-01T00:00:00Z"), publishedAt: null },
  {
    id: "scheduled",
    kind: "trip",
    title: "Not Published Yet",
    startsAt: new Date("2027-03-01T00:00:00Z"),
    publishedAt: new Date("2026-12-05T00:00:00Z"),
  },
  {
    id: "ended",
    kind: "trip",
    title: "Ended Trip",
    startsAt: new Date("2026-11-10T00:00:00Z"),
    endsAt: new Date("2026-11-12T00:00:00Z"),
    publishedAt: published,
  },
  { id: "one-day-past", kind: "camp", title: "Past One-Day Camp", startsAt: new Date("2026-11-20T00:00:00Z"), publishedAt: published },
] satisfies (typeof schema.event.$inferInsert)[];

/** Puts every sample event and Behia's roles in the database. */
export async function addSampleEvents(db: Db) {
  await db.insert(schema.event).values([behia, ...others]);
  await db.insert(schema.eventRole).values(behiaRoles);
  await db.insert(schema.scheduleItem).values(behiaSchedule);
  await db.insert(schema.eventRole).values([
    { eventId: "bulan", id: "kids", name: "Kids' camp", summary: "Songs, stories and games", icon: "kids", position: 1 },
  ]);
}

/** Adds `count` people straight into the database and registers them for an event. */
export async function addRegistrations(
  db: Db,
  eventId: string,
  count: number,
  { status = "going", roleId = null }: { status?: "pending" | "going" | "waitlisted" | "cancelled"; roleId?: string | null } = {},
) {
  for (let i = 0; i < count; i++) {
    const id = crypto.randomUUID();
    await db.insert(schema.user).values({ id, name: `Person ${i}`, email: `${id}@example.com` });
    await db.insert(schema.registration).values({ eventId, userId: id, status, roleId });
  }
}
