/**
 * Every table that holds rows belonging to one person, and where its rows go
 * in `GET me/export`. Each one deletes with the person (on delete cascade). A
 * test compares this list with the database's foreign keys, so a new table
 * can't be forgotten by delete or export.
 */
export const personalTables = {
  session: "sessions",
  account: "signInMethods",
  emergency_contact: "emergencyContact",
  registration: "registrations",
  ministry_prayed: "ministryPrayers",
  pledge: "pledges",
  prayer_prayed: "prayers",
  nation_prayed: "nationPrayers",
  device: "devices",
  admin_key: "adminSignIn",
} as const;

/** Tables that point at the admin who did something. The row stays when they delete their account, without them. */
export const anonymisedTables = ["photo", "registration_details_opened"];
