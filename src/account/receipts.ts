import { eq, inArray, lte } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { endsAt } from "../events/routes.ts";

export const maxReceiptBytes = 10 * 1024 * 1024;
/** Enough to swap a wrong receipt a few times; more is a script. */
export const receiptUploadsPer10Minutes = 5;
export const receiptTooLarge = "Choose a file smaller than 10 MB.";

/** What the file really is, by its first bytes; anything else is refused. */
export function receiptType(bytes: Uint8Array) {
  const starts = (...prefix: number[]) => prefix.every((byte, i) => bytes[i] === byte);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0x25, 0x50, 0x44, 0x46)) return "application/pdf"; // %PDF
  return undefined;
}

/** Deletes every receipt whose trip has ended. Safe to run any number of times. */
export async function deleteFinishedTripReceipts(db: Db, now = new Date()) {
  const finished = db
    .select({ id: schema.registration.id })
    .from(schema.registration)
    .innerJoin(schema.event, eq(schema.event.id, schema.registration.eventId))
    .where(lte(endsAt, now));
  await db.delete(schema.paymentReceipt).where(inArray(schema.paymentReceipt.registrationId, finished));
}

