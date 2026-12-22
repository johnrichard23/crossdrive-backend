import { sql } from "drizzle-orm";
import type { linkSchemes } from "../push/devices.ts";
import {
  customType,
  date,
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  serial,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// better-auth's tables. Field names (the object keys) must match what better-auth expects
// (`getAuthTables` in better-auth/db); column names are Postgres-style snake_case.

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  /** When the user agreed to the terms at sign-up. Set by the server, never from input. */
  agreedAt: timestamp("agreed_at"),
  /** Philippine mobile as "09…" (11 digits), or null. Set only through PATCH /me. */
  mobile: text("mobile"),
});

/**
 * Who to call in an emergency. Sensitive, so it has its own table: only the
 * person (and, later, their trip's leads) reads it. One row per person, gone
 * with them.
 */
export const emergencyContact = pgTable("emergency_contact", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  mobile: text("mobile").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    /** Until when this session may open the admin pages. Set only after the authenticator code. */
    adminUntil: timestamp("admin_until", { withTimezone: true }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_user_id_idx").on(table.userId)],
);

/** An admin's authenticator app. The secret is encrypted; backup codes are hashes, removed as they're used. */
export const adminKey = pgTable("admin_key", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  /** The 30-second step of the last code used, so no code works twice. */
  lastStep: integer("last_step").notNull(),
  backupCodes: text("backup_codes").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    /** scrypt hash, never the password itself. */
    password: text("password"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [index("account_user_id_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const rateLimit = pgTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});

/**
 * Our own counters for limits that follow a person, not an IP address: failed
 * sign-ins per email, and how often one owner gets a sign-up email. Keys hold
 * a hash of the email, never the email itself.
 */
export const throttle = pgTable("throttle", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
});

/**
 * A trip or camp, entered by an admin. `publishedAt` null is a draft, which the
 * app never sees. Money is in centavos (`feeMinor`); no fee means free.
 */
export const event = pgTable(
  "event",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["trip", "camp"] }).notNull(),
    title: text("title").notNull(),
    place: text("place"),
    travelTime: text("travel_time"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    feeMinor: integer("fee_minor"),
    feeCurrency: text("fee_currency").notNull().default("PHP"),
    /** Null means no limit. */
    capacity: integer("capacity"),
    /** An admin stopped registration early. */
    closed: boolean("closed").notNull().default(false),
    heroImageUrl: text("hero_image_url"),
    summary: text("summary").notNull().default(""),
    background: text("background").notNull().default(""),
    /** How many people live in the place, for "1,200 people". */
    people: integer("people"),
    locationName: text("location_name"),
    locationArea: text("location_area"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    covers: jsonb("covers").$type<{ id: string; name: string; icon?: string }[]>().notNull().default([]),
    notCovered: text("not_covered"),
    bringList: text("bring_list").array().notNull().default(sql`'{}'::text[]`),
    /** Only photos with recorded consent are ever sent. */
    photos: jsonb("photos").$type<ConsentedPhoto[]>().notNull().default([]),
    /** Sent only to people who are going. */
    /** The meeting town for the route line ("Magallanes"). Public; the exact point is not. */
    meetupTown: text("meetup_town"),
    meetupPoint: text("meetup_point"),
    meetupTime: text("meetup_time"),
    waiverText: text("waiver_text"),
    waiverPdfUrl: text("waiver_pdf_url"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /** My Trips: the last day to pay the fee. */
    payBy: timestamp("pay_by", { withTimezone: true }),
    /** My Trips: who volunteers contact. The phone goes only to people going. */
    leadName: text("lead_name"),
    leadPhone: text("lead_phone"),
    /** My Trips: when and where to meet, for people going. */
    meetupAt: timestamp("meetup_at", { withTimezone: true }),
    meetupLatitude: doublePrecision("meetup_latitude"),
    meetupLongitude: doublePrecision("meetup_longitude"),
    /** The schedule shows once a coordinator publishes it. */
    schedulePublished: boolean("schedule_published").notNull().default(false),
    scheduleUpdatedAt: timestamp("schedule_updated_at", { withTimezone: true }),
  },
  (table) => [
    // `enum` above only checks TypeScript; these checks hold in the database too.
    // The app can only open ids up to 100 characters (`GET /events/{id}`).
    check("event_id_check", sql`length(${table.id}) between 1 and 100`),
    check("event_kind_check", sql`${table.kind} in ('trip', 'camp')`),
    check("event_capacity_check", sql`${table.capacity} >= 0`),
    check("event_fee_check", sql`${table.feeMinor} >= 0`),
    check("event_latitude_check", sql`${table.latitude} between -90 and 90`),
    check("event_longitude_check", sql`${table.longitude} between -180 and 180`),
    check("event_dates_check", sql`${table.endsAt} >= ${table.startsAt}`),
    index("event_published_starts_idx").on(table.publishedAt, table.startsAt),
  ],
);

/** A job on an event ("Kids' camp", "Cooking"), shown in `position` order. */
export const eventRole = pgTable(
  "event_role",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => event.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    name: text("name").notNull(),
    summary: text("summary").notNull().default(""),
    icon: text("icon"),
    /** Null means no limit. */
    slots: integer("slots"),
    position: integer("position").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.eventId, table.id] }), check("event_role_slots_check", sql`${table.slots} >= 0`)],
);

