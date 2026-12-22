import { and, desc, eq, lt, ne, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { mobileProblem, normalizedMobile } from "../account/mobile.ts";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { givingChannel, givingChannelAudit, user } from "../db/schema.ts";
import { errorsOf, text, typed } from "./content.ts";
import { missingPage } from "./contentPages.ts";
import { type Channel, channelNames, channelPage, givingHistoryPage, givingPage, newChannelPage } from "./givingPages.ts";

const accountName = text(100).pipe(z.string().min(1, "Enter the account name."));
const forms = {
  gcash: z.object({
    number: text(40).superRefine((value, context) => {
      const message = mobileProblem(value);
      if (message) context.addIssue({ code: "custom", message });
    }),
    accountName,
  }),
  bank: z.object({
    number: text(40).pipe(z.string().regex(/^(?:[ -]*\d){6,}[ -]*$/, "Enter the account number: at least 6 digits, with spaces or dashes if you like.")),
    accountName,
    bankName: text(60).pipe(z.string().min(1, "Enter the bank’s name.")),
  }),
};

const digits = (number: string) => normalizedMobile(number) ?? number.replace(/\D/g, "");
const historySize = 50;

/**
 * `/admin/giving`: the GCash number and bank account the app shows. One is
 * never edited: a change is a new one, which replaces the old one once it's
 * verified. Database triggers keep the history. `adminPages` puts its guard in front.
 */
export function givingAdminRoutes(db: Db, tellAdmins: (subject: string, text: string) => void) {
  const routes = new Hono<{ Variables: { adminId: string; adminName: string } }>();
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, pageHeaders);
  const version = sql<string>`md5(${givingChannel}::text)`;

  /** One change at a time, with the admin's name on it in the history. */
  const change = <T>(c: Context<{ Variables: { adminId: string; adminName: string } }>, work: (tx: Tx) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`lock table ${givingChannel} in share row exclusive mode`);
      await tx.execute(sql`select set_config('app.actor', ${`admin:${c.get("adminId")}`}, true)`);
      return work(tx);
    });

  async function find(from: Db | Tx, id: string) {
    if (!/^\d{1,9}$/.test(id)) return undefined;
    const [found] = await from.select({ row: givingChannel, version }).from(givingChannel).where(eq(givingChannel.id, Number(id)));
    return found;
  }

  /** The last 4 digits only: emails get forwarded. */
  const tell = (name: string, row: Channel, what: "added" | "verified" | "hidden", then: string) =>
    tellAdmins(
      `${channelNames[row.kind]} ${what}`,
      `${name} ${what === "hidden" ? "hid" : what} the ${channelNames[row.kind]} ending in ${digits(row.number).slice(-4)}.\n\n${then}\n\nIf you didn't expect this, open GCash and bank account in the admin pages, hide it, and tell the team.`,
    );

  routes.get("/", async (c) => html(c, givingPage(await db.select().from(givingChannel).orderBy(desc(givingChannel.updatedAt), desc(givingChannel.id)), new Date())));

  routes.get("/history", async (c) => {
    const before = z.coerce.number().int().positive().safeParse(c.req.query("before"));
    const entries = await db
      .select({ log: givingChannelAudit, by: user.name })
      .from(givingChannelAudit)
      .leftJoin(user, eq(givingChannelAudit.actor, sql`'admin:' || ${user.id}`))
      .where(before.success ? lt(givingChannelAudit.id, before.data) : undefined)
      .orderBy(desc(givingChannelAudit.id))
      .limit(historySize + 1);
    return html(c, givingHistoryPage(entries.slice(0, historySize), entries.length > historySize));
  });

  routes.get("/new/:kind", (c) => {
    const kind = c.req.param("kind");
    return kind === "gcash" || kind === "bank" ? html(c, newChannelPage(kind, { accountName: "CrossDrive Missions" })) : html(c, missingPage(), 404);
  });

  routes.post("/new/:kind", async (c) => {
    const kind = c.req.param("kind");
    if (kind !== "gcash" && kind !== "bank") return html(c, missingPage(), 404);
    const form = await c.req.parseBody();
    const parsed = forms[kind].safeParse(form);
    if (!parsed.success) return html(c, newChannelPage(kind, typed(form), errorsOf(parsed.error)), 400);
    const mobile = kind === "gcash" && normalizedMobile(parsed.data.number);
    const values: typeof givingChannel.$inferInsert & { bankName: string | null } = { bankName: null, ...parsed.data, kind, ...(mobile && { number: mobile.replace(/^(....)(...)(....)$/, "$1 $2 $3") }) };

    const { row, isNew } = await change(c, async (tx) => {
      const same = (await tx.select().from(givingChannel).where(eq(givingChannel.kind, kind))).find(
        (each) => digits(each.number) === digits(values.number) && each.accountName === values.accountName && each.bankName === values.bankName,
      );
      if (same && same.status !== "hidden") return { row: same, isNew: false };
      const [saved] = same
        ? await tx.update(givingChannel).set({ status: "pending" }).where(eq(givingChannel.id, same.id)).returning()
        : await tx.insert(givingChannel).values(values).returning();
      return { row: saved!, isNew: true };
    });
    if (isNew) tell(c.get("adminName"), row, "added", "It isn't in the app until an admin verifies it.");
    return c.redirect(`/admin/giving/${row.id}?done=${row.status === "verified" ? "same" : "added"}`, 303);
  });

  routes.get("/:id", async (c) => {
    const found = await find(db, c.req.param("id"));
    return found ? html(c, channelPage({ ...found, now: new Date(), done: c.req.query("done") })) : html(c, missingPage(), 404);
  });

  routes.post("/:id/verify", async (c) => {
    const form = typed(await c.req.parseBody());
    const { found, result } = await change(c, async (tx) => {
      const found = await find(tx, c.req.param("id"));
      if (!found) return { found, result: "missing" as const };
      const { row } = found;
      if (digits(form.number ?? "") !== digits(row.number)) return { found, result: "wrong" as const };
      // A second tap finds it verified already.
      if (found.version !== form.version) return { found, result: row.status === "verified" ? ("again" as const) : ("changed" as const) };
      await tx.update(givingChannel).set({ status: "hidden" }).where(and(eq(givingChannel.kind, row.kind), eq(givingChannel.status, "verified"), ne(givingChannel.id, row.id)));
      // The database refuses a check in its future, so its clock is the one to use.
      await tx.update(givingChannel).set({ status: "verified", lastCheckedAt: sql`now()` }).where(eq(givingChannel.id, row.id));
      return { found, result: "verified" as const };
    });
    if (!found) return html(c, missingPage(), 404);
    const show = (status: 400 | 409, problem: string) => html(c, channelPage({ ...found, now: new Date(), problem, typed: form.number }), status);
    if (result === "wrong") return show(400, "That isn’t the number that was added. If yours is right, hide this one and add the right one.");
    if (result === "changed") return show(409, "This changed after you opened it. Check it again.");
    if (result === "verified") tell(c.get("adminName"), found.row, "verified", "It's in the app now, in place of any other.");
    return c.redirect(`/admin/giving/${found.row.id}?done=verified`, 303);
  });

  // Never refused: when a number looks wrong, it has to go at once.
  routes.post("/:id/hide", async (c) => {
    const found = await change(c, async (tx) => {
      const found = await find(tx, c.req.param("id"));
      if (found && found.row.status !== "hidden") await tx.update(givingChannel).set({ status: "hidden" }).where(eq(givingChannel.id, found.row.id));
      return found;
    });
    if (!found) return html(c, missingPage(), 404);
    if (found.row.status !== "hidden") tell(c.get("adminName"), found.row, "hidden", "It isn't in the app now.");
    return c.redirect(`/admin/giving/${found.row.id}?done=hidden`, 303);
  });

  return routes;
}
