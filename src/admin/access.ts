import { createHash } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { type Auth, inBackground } from "../auth/auth.ts";
import { pageHeaders } from "../auth/pages.ts";
import { sessionOf, signInWithEmail, signOut } from "../auth/routes.ts";
import { clearCount, countEvent, hashedKey, secondsToWait } from "../auth/throttle.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { adminKey, session as sessionTable } from "../db/schema.ts";
import type { SendEmail } from "../email.ts";
import type { Fetcher } from "../nations/job.ts";
import type { Push } from "../push/push.ts";
import { maxPhotoBytes } from "../stories/photos.ts";
import { contentRoutes } from "./content.ts";
import { eventAdminRoutes } from "./events.ts";
import { givingAdminRoutes } from "./giving.ts";
import { jobAdminRoutes } from "./jobs.ts";
import { ministryAdminRoutes } from "./ministries.ts";
import { ministryPostRoutes } from "./ministryPosts.ts";
import { photoTooLargePage } from "./photoPages.ts";
import { photoAdminRoutes } from "./photos.ts";
import { adminHomePage, adminSignInPage, backupCodesPage, codePage, setUpPage, signInAgainPage } from "./pages.ts";
import { registrationAdminRoutes } from "./registrations.ts";
import { scheduleAdminRoutes } from "./schedule.ts";
import { matchingStep, newBase32 } from "./totp.ts";

const cookieName = "crossdrive_admin";
/** How long after the code an admin stays in. */
const adminHours = 12;
const codeTries = 5;
const codeWindowSeconds = 15 * 60;
/** Right or wrong. Keeps someone who knows the password from guessing for months. */
const codeTriesPerDay = 20;
const daySeconds = 24 * 60 * 60;
const wrongCode = "That code doesn't match. Check your app for a new one.";

const hashed = (code: string) => createHash("sha256").update(code).digest("hex");

/**
 * The admin pages' sign-in: password, then a code from an authenticator app.
 * Admins are the confirmed emails in `ADMIN_EMAILS`; nothing in the database
 * can make someone an admin. The second step is written on the session, so an
 * app token alone never opens these pages. better-auth's own two-factor would
 * also stop admins signing in to the app, and skips Apple, Facebook and Google.
 */
