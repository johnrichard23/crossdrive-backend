import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import { signedInUser, tooManyTries } from "../auth/routes.ts";
import { countEvent, hashedKey, secondsToWait } from "../auth/throttle.ts";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { mobileProblem, normalizedMobile } from "./mobile.ts";
import { maxReceiptBytes, receiptTooLarge, receiptType, receiptUploadsPer10Minutes } from "./receipts.ts";

/** What `PATCH /me` accepts: exactly the app's Edit profile fields. Anything else is ignored. */
const profileBody = z.object({
  name: z.string().max(1000),
  mobile: z.string().max(40),
  emergencyContact: z.object({ name: z.string().max(1000), mobile: z.string().max(40) }),
});

/** The first problem with the details, in the app's own words (`MemberProfile.errors`). */
function profileProblem({ name, mobile, emergencyContact: contact }: z.infer<typeof profileBody>) {
  if (name.trim() === "") return "Enter your name.";
  if (name.trim().length > 100) return "Use 100 characters or fewer for your name.";
  if (mobile.trim() !== "") {
    const problem = mobileProblem(mobile);
    if (problem) return problem;
  }
  if (contact.name.trim() !== "" || contact.mobile.trim() !== "") {
    if (contact.name.trim() === "") return "Enter who we should call.";
    if (contact.name.trim().length > 100) return "Use 100 characters or fewer for their name.";
    return mobileProblem(contact.mobile);
  }
  return undefined;
}

/**
 * The signed-in person's own account: `GET me`, `PATCH me`, `GET me/export`.
 * Every route reads the person from the session token only.
 */