/** Starts at 1001 so references are always at least 4 digits, without padding that could cut them. */
export const registrationReference = pgSequence("registration_reference_seq", { startWith: 1001 });

/**
 * A person's place on an event: one per person per event, gone with the
 * person.
 */
export const registration = pgTable(
  "registration",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    eventId: text("event_id")
      .notNull()
      .references(() => event.id),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    roleId: text("role_id"),
    status: text("status", { enum: ["pending", "going", "waitlisted", "cancelled"] }).notNull(),
    waiverSigned: boolean("waiver_signed").notNull().default(false),
    paid: boolean("paid").notNull().default(false),
    cancelNote: text("cancel_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The app's `Idempotency-Key`: the same person and key get this registration back. */
    idempotencyKey: text("idempotency_key"),
    /** The code a person writes in their payment message, such as "CD-0187". */
    reference: text("reference")
      .notNull()
      .unique()
      .default(sql`'CD-' || nextval('registration_reference_seq')`),
    /** When the person said they sent the fee. A coordinator sets `paid`. */
    paymentSentAt: timestamp("payment_sent_at", { withTimezone: true }),
    /** Ids of the bring-list items the person ticked on My Trips. */
    packed: text("packed").array().notNull().default(sql`'{}'::text[]`),
    /** The night-before push (story 14). On unless the person turns it off. */
    remindNightBefore: boolean("remind_night_before").notNull().default(true),
    /** The trip day (Manila) the push went out for, so nobody gets it twice. */
    remindedFor: date("reminded_for"),
  },
  (table) => [
    check("registration_status_check", sql`${table.status} in ('pending', 'going', 'waitlisted', 'cancelled')`),
    unique("registration_event_user_unique").on(table.eventId, table.userId),
    unique("registration_user_key_unique").on(table.userId, table.idempotencyKey),
    foreignKey({ columns: [table.eventId, table.roleId], foreignColumns: [eventRole.eventId, eventRole.id] }),
    index("registration_user_idx").on(table.userId),
  ],
);

/**
 * What a person typed when registering. Sensitive, so it has its own table:
 * only the person (and, later, that trip's leads) reads it. Gone with the
 * registration, which is gone with the person.
 */
export const registrationDetails = pgTable("registration_details", {
  registrationId: text("registration_id")
    .primaryKey()
    .references(() => registration.id, { onDelete: "cascade" }),
  phone: text("phone").notNull(),
  messenger: text("messenger"),
  emergencyName: text("emergency_name").notNull(),
  emergencyPhone: text("emergency_phone").notNull(),
  /** Health or other notes for the coordinators. */
  notes: text("notes"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Who opened a person's emergency contact and health notes, and when. Goes with the registration. */
export const detailsOpened = pgTable(
  "registration_details_opened",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    registrationId: text("registration_id")
      .notNull()
      .references(() => registration.id, { onDelete: "cascade" }),
    /** The record stays when the admin's account goes. */
    openedBy: text("opened_by").references(() => user.id, { onDelete: "set null" }),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("registration_details_opened_registration_idx").on(table.registrationId), index("registration_details_opened_by_idx").on(table.openedBy)],
);

/** Raw file bytes. */
const bytea = customType<{ data: Uint8Array }>({ dataType: () => "bytea" });

/**
 * The receipt a person sent with "I've sent it": personal financial data.
 * Only coordinators will read it. Gone with the registration (and so with the
 * person), and deleted once the trip is over.
 */
export const paymentReceipt = pgTable(
  "payment_receipt",
  {
    registrationId: text("registration_id")
      .primaryKey()
      .references(() => registration.id, { onDelete: "cascade" }),
    /** Worked out from the file's first bytes, never from what the app says. */
    contentType: text("content_type").notNull(),
    data: bytea("data").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("payment_receipt_type_check", sql`${table.contentType} in ('image/jpeg', 'image/png', 'application/pdf')`),
    check("payment_receipt_size_check", sql`octet_length(${table.data}) between 1 and 10485760`),
  ],
);

/** One entry of a trip's day-by-day schedule, shown to people going. */
export const scheduleItem = pgTable(
  "schedule_item",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => event.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    title: text("title").notNull(),
    summary: text("summary"),
    place: text("place"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    /** The team this part is for, if only one. */
    roleId: text("role_id"),
    /** What to bring to this part. */
    bring: text("bring"),
    /** Who to ask about this part. */
    askName: text("ask_name"),
    askPhone: text("ask_phone"),
    /** The old start time, when this part moved. */
    movedFrom: timestamp("moved_from", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.id] }),
    foreignKey({ columns: [table.eventId, table.roleId], foreignColumns: [eventRole.eventId, eventRole.id] }),
  ],
);

