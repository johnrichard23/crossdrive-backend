import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import { signedInUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { mobileProblem, normalizedMobile } from "./mobile.ts";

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
      registrations: registrations.map(({ registration: r, registration_details: details }) => ({
        event: r.eventId,
        reference: r.reference,
        role: r.roleId,
        status: r.status,
        waiverSigned: r.waiverSigned,
        paid: r.paid,
        paymentSentAt: r.paymentSentAt,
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

  // The person says they sent the fee. Only a coordinator marks it paid.
  routes.post("/registrations/:id/payment-sent", async (c) => {
    const { id } = await signedInUser(auth, c);
    const [marked] = await db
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
    if (!marked) throw new HTTPException(404, { message: "We couldn't find that registration." });
    return c.json({});
  });

  return routes;
}