export function accountRoutes(auth: Auth, db: Db) {
  const routes = new Hono();

  // Personal data never sits in a shared cache.
  routes.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  routes.get("/", async (c) => {
    const { id } = await signedInUser(auth, c);
    const [person] = await db.select().from(schema.user).where(eq(schema.user.id, id));
    const [contact] = await db.select().from(schema.emergencyContact).where(eq(schema.emergencyContact.userId, id));
    return c.json({
      name: person?.name ?? "",
      email: person?.email ?? "",
      mobile: person?.mobile ?? "",
      emergencyContact: { name: contact?.name ?? "", mobile: contact?.mobile ?? "" },
    });
  });

  routes.patch("/", async (c) => {
    const { id } = await signedInUser(auth, c);
    const parsed = profileBody.safeParse(await c.req.json());
    if (!parsed.success) throw new HTTPException(400, { message: "Check the details and try again." });
    const problem = profileProblem(parsed.data);
    if (problem) throw new HTTPException(400, { message: problem });

    const { name, mobile, emergencyContact: contact } = parsed.data;
    const now = new Date();
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(schema.user)
        .set({ name: name.trim(), mobile: normalizedMobile(mobile) ?? null, updatedAt: now })
        .where(eq(schema.user.id, id))
        .returning({ id: schema.user.id });
      // Deleted since the session was read: nothing to save it to.
      if (updated.length === 0) throw new HTTPException(401, { message: "Sign in again." });
      const contactMobile = normalizedMobile(contact.mobile);
      if (contactMobile) {
        const row = { userId: id, name: contact.name.trim(), mobile: contactMobile, updatedAt: now };
        await tx
          .insert(schema.emergencyContact)
          .values(row)
          .onConflictDoUpdate({ target: schema.emergencyContact.userId, set: row });
      } else {
        await tx.delete(schema.emergencyContact).where(eq(schema.emergencyContact.userId, id));
      }
    });
    return c.json({});
  });

  // A copy of everything we keep about the person (personalData.ts lists the tables). No password hashes or tokens.
  routes.get("/export", async (c) => {
    const { id } = await signedInUser(auth, c);
    const [person] = await db.select().from(schema.user).where(eq(schema.user.id, id));
    const [contact] = await db.select().from(schema.emergencyContact).where(eq(schema.emergencyContact.userId, id));
    const methods = await db.select().from(schema.account).where(eq(schema.account.userId, id));
    const sessions = await db.select().from(schema.session).where(eq(schema.session.userId, id));
    const registrations = await db
      .select()
      .from(schema.registration)
      .leftJoin(schema.registrationDetails, eq(schema.registrationDetails.registrationId, schema.registration.id))
      .where(eq(schema.registration.userId, id));
    const prayed = await db
      .select()
      .from(schema.ministryPrayed)
      .where(eq(schema.ministryPrayed.userId, id))
      .orderBy(schema.ministryPrayed.day);
    const prayers = await db
      .select()
      .from(schema.prayerPrayed)
      .where(eq(schema.prayerPrayed.userId, id))
      .orderBy(schema.prayerPrayed.day, schema.prayerPrayed.prayerId);
    const nationPrayers = await db
      .select({ nation: schema.nationPrayed.nationId })
      .from(schema.nationPrayed)
      .where(eq(schema.nationPrayed.userId, id))
      .orderBy(schema.nationPrayed.nationId);
    const devices = await db
      .select({ platform: schema.device.platform, app: schema.device.appId, registeredAt: schema.device.updatedAt })
      .from(schema.device)
      .where(eq(schema.device.userId, id))
      .orderBy(schema.device.updatedAt);
    const [adminSignIn] = await db.select({ setUpAt: schema.adminKey.createdAt }).from(schema.adminKey).where(eq(schema.adminKey.userId, id));
    const pledges = await db
      .select()
      .from(schema.pledge)
      .where(eq(schema.pledge.userId, id))
      .orderBy(schema.pledge.createdAt);
    c.header("Content-Disposition", 'attachment; filename="crossdrive-data.json"');
    return c.json({
      exportedAt: new Date().toISOString(),
      account: {
        id,
        name: person?.name,
        email: person?.email,
        emailConfirmed: person?.emailVerified,
        mobile: person?.mobile ?? null,
        agreedAt: person?.agreedAt ?? null,
        createdAt: person?.createdAt,
      },
      emergencyContact: contact ? { name: contact.name, mobile: contact.mobile } : null,
      signInMethods: methods.map((method) => ({ method: method.providerId, addedAt: method.createdAt })),
      sessions: sessions.map((session) => ({ startedAt: session.createdAt, expiresAt: session.expiresAt })),
      ministryPrayers: prayed.map((tap) => ({ ministry: tap.ministryId, prayer: tap.prayerId, day: tap.day })),
      prayers: prayers.map((tap) => ({ prayer: tap.prayerId, day: tap.day })),
      nationPrayers,
      devices,
      adminSignIn: adminSignIn ?? null,
      pledges: pledges.map((p) => ({
        reference: p.reference,
        ministry: p.ministryId,
        frequency: p.frequency,
        amountMinor: p.amountMinor,
        currency: p.currency,
        createdAt: p.createdAt,
        sentAt: p.sentAt,
        remindMonthly: p.remindMonthly,
      })),
      registrations: registrations.map(({ registration: r, registration_details: details }) => ({
        event: r.eventId,
        reference: r.reference,
        role: r.roleId,
        status: r.status,
        waiverSigned: r.waiverSigned,
        paid: r.paid,
        paymentSentAt: r.paymentSentAt,
        packed: r.packed,
        remindNightBefore: r.remindNightBefore,
        cancelNote: r.cancelNote,
        registeredAt: r.createdAt,
        details: details && {
          phone: details.phone,
          messenger: details.messenger,
          emergencyName: details.emergencyName,
          emergencyPhone: details.emergencyPhone,
          notes: details.notes,
        },
      })),
    });
  });

  // The person says they sent the fee, with the receipt. Only a coordinator marks it paid.
  routes.post("/registrations/:id/payment-sent", async (c) => {
    const { id } = await signedInUser(auth, c);
    // Counted before the file is read, so a flood of uploads can't fill the server's memory.
    const uploads = hashedKey("receipt-upload", id);
    if ((await countEvent(db, uploads, 10 * 60)) > receiptUploadsPer10Minutes) {
      throw tooManyTries(await secondsToWait(db, uploads, receiptUploadsPer10Minutes, 10 * 60));
    }
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const file = form.receipt;
    if (!(file instanceof File)) throw new HTTPException(400, { message: "Add your receipt." });
    if (file.size > maxReceiptBytes) throw new HTTPException(400, { message: receiptTooLarge });
    const data = new Uint8Array(await file.arrayBuffer());
    const contentType = receiptType(data);
    if (!contentType) throw new HTTPException(400, { message: "Choose a screenshot or a PDF." });

    const marked = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.registration)
        .set({ paymentSentAt: sql`coalesce(${schema.registration.paymentSentAt}, now())` })
        .where(
          and(
            eq(schema.registration.id, c.req.param("id")),
            eq(schema.registration.userId, id),
            // Only someone with a place pays; the waiting list and cancelled don't.
            inArray(schema.registration.status, ["pending", "going"]),
          ),
        )
        .returning({ id: schema.registration.id });
      if (row) {
        // A second send replaces the receipt; the file name is never kept.
        await tx
          .insert(schema.paymentReceipt)
          .values({ registrationId: row.id, contentType, data })
          .onConflictDoUpdate({
            target: schema.paymentReceipt.registrationId,
            set: { contentType, data, sentAt: sql`now()` },
          });
      }
      return row;
    });
    if (!marked) throw new HTTPException(404, { message: "We couldn't find that registration." });
    return c.json({});
  });

  return routes;
}
