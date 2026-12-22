import { and, desc, eq, notInArray } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import { signedInSession, signedInUser } from "../auth/routes.ts";
import type { Db } from "../db/client.ts";
import { device } from "../db/schema.ts";

/** The app's three builds (the same ids on iPhone and Android), and the link each one opens. */
export const linkSchemes = {
  "com.crossdrivemissions.crossdrive": "crossdrive",
  "com.crossdrivemissions.crossdrive.staging": "crossdrive-staging",
  "com.crossdrivemissions.crossdrive.debug": "crossdrive-debug",
} as const;
const appId = z.enum(Object.keys(linkSchemes) as (keyof typeof linkSchemes)[]);

const phonesPerPerson = 10;

// Apple's token goes into a web address, so only hex gets in.
const iphoneToken = z.string().regex(/^[0-9a-f]{64,200}$/i).toLowerCase();
const androidToken = z.string().regex(/^[\w:.-]{20,1000}$/);
const phone = z.discriminatedUnion("platform", [
  // Apple keeps test and live tokens apart, and only the app knows which it has.
  z.object({ platform: z.literal("ios"), token: iphoneToken, environment: z.enum(["sandbox", "production"]), appId }),
  z.object({ platform: z.literal("android"), token: androidToken, appId }),
]);
const tokenOnly = z.object({ token: z.union([iphoneToken, androidToken]) });

const badBody = () => new HTTPException(400, { message: "Check the details and try again." });

/**
 * `POST me/devices` on every launch and sign-in, `DELETE me/devices` before
 * sign-out. The token travels in the body, never the address: addresses are logged.
 */
export function deviceRoutes(auth: Auth, db: Db) {
  const routes = new Hono();

  routes.post("/devices", async (c) => {
    const { user, session } = await signedInSession(auth, c);
    const userId = user.id;
    const body = phone.safeParse(await c.req.json());
    if (!body.success) throw badBody();
    const row = { environment: null, ...body.data, userId, sessionId: session.id, updatedAt: new Date() };
    // The token is the phone: if someone else was signed in on it, it's this person's now.
    await db.insert(device).values(row).onConflictDoUpdate({ target: device.token, set: row });
    const newest = db.select({ token: device.token }).from(device).where(eq(device.userId, userId)).orderBy(desc(device.updatedAt)).limit(phonesPerPerson);
    await db.delete(device).where(and(eq(device.userId, userId), notInArray(device.token, newest)));
    return c.json({});
  });

  routes.delete("/devices", async (c) => {
    const { id: userId } = await signedInUser(auth, c);
    const body = tokenOnly.safeParse(await c.req.json());
    if (!body.success) throw badBody();
    await db.delete(device).where(and(eq(device.token, body.data.token), eq(device.userId, userId)));
    return c.json({});
  });

  return routes;
}
