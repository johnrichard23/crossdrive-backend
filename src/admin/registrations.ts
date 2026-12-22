import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { detailsOpened, event, eventRole, paymentReceipt, registration, registrationDetails, user } from "../db/schema.ts";
import { holdsPlace } from "../events/routes.ts";
import { text } from "./content.ts";
import { missingPage } from "./contentPages.ts";
import { detailsPage, peoplePage, personPage } from "./registrationPages.ts";

const reason = text(300).pipe(z.string().min(1, "Write why. They see this in the app."));

/**
 * `/admin/events/{id}/people`: who registered, their receipts, and confirming,
 * cancelling or giving a place. `adminPages` puts its guard in front.
 */
export function registrationAdminRoutes(db: Db) {
  const routes = new Hono<{ Variables: { adminId: string } }>();
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
  // The receipt shows on the page.
  const headers = { ...pageHeaders, "Content-Security-Policy": `${pageHeaders["Content-Security-Policy"]}; img-src 'self'` };
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, headers);

  const findTrip = async (from: Db | Tx, id: string) => (await from.select().from(event).where(eq(event.id, id)))[0];

  // Registering again clears the sent date, but the old receipt stays until the trip is over.
  const itsReceipt = and(eq(paymentReceipt.registrationId, registration.id), isNotNull(registration.paymentSentAt));

  // What an admin decides on. The packing list and the reminder are the person's own, so they're left out.
  const version = sql<string>`md5(concat_ws('|', ${registration.status}, ${registration.paid}, ${registration.reference}, ${registration.roleId}, ${registration.cancelNote}, ${registration.paymentSentAt}, ${paymentReceipt.sentAt}))`;

  async function findPerson(from: Db | Tx, eventId: string, id: string) {
    const [found] = await from
      .select({ row: registration, version, name: user.name, team: eventRole.name, slots: eventRole.slots, phone: registrationDetails.phone, messenger: registrationDetails.messenger, receiptType: paymentReceipt.contentType, receiptAt: paymentReceipt.sentAt })
      .from(registration)
      .innerJoin(user, eq(user.id, registration.userId))
      .leftJoin(eventRole, and(eq(eventRole.eventId, registration.eventId), eq(eventRole.id, registration.roleId)))
      .leftJoin(registrationDetails, eq(registrationDetails.registrationId, registration.id))
      .leftJoin(paymentReceipt, itsReceipt)
      .where(and(eq(registration.id, id), eq(registration.eventId, eventId)));
    return found;
  }

  routes.get("/:id/people", async (c) => {
    const trip = await findTrip(db, c.req.param("id"));
    if (!trip) return html(c, missingPage(), 404);
    // shortcut: everyone on one page; add paging if a trip ever has hundreds.
    const people = await db
      .select({ row: registration, name: user.name, team: eventRole.name })
      .from(registration)
      .innerJoin(user, eq(user.id, registration.userId))
      .leftJoin(eventRole, and(eq(eventRole.eventId, registration.eventId), eq(eventRole.id, registration.roleId)))
      .where(eq(registration.eventId, trip.id))
      .orderBy(asc(registration.createdAt), registration.id);
    return html(c, peoplePage(trip, people));
  });

  routes.get("/:id/people/:personId", async (c) => {
    const { id, personId } = c.req.param();
    const [trip, person] = [await findTrip(db, id), await findPerson(db, id, personId)];
    return trip && person ? html(c, personPage({ trip, person, done: c.req.query("done") })) : html(c, missingPage(), 404);
  });

  routes.post("/:id/people/:personId", async (c) => {
    const { id, personId } = c.req.param();
    const form = await c.req.parseBody();
    return db.transaction(async (tx) => {
      // The trip first, as registering does, so a last place can't be given twice.
      await tx.select({ id: event.id }).from(event).where(eq(event.id, id)).for("update");
      await tx.select({ id: registration.id }).from(registration).where(eq(registration.id, personId)).for("update");
      const trip = await findTrip(tx, id);
      const person = await findPerson(tx, id, personId);
      if (!trip || !person) return html(c, missingPage(), 404);
      const { row } = person;
      const show = (status: 400 | 409, more: { problem?: string; note?: string; noteError?: string | undefined }) => html(c, personPage({ trip, person, ...more }), status);
      const changed = "This changed after you opened it. Check it again.";
      const save = async (what: string, values: Partial<typeof registration.$inferInsert>) => {
        const isSame = Object.entries(values).every(([key, value]) => row[key as keyof typeof row] === value);
        // A second tap finds its own change already there.
        if (!isSame && person.version !== form.version) return show(409, { problem: changed, note: String(form.note ?? "") });
        if (!isSame) await tx.update(registration).set(values).where(eq(registration.id, row.id));
        return c.redirect(`/admin/events/${encodeURIComponent(id)}/people/${encodeURIComponent(personId)}?done=${what}`, 303);
      };
      const hasPlace = row.status === "pending" || row.status === "going";

      if (form.action === "paid" && hasPlace && trip.feeMinor) return save("paid", { paid: true, status: "going" });
      if (form.action === "going" && hasPlace) return save("going", { status: "going" });
      if (form.action === "undo" && hasPlace) return save("undone", { paid: false, status: "pending" });
      if (form.action === "cancel") {
        const note = reason.safeParse(form.note);
        if (!note.success) return show(400, { note: String(form.note ?? ""), noteError: note.error.issues[0]?.message });
        return save("cancelled", { status: "cancelled", cancelNote: note.data });
      }
      if (form.action === "place") {
        // Paid means going, also for someone cancelled by mistake.
        const values = { status: row.paid ? ("going" as const) : ("pending" as const), cancelNote: null };
        if (!hasPlace) {
          const taken = async (inTeam: boolean) =>
            tx.$count(registration, and(eq(registration.eventId, id), holdsPlace, inTeam && row.roleId ? eq(registration.roleId, row.roleId) : undefined));
          if (trip.capacity !== null && (await taken(false)) >= trip.capacity) return show(409, { problem: "No places left. Cancel someone else, or add places on the trip’s page." });
          if (person.slots !== null && (await taken(true)) >= person.slots) return show(409, { problem: "Their team is full. Add places to the team on the trip’s page." });
        }
        return save("placed", values);
      }
      return show(409, { problem: changed });
    });
  });

  routes.get("/:id/people/:personId/receipt", async (c) => {
    const { id, personId } = c.req.param();
    const [receipt] = await db
      .select({ type: paymentReceipt.contentType, data: paymentReceipt.data })
      .from(paymentReceipt)
      .innerJoin(registration, itsReceipt)
      .where(and(eq(registration.id, personId), eq(registration.eventId, id)));
    if (!receipt) return html(c, missingPage(), 404);
    return c.body(new Uint8Array(receipt.data), 200, { ...headers, "Content-Type": receipt.type, "Content-Disposition": "inline" });
  });

  // A POST, because opening these writes who looked.
  routes.post("/:id/people/:personId/details", async (c) => {
    const { id, personId } = c.req.param();
    const person = await findPerson(db, id, personId);
    if (!person) return html(c, missingPage(), 404);
    // Written first: nothing is shown without a record.
    await db.insert(detailsOpened).values({ registrationId: personId, openedBy: c.get("adminId"), openedAt: new Date() });
    const [details] = await db.select().from(registrationDetails).where(eq(registrationDetails.registrationId, personId));
    const openings = await db
      .select({ at: detailsOpened.openedAt, by: user.name })
      .from(detailsOpened)
      .leftJoin(user, eq(user.id, detailsOpened.openedBy))
      .where(eq(detailsOpened.registrationId, personId))
      .orderBy(desc(detailsOpened.openedAt), desc(detailsOpened.id))
      .limit(20);
    return html(c, detailsPage({ tripId: id, personId, name: person.name, details, openings }));
  });

  return routes;
}