/** A photo that may show children: sent only with recorded consent. `url` as in `StoryMedia`; the first is the cover. */
export type ConsentedPhoto = { url: string; caption?: string; hasConsent: boolean };

/**
 * One of CrossDrive's own ministries (Bible-study communities, the school
 * fund, skills taught with a partner). Only admins write them (story 15).
 */
export const ministry = pgTable(
  "ministry",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["bibleStudy", "school", "skill"] }).notNull(),
    name: text("name").notNull(),
    schedule: text("schedule"),
    place: text("place"),
    summary: text("summary").notNull().default(""),
    /** Who teaches a skill with CrossDrive ("Studio_rae"). */
    partner: text("partner"),
    imageUrl: text("image_url"),
    imageHasConsent: boolean("image_has_consent").notNull().default(false),
    photos: jsonb("photos").$type<ConsentedPhoto[]>().notNull().default([]),
    /** The money a fund and a need are counted in. */
    currency: text("currency").notNull().default("PHP"),
    /** Entered by admins after counting real gifts; pledges never move it. */
    fund: jsonb("fund").$type<{
      kidsPaid: number;
      kidsGoal: number;
      raisedMinor: number;
      goalMinor: number;
      costs: { title: string; amountMinor: number }[];
    }>(),
    /** Entered by admins, like the fund. */
    need: jsonb("need").$type<{ title: string; raisedMinor: number; goalMinor: number }>(),
    /** The order admins set for the list. */
    position: integer("position").notNull().default(0),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (table) => [
    check("ministry_id_check", sql`length(${table.id}) between 1 and 100`),
    check("ministry_kind_check", sql`${table.kind} in ('bibleStudy', 'school', 'skill')`),
  ],
);

/** News from a ministry, newest first on its page. */
export const ministryUpdate = pgTable(
  "ministry_update",
  {
    ministryId: text("ministry_id")
      .notNull()
      .references(() => ministry.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    text: text("text").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull(),
    imageUrl: text("image_url"),
    imageHasConsent: boolean("image_has_consent").notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.ministryId, table.id] })],
);

/** A ministry's prayer point. Its page shows the newest. Admins post them. */
export const ministryPrayer = pgTable(
  "ministry_prayer",
  {
    ministryId: text("ministry_id")
      .notNull()
      .references(() => ministry.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    body: text("body").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.ministryId, table.id] })],
);

/**
 * One "I prayed" tap: at most one per person, prayer point and Manila day.
 * The count on the card is the number of rows. Gone with the person.
 */