export function adminPages(
  auth: Auth,
  db: Db,
  config: Pick<Config, "adminEmails" | "appOrigin" | "authSecret" | "joshuaProjectKey">,
  sendEmail: SendEmail,
  push: Push,
  runInBackground = inBackground,
  fetcher?: Fetcher,
) {
  const routes = new Hono<{ Variables: { adminName: string; adminId: string } }>();
  // Every form must come from our own pages.
  routes.use(csrf({ origin: config.appOrigin }));

  const html = (c: Context, body: string, status: 200 | 400 | 401 | 403 | 429 = 200, headers = {}) =>
    c.html(body, status, { ...pageHeaders, ...headers });

  /** The admin this browser's cookie belongs to, and whether they did the second step. */
  async function currentAdmin(c: Context) {
    const token = getCookie(c, cookieName);
    const found = await sessionOf(auth, token);
    if (!token || !found || !found.user.emailVerified || !config.adminEmails.includes(found.user.email)) return undefined;
    const [row] = await db.select({ until: sessionTable.adminUntil }).from(sessionTable).where(eq(sessionTable.id, found.session.id));
    return { token, user: found.user, sessionId: found.session.id, passed: !!row?.until && row.until > new Date() };
  }

  const letIn = (sessionId: string) =>
    db
      .update(sessionTable)
      .set({ adminUntil: new Date(Date.now() + adminHours * 60 * 60 * 1000) })
      .where(eq(sessionTable.id, sessionId));

  /** Uses up a code from the app, or a backup code. Each is one statement, so no code works twice. */
  async function useCode(userId: string, key: typeof adminKey.$inferSelect, typed: string) {
    // Unreadable once BETTER_AUTH_SECRET changes; backup codes must still work then.
    const secret = await symmetricDecrypt({ key: config.authSecret, data: key.secret }).catch(() => undefined);
    const step = secret && matchingStep(secret, typed);
    const backup = hashed(typed);
    const used = await db
      .update(adminKey)
      .set(step ? { lastStep: step } : { backupCodes: sql`array_remove(${adminKey.backupCodes}, ${backup})` })
      .where(and(eq(adminKey.userId, userId), step ? lt(adminKey.lastStep, step) : sql`${backup} = any(${adminKey.backupCodes})`))
      .returning({ userId: adminKey.userId });
    return used.length > 0;
  }

  /** The one guard for everything behind the sign-in. */
  const adminsOnly: MiddlewareHandler = async (c, next) => {
    const admin = await currentAdmin(c);
    if (!admin?.passed && c.req.method === "POST") return html(c, signInAgainPage(), 401);
    if (!admin) return c.redirect("/admin/sign-in", 303);
    if (!admin.passed) return c.redirect("/admin/code", 303);
    c.set("adminName", admin.user.name);
    c.set("adminId", admin.user.id);
    await next();
  };
  routes.get("/", adminsOnly, (c) => html(c, adminHomePage(c.get("adminName"))));

  routes.use("/stories/*", adminsOnly);
  routes.use("/prayers/*", adminsOnly);
  routes.use("/events/*", adminsOnly);
  routes.use("/ministries/*", adminsOnly);
  routes.use("/giving/*", adminsOnly);
  routes.use("/jobs/*", adminsOnly);
  routes.route("/", contentRoutes(db));
  routes.route("/events", eventAdminRoutes(db));
  routes.route("/events", scheduleAdminRoutes(db));
  routes.route("/events", registrationAdminRoutes(db));
  routes.route("/ministries", ministryAdminRoutes(db));
  routes.route("/ministries", ministryPostRoutes(db));
  const tellAdmins = (subject: string, text: string) => {
    for (const to of config.adminEmails) runInBackground(() => sendEmail({ to, subject, text }));
  };
  routes.route("/giving", givingAdminRoutes(db, tellAdmins));
  routes.route("/jobs", jobAdminRoutes(db, { key: config.joshuaProjectKey, push, fetcher }));
  // The photo plus a few bytes of form around it.
  const photoLimit = bodyLimit({ maxSize: maxPhotoBytes + 64 * 1024, onError: (c) => c.html(photoTooLargePage(), 413, pageHeaders) });
  for (const kind of ["stories", "events", "ministries"] as const) {
    routes.use(`/${kind}/:id/photos`, photoLimit);
    routes.route(`/${kind}`, photoAdminRoutes(db, kind));
  }

  routes.get("/sign-in", (c) => html(c, adminSignInPage()));

  routes.post("/sign-in", async (c) => {
    const form = await c.req.parseBody();
    const email = typeof form.email === "string" ? form.email : "";
    try {
      const { token } = await signInWithEmail(auth, db, form, c.req.header("X-Forwarded-For"));
      // Said only after the right password, so it tells a stranger nothing.
      if (!config.adminEmails.includes(email.trim().toLowerCase())) {
        await signOut(auth, token);
        return html(c, adminSignInPage(email, "This account isn't an admin's."), 403);
      }
      setCookie(c, cookieName, token, {
        path: "/admin",
        httpOnly: true,
        sameSite: "Strict",
        secure: config.appOrigin.startsWith("https://"),
        maxAge: adminHours * 60 * 60,
      });
      return c.redirect("/admin/code", 303);
    } catch (error) {
      if (!(error instanceof HTTPException)) throw error;
      return html(c, adminSignInPage(email, error.message), error.status as 400 | 401 | 403 | 429, Object.fromEntries(error.res?.headers ?? []));
    }
  });

  routes.get("/code", async (c) => {
    const admin = await currentAdmin(c);
    if (!admin) return c.redirect("/admin/sign-in", 303);
    const [key] = await db.select().from(adminKey).where(eq(adminKey.userId, admin.user.id));
    return html(c, key ? codePage() : setUpPage(admin.user.email, newBase32(32)));
  });

  routes.get("/new-phone", async (c) => {
    const admin = await currentAdmin(c);
    if (!admin?.passed) return c.redirect("/admin/code", 303);
    return html(c, setUpPage(admin.user.email, newBase32(32)));
  });

  // The secret travels in the form until a code proves the app has it; only then is it kept.
  routes.post("/set-up", async (c) => {
    const admin = await currentAdmin(c);
    if (!admin) return c.redirect("/admin/sign-in", 303);
    const { secret, code } = await c.req.parseBody();
    if (typeof secret !== "string" || !/^[A-Z2-7]{32}$/.test(secret)) return c.redirect("/admin/code", 303);
    const step = matchingStep(secret, typeof code === "string" ? code.replace(/\s/g, "") : "");
    if (!step) return html(c, setUpPage(admin.user.email, secret, wrongCode), 400);
    const backupCodes = Array.from({ length: 8 }, () => newBase32(16));
    const row = {
      userId: admin.user.id,
      secret: await symmetricEncrypt({ key: config.authSecret, data: secret }),
      lastStep: step,
      backupCodes: backupCodes.map(hashed),
      createdAt: new Date(),
    };
    const insert = db.insert(adminKey).values(row);
    // Replaced only by someone already past the code: the password alone must not swap in another app.
    const [saved] = await (admin.passed
      ? insert.onConflictDoUpdate({ target: adminKey.userId, set: row })
      : insert.onConflictDoNothing()
    ).returning({ userId: adminKey.userId });
    if (!saved) return c.redirect("/admin/code", 303);
    // Every other browser needs a code from the new app.
    await db.update(sessionTable).set({ adminUntil: null }).where(eq(sessionTable.userId, admin.user.id));
    await letIn(admin.sessionId);
    runInBackground(() =>
      sendEmail({
        to: admin.user.email,
        subject: "An authenticator app was set up",
        text:
          "An authenticator app was set up for your Crossdrive admin account.\n\n" +
          "If it was you, there's nothing to do.\n" +
          "If it wasn't you, reset your password in the app now and tell the team.",
      }),
    );
    return html(c, backupCodesPage(backupCodes.map((each) => each.replace(/.{4}(?=.)/g, "$&-"))));
  });

  routes.post("/code", async (c) => {
    const admin = await currentAdmin(c);
    if (!admin) return c.redirect("/admin/sign-in", 303);
    const [key] = await db.select().from(adminKey).where(eq(adminKey.userId, admin.user.id));
    if (!key) return c.redirect("/admin/code", 303);
    const tries = hashedKey("admin-code", admin.user.id);
    // Counted before checking, so guesses sent at the same moment all count.
    if ((await countEvent(db, tries, codeWindowSeconds)) > codeTries) {
      const wait = await secondsToWait(db, tries, codeTries, codeWindowSeconds);
      return html(c, codePage("Too many tries. Try again in 15 minutes."), 429, { "Retry-After": String(wait) });
    }
    const today = hashedKey("admin-code-day", admin.user.id);
    if ((await countEvent(db, today, daySeconds)) > codeTriesPerDay) {
      const wait = await secondsToWait(db, today, codeTriesPerDay, daySeconds);
      return html(c, codePage("Too many tries today. Try again tomorrow."), 429, { "Retry-After": String(wait) });
    }
    const { code } = await c.req.parseBody();
    const typed = typeof code === "string" ? code.replace(/[\s-]/g, "").toUpperCase() : "";
    if (!(await useCode(admin.user.id, key, typed))) return html(c, codePage(wrongCode), 400);
    await clearCount(db, tries);
    await letIn(admin.sessionId);
    return c.redirect("/admin", 303);
  });

  routes.post("/sign-out", async (c) => {
    const token = getCookie(c, cookieName);
    if (token) await signOut(auth, token);
    deleteCookie(c, cookieName, { path: "/admin" });
    return c.redirect("/admin/sign-in", 303);
  });

  return routes;
}
