import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import { signedInUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import { pledge } from "../db/schema.ts";
import { iso, readLimit } from "../events/routes.ts";
import { shownChannels } from "./channels.ts";

const sentBody = z.object({ remind: z.boolean() });

/** `GET giving/channels`: public, for the website's Give page. Only what people need to send a gift. */
export function givingRoutes(db: Db) {
  const routes = new Hono();

  routes.get("/channels", readLimit(db, "giving-reads"), async (c) => {
    const { gcash, bank } = await shownChannels(db, new Date());
    // A number that looks wrong is hidden at once, so no cache may keep it.
    c.header("Cache-Control", "no-store");
    return c.json(
      [gcash, bank].flatMap((row) =>
        row ? [{ kind: row.kind, number: row.number, accountName: row.accountName, bankName: row.bankName, lastCheckedAt: iso(row.lastCheckedAt!) }] : [],
      ),
    );
  });

  return routes;
}

/** `POST pledges/{reference}/sent`: the person says they sent the first gift. */
export function pledgeRoutes(auth: Auth, db: Db) {
  const routes = new Hono();

  routes.post("/:reference/sent", async (c) => {
    const user = await signedInUser(auth, c);
    const parsed = sentBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new HTTPException(400, { message: "Check the details and try again." });
    const reference = c.req.param("reference");
    // Only the person's own pledge; saying it again keeps the first time.
    const [marked] =
      reference.length > 100
        ? []
        : await db
            .update(pledge)
            .set({ sentAt: sql`coalesce(${pledge.sentAt}, ${new Date().toISOString()}::timestamptz)`, remindMonthly: parsed.data.remind })
            .where(and(eq(pledge.reference, reference), eq(pledge.userId, user.id)))
            .returning({ id: pledge.id });
    if (!marked) throw new HTTPException(404, { message: "We couldn't find that pledge." });
    return c.json({});
  });

  return routes;
}