export const ministryPrayed = pgTable(
  "ministry_prayed",
  {
    ministryId: text("ministry_id").notNull(),
    prayerId: text("prayer_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    day: date("day", { mode: "string" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ministryId, table.prayerId, table.userId, table.day] }),
    foreignKey({ columns: [table.ministryId, table.prayerId], foreignColumns: [ministryPrayer.ministryId, ministryPrayer.id] }).onDelete(
      "cascade",
    ),
    index("ministry_prayed_user_idx").on(table.userId),
  ],
);

/**
 * Where people send gifts and trip fees: one CrossDrive GCash number and,
 * optionally, one bank account. Shown only once an admin verified it in the
 * last 90 days. Database triggers (migration 0011) put any new or edited
 * channel back to pending and write every change to `giving_channel_audit`.
 */
export const givingChannel = pgTable(
  "giving_channel",
  {
    id: serial("id").primaryKey(),
    kind: text("kind", { enum: ["gcash", "bank"] }).notNull(),
    /** The GCash number or the bank account number, as people should type it. */
    number: text("number").notNull(),
    accountName: text("account_name").notNull().default("CrossDrive Missions"),
    bankName: text("bank_name"),
    /** `hidden` is for a channel someone reported, until an admin checks it. */
    status: text("status", { enum: ["pending", "verified", "hidden"] }).notNull().default("pending"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("giving_channel_kind_check", sql`${table.kind} in ('gcash', 'bank')`),
    check("giving_channel_status_check", sql`${table.status} in ('pending', 'verified', 'hidden')`),
    check("giving_channel_bank_check", sql`(${table.kind} = 'bank') = (${table.bankName} is not null)`),
    check("giving_channel_number_check", sql`length(${table.number}) between 1 and 40`),
    // One set for CrossDrive: at most one verified channel of each kind.
    uniqueIndex("giving_channel_verified_kind_unique").on(table.kind).where(sql`${table.status} = 'verified'`),
  ],
);

/** Every change to a giving channel: who, what, when. Written only by a trigger; never edited. */
export const givingChannelAudit = pgTable("giving_channel_audit", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  channelId: integer("channel_id").notNull(),
  action: text("action").notNull(),
  /** The `app.actor` setting the admin tools set, else the database user. */
  actor: text("actor").notNull(),
  before: jsonb("before"),
  after: jsonb("after"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A promise to give to a ministry. The app never takes money: the person
 * sends it by GCash or bank and says so. Personal: gone with the person.
 */
export const pledge = pgTable(
  "pledge",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Shares the registrations' sequence, so a payment message's code is never ambiguous. */
    reference: text("reference")
      .notNull()
      .unique()
      .default(sql`'CD-' || nextval('registration_reference_seq')`),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    ministryId: text("ministry_id")
      .notNull()
      .references(() => ministry.id),
    frequency: text("frequency", { enum: ["once", "monthly", "yearly"] }).notNull(),
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency").notNull().default("PHP"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the person said they sent the first gift. Someone at CrossDrive confirms it. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    remindMonthly: boolean("remind_monthly").notNull().default(false),
  },
  (table) => [
    check("pledge_frequency_check", sql`${table.frequency} in ('once', 'monthly', 'yearly')`),
    check("pledge_amount_check", sql`${table.amountMinor} between 30000 and 100000000 and ${table.amountMinor} % 100 = 0`),
    check("pledge_currency_check", sql`${table.currency} = 'PHP'`),
    unique("pledge_user_key_unique").on(table.userId, table.idempotencyKey),
    index("pledge_ministry_idx").on(table.ministryId),
  ],
);

/** One photo or film in a story. Children appear in them: only `hasConsent` items are ever sent. */
export type StoryMedia = {
  id: string;
  kind: "photo" | "video";
  /** An https link, or `photo:<id>` for one in the `photo` table. */
  url: string;
  thumbnailUrl?: string;
  caption?: string;
  hasConsent: boolean;
};

/**
 * A story from a trip, camp or conference, entered by admins. Shown once
 * `publishedAt` has passed. `eventId` is the event it tells about, for My
 * Trips' "Read the story".
 */
export const story = pgTable(
  "story",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["trip", "camp", "conference"] }).notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    byline: text("byline"),
    paragraphs: text("paragraphs").array().notNull().default(sql`'{}'::text[]`),
    quote: text("quote"),
    quoteCaption: text("quote_caption"),
    filmCredit: text("film_credit"),
    media: jsonb("media").$type<StoryMedia[]>().notNull().default([]),
    eventId: text("event_id").references(() => event.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (table) => [
    check("story_id_check", sql`length(${table.id}) between 1 and 100`),
    check("story_kind_check", sql`${table.kind} in ('trip', 'camp', 'conference')`),
    index("story_published_idx").on(table.publishedAt, table.id),
    index("story_event_idx").on(table.eventId),
  ],
);

/**
 * A photo of one story, event or ministry, already made small and cleaned of hidden data; the original
 * is never kept. `consentFrom` is who agreed for the people in it, empty when
 * nobody can be recognized. Only admins see that, and it never goes to the app.
 */
export const photo = pgTable(
  "photo",
  {
    id: text("id").primaryKey(),
    storyId: text("story_id").references(() => story.id, { onDelete: "cascade" }),
    eventId: text("event_id").references(() => event.id, { onDelete: "cascade" }),
    ministryId: text("ministry_id").references(() => ministry.id, { onDelete: "cascade" }),
    /** Up to 1200 pixels. */
    large: bytea("large").notNull(),
    /** Up to 400 pixels. */
    small: bytea("small").notNull(),
    consentFrom: text("consent_from"),
    /** The admin who recorded it. The record stays when their account goes. */
    addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("photo_story_idx").on(table.storyId),
    index("photo_event_idx").on(table.eventId),
    index("photo_ministry_idx").on(table.ministryId),
    check("photo_owner_check", sql`num_nonnulls(${table.storyId}, ${table.eventId}, ${table.ministryId}) = 1`),
    check("photo_consent_check", sql`length(${table.consentFrom}) between 1 and 200`),
  ],
);

/**
 * An item on the Pray tab. Admins post them. Shown once `postedAt` has
 * passed. With `eventId` it's for that trip's team only (people marked
 * going); without, for everyone. `todayOn` makes it the "Prayer for
 * today" card on that Manila date.
 */
export const prayerItem = pgTable(
  "prayer_item",
  {
    id: text("id").primaryKey(),
    body: text("body").notNull(),
    tag: text("tag"),
    // A team-only item goes with its trip, so it can never turn public.
    eventId: text("event_id").references(() => event.id, { onDelete: "cascade" }),
    todayOn: date("today_on", { mode: "string" }),
    postedAt: timestamp("posted_at", { withTimezone: true }),
  },
  (table) => [
    check("prayer_item_id_check", sql`char_length(${table.id}) between 1 and 100`),
    uniqueIndex("prayer_item_today_idx").on(table.todayOn),
    index("prayer_item_posted_idx").on(table.postedAt),
    index("prayer_item_event_idx").on(table.eventId),
  ],
);

/**
 * One "I prayed" tap on a Pray tab item: at most one per person, item and
 * Manila day. The count is the number of rows. Gone with the person.
 */
export const prayerPrayed = pgTable(
  "prayer_prayed",
  {
    prayerId: text("prayer_id")
      .notNull()
      .references(() => prayerItem.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    day: date("day", { mode: "string" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.prayerId, table.userId, table.day] }), index("prayer_prayed_user_idx").on(table.userId)],
);

/**
 * The people group on the Pray tab for one Manila day, fetched from Joshua
 * Project by the server. One row a day. Public data, nothing personal. The
 * id carries the day, so each feature day has its own count of prayers.
 */
export const nationOfDay = pgTable(
  "nation_of_day",
  {
    id: text("id").primaryKey(),
    day: date("day", { mode: "string" }).notNull(),
    name: text("name").notNull(),
    country: text("country").notNull(),
    population: integer("population").notNull().default(0),
    percentEvangelical: doublePrecision("percent_evangelical").notNull().default(0),
    /** Set only for a Creative Commons photo; otherwise no photo is shown. */
    photoUrl: text("photo_url"),
    photoCredit: text("photo_credit"),
    readMoreUrl: text("read_more_url"),
    summary: text("summary"),
    religion: text("religion"),
    language: text("language"),
    bibleStatus: text("bible_status"),
    prayerPoints: text("prayer_points").array().notNull().default(sql`'{}'::text[]`),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("nation_of_day_day_idx").on(table.day)],
);

/**
 * One "I prayed" tap on a day's people group: at most one per person (it can
 * only be tapped on its own day). The count is the number of rows. Gone with
 * the person.
 */
export const nationPrayed = pgTable(
  "nation_prayed",
  {
    nationId: text("nation_id")
      .notNull()
      .references(() => nationOfDay.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.nationId, table.userId] }), index("nation_prayed_user_idx").on(table.userId)],
);

/**
 * A phone that gets a person's notifications. The token is the phone's address
 * at Apple or Google: one row per phone, owned by whoever signed in on it last.
 */
export const device = pgTable(
  "device",
  {
    token: text("token").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The sign-in that registered it: signing out or resetting the password forgets the phone too. */
    sessionId: text("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    platform: text("platform", { enum: ["ios", "android"] }).notNull(),
    /** Which of Apple's two servers knows this token. Null on Android. */
    environment: text("environment", { enum: ["sandbox", "production"] }),
    /** The build that registered it, such as "com.crossdrivemissions.crossdrive.debug". */
    appId: text("app_id").$type<keyof typeof linkSchemes>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("device_platform_check", sql`${table.platform} in ('ios', 'android')`),
    check(
      "device_environment_check",
      sql`(${table.platform} = 'ios' and ${table.environment} is not null and ${table.environment} in ('sandbox', 'production')) or (${table.platform} = 'android' and ${table.environment} is null)`,
    ),
    index("device_user_idx").on(table.userId),
    index("device_session_idx").on(table.sessionId),
  ],
);
