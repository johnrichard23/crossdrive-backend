import { type Context, Hono } from "hono";
import { eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { type Auth, SESSION_SECONDS } from "./auth.ts";
import {
  confirmLinkExpiredPage,
  emailConfirmedPage,
  newPasswordPage,
  pageHeaders,
  passwordChangedPage,
  resetLinkExpiredPage,
  tooManyTriesPage,
} from "./pages.ts";
import { clearCount, countEvent, emailCounters, emailKey, hashedKey, secondsToWait } from "./throttle.ts";

/** Wrong passwords allowed per account in an hour, whatever IPs they come from. */
const SIGN_IN_FAILURES_PER_HOUR = 10;

// The messages match the iOS app's own wording for the same problems.
const email = z.string("Enter a valid email address.").trim().pipe(z.email("Enter a valid email address."));

const password = z
  .string("Use at least 8 characters.")
  .min(8, "Use at least 8 characters.")
  .max(128, "Use 128 characters or fewer.");

const emailBody = z.object({ email });

const signUpBody = z.object({
  name: z
    .string("Enter your name.")
    .trim()
    .min(1, "Enter your name.")
    .max(100, "Use 100 characters or fewer for your name."),
  email,
  password,
  hasAgreed: z.literal(true, "Agree to continue."),
});

const signInBody = z.object({
  email,
  password: z.string("Enter your password.").min(1, "Enter your password.").max(128, "Enter your password."),
});

const socialBody = z.object({
  provider: z.enum(["apple", "facebook", "google"], "Choose Apple, Facebook or Google."),
  idToken: z.object(
    {
      token: z.string("Sign in again.").min(1, "Sign in again.").max(10_000, "Sign in again."),
      nonce: z.string().max(200).optional(),
      // Facebook's classic access token, when it gave no identity token.
      accessToken: z.string().max(10_000).optional(),
    },
    "Sign in again.",
  ),
});

const tokenRefused = "We couldn't sign you in with that account. Try again.";

// One message for "confirm your new account" and "this email has an account":
// two would tell anyone with a matching Facebook account who has signed up here.
const checkEmailOrSignIn = "Check your email for a link from us, or sign in the way you did before.";

/** What we answer for better-auth's social sign-in errors. 400s carry words the app shows. */
const socialErrors: Record<string, [400 | 401, string]> = {
  PROVIDER_NOT_FOUND: [400, "This sign-in option isn't available yet."],
  EMAIL_NOT_VERIFIED: [400, checkEmailOrSignIn],
  OAUTH_LINK_ERROR: [400, checkEmailOrSignIn],
  USER_EMAIL_NOT_FOUND: [400, "That account didn't share an email. Sign up with your email instead."],
  INVALID_TOKEN: [401, tokenRefused],
  FAILED_TO_GET_USER_INFO: [401, tokenRefused],
};

/** A signed identity token (JWT) has three dot-separated parts; Facebook's classic token doesn't. */
const isIdentityToken = (token: string) => token.split(".").length === 3;

/** How long an identity token is accepted after it was issued, and remembered as used. */
const IDENTITY_TOKEN_SECONDS = 60 * 60;

/**
 * Whether an identity token was issued within the last hour (with 60 s for
 * clocks that disagree). Read before the signature is checked: a changed date
 * breaks the signature, so better-auth refuses it after this anyway. Apple and
 * Google already allow an hour; Facebook's check has no limit of its own.
 */
function issuedRecently(token: string) {
  try {
    const { iat } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as { iat?: unknown };
    return typeof iat === "number" && Date.now() / 1000 - iat < IDENTITY_TOKEN_SECONDS + 60;
  } catch {
    return false;
  }
}

const refreshBody = z.object({
  refreshToken: z.string("Sign in again.").min(1, "Sign in again."),
});

/** better-auth's error codes that mean "the person can fix this", and what we tell them. */
const knownErrors: Record<string, [400 | 401 | 403, string]> = {
  PASSWORD_COMPROMISED: [400, "This password has appeared in a data leak. Choose a different one."],
  INVALID_EMAIL_OR_PASSWORD: [401, "That email and password don't match."],
  EMAIL_NOT_VERIFIED: [403, "Confirm your email first. Check your inbox for the link."],
};

/** The 429 reply; `Retry-After` says how many seconds to wait. */
export function tooManyTries(retryAfter: number | string, message = "Too many tries. Try again later.") {
  return new HTTPException(429, {
    message,
    res: new Response(null, { headers: { "Retry-After": String(retryAfter) } }),
  });
}

/** Checks a request body; the first problem becomes a 400 `{message}`. */
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const message = result.error.issues[0]?.message ?? "Check the details and try again.";
    throw new HTTPException(400, { message });
  }
  return result.data;
}

type AuthRequest = { method?: "GET" | "POST"; body?: unknown; token?: string; ip?: string | undefined };

/**
 * Sends a request to one of better-auth's own routes from inside the server
 * and returns its raw reply. Going through `auth.handler` (not `auth.api`)
 * keeps better-auth's rate limits and origin checks.
 */
function authRequest(auth: Auth, path: string, { method = "POST", body, token, ip }: AuthRequest = {}) {
  const origin = auth.options.baseURL;
  const headers = new Headers({ Origin: origin });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  // better-auth counts rate limits per IP; it reads this header.
  if (ip) headers.set("X-Forwarded-For", ip);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return auth.handler(
    new Request(`${origin}/auth/internal${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
  );
}

/** The "Too many tries" page, with how long to wait from better-auth's 429. */
function tooManyTriesReply(c: Context, response: Response) {
  const retryAfter = response.headers.get("X-Retry-After") ?? "60";
  return c.html(tooManyTriesPage(), 429, { ...pageHeaders, "Retry-After": retryAfter });
}

/** better-auth's error code from a failed reply, like "INVALID_TOKEN". */
async function errorCode(response: Response) {
  const error = (await response.json().catch(() => ({}))) as { code?: string };
  return error.code;
}

/**
 * Like `authRequest`, but a failure becomes our own error: 429, a known
 * problem from `knownErrors`, or a 500. `allow` names one error code to
 * accept as success.
 */
async function callAuth(auth: Auth, path: string, { allow, ...request }: AuthRequest & { allow?: string } = {}) {
  const response = await authRequest(auth, path, request);
  if (response.ok) return response;
  if (response.status === 429) throw tooManyTries(response.headers.get("X-Retry-After") ?? 60);
  const code = await errorCode(response);
  if (allow && code === allow) return response;
  const known = code ? knownErrors[code] : undefined;
  if (known) throw new HTTPException(known[0], { message: known[1] });
  // Only the status: better-auth's message can repeat the email.
  throw new Error(`better-auth ${path} answered ${response.status}`);
}

/**
 * The reply the app keeps after sign-in and refresh. One better-auth session
 * token is both the access and the refresh token: sessions live in the
 * database, so sign-out ends them at once, and there's no short-lived token
 * to swap.
 */
function tokensReply(token: string, expiresIn: number, user: { id: string; name: string }) {
  return { accessToken: token, refreshToken: token, expiresIn, user: { id: user.id, name: user.name } };
}

/**
 * The caller's IP: the last entry of X-Forwarded-For, the one our host's proxy
 * added. Earlier entries come from the caller and can be made up.
 * shortcut: assumes exactly one proxy in front of us; check on the first Render deploy.
 */
export function clientIp(forwardedFor: string | undefined) {
  return forwardedFor?.split(",").at(-1)?.trim() || undefined;
}

/** The bearer token from `Authorization: Bearer <token>`, if any. */
function bearerToken(header: string | undefined) {
  return header?.match(/^Bearer (.+)$/i)?.[1]?.trim();
}

/**
 * The person whose session token came with the request, or a 401 the app reads
 * as "signed out". Every signed-in route starts here and uses only this id:
 * an id in the URL or body is never trusted.
 */
export async function signedInUser(auth: Auth, c: Context) {
  return (await signedInSession(auth, c)).user;
}

/** The same, with the session itself, for what belongs to one sign-in. */
export async function signedInSession(auth: Auth, c: Context) {
  const found = await currentSession(auth, c);
  if (!found) throw new HTTPException(401, { message: "Sign in again." });
  return found;
}

/**
 * The signed-in person, or null for a guest: for public reads that add the
 * caller's own details. A missing or dead token is a guest, not an error.
 */
export async function optionalUser(auth: Auth, c: Context) {
  return (await currentSession(auth, c))?.user ?? null;
}

const currentSession = (auth: Auth, c: Context) => sessionOf(auth, bearerToken(c.req.header("Authorization")));

/** The session and person a token belongs to, or null. */
export async function sessionOf(auth: Auth, token: string | undefined) {
  // A database error must stay a 500: the app reads a 401 as "signed out".
  return token ? await auth.api.getSession({ headers: new Headers({ Authorization: `Bearer ${token}` }) }) : null;
}

/** Checks an email and password and starts a session. The app and the admin pages share its limits and errors. */
export async function signInWithEmail(auth: Auth, db: Db, input: unknown, forwardedFor: string | undefined) {
  const body = parse(signInBody, input);
  // Counted for every email, with an account or not, so the limit reveals nothing.
  const failures = emailKey("sign-in-failures", body.email);
  const wait = await secondsToWait(db, failures, SIGN_IN_FAILURES_PER_HOUR, 60 * 60);
  if (wait > 0) throw tooManyTries(wait);
  const response = await callAuth(auth, "/sign-in/email", { body, ip: clientIp(forwardedFor) }).catch(async (error: unknown) => {
    if (error instanceof HTTPException && error.status === 401) await countEvent(db, failures, 60 * 60);
    throw error;
  });
  await clearCount(db, failures);
  // The bearer plugin puts the signed token in this header.
  const token = response.headers.get("set-auth-token");
  if (!token) throw new Error("better-auth sign-in gave no token");
  const { user } = (await response.json()) as { user: { id: string; name: string } };
  return { token, user };
}

/** Ends a session on the server. */
export const signOut = (auth: Auth, token: string, forwardedFor?: string) =>
  callAuth(auth, "/sign-out", { token, body: {}, ip: clientIp(forwardedFor) });

/** The app-shaped auth routes the iOS app calls (`/auth/...`). */
export function authRoutes(auth: Auth, db: Db, adminEmails: string[]) {
  const routes = new Hono();

  routes.post("/sign-up", async (c) => {
    const { name, email, password } = parse(signUpBody, await c.req.json());
    // A new email and one that already has an account get the same reply,
    // so nobody can use sign-up to find out who has an account.
    await callAuth(auth, "/sign-up/email", {
      body: { name, email, password },
      ip: clientIp(c.req.header("X-Forwarded-For")),
      // Two sign-ups for one new email at once: the second fails on the
      // unique email. Same reply as any taken email.
      allow: "FAILED_TO_CREATE_USER",
    });
    return c.json({ verificationRequired: true });
  });

  routes.post("/sign-in", async (c) => {
    const { token, user } = await signInWithEmail(auth, db, await c.req.json(), c.req.header("X-Forwarded-For"));
    return c.json(tokensReply(token, SESSION_SECONDS, user));
  });

  // Apple, Facebook or Google: the app sends the token the provider gave it.
  routes.post("/sign-in/social", async (c) => {
    const { provider, idToken } = parse(socialBody, await c.req.json());
    const identity = isIdentityToken(idToken.token);
    if (identity && !issuedRecently(idToken.token)) throw new HTTPException(401, { message: tokenRefused });
    const response = await authRequest(auth, "/sign-in/social", {
      body: { provider, idToken },
      ip: clientIp(c.req.header("X-Forwarded-For")),
    });
    if (response.status === 429) throw tooManyTries(response.headers.get("X-Retry-After") ?? 60);
    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      // OAUTH_LINK_ERROR also covers database trouble; only "not linked" is the person's to fix.
      const code = error.code === "OAUTH_LINK_ERROR" && error.message !== "account not linked" ? undefined : error.code;
      const known = code ? socialErrors[code] : undefined;
      if (known) throw new HTTPException(known[0], { message: known[1] });
      throw new Error(`better-auth /sign-in/social answered ${response.status}`);
    }
    const { token, user } = (await response.json()) as { token: string; user: { id: string; name: string } };
    // Each identity token signs in once. The app makes the nonce, so it can't stop
    // someone who copied a token from replaying it; this can. Counted only once
    // the token checked out, so junk writes nothing and a failed try can be
    // retried. Classic Facebook tokens are reused by design; Facebook checks each one.
    if (identity && (await countEvent(db, hashedKey("identity-token", idToken.token), IDENTITY_TOKEN_SECONDS + 120)) > 1) {
      await authRequest(auth, "/sign-out", { token, body: {} });
      throw new HTTPException(401, { message: tokenRefused });
    }
    return c.json(tokensReply(token, SESSION_SECONDS, user));
  });

  routes.post("/refresh", async (c) => {
    const { refreshToken } = parse(refreshBody, await c.req.json());
    // Asking for the session also pushes its expiry forward once a day.
    const response = await callAuth(auth, "/get-session", {
      method: "GET",
      token: refreshToken,
      ip: clientIp(c.req.header("X-Forwarded-For")),
    });
    const session = (await response.json()) as {
      session: { expiresAt: string };
      user: { id: string; name: string };
    } | null;
    // No session: signed out, expired, or a made-up token.
    if (!session) throw new HTTPException(401, { message: "Sign in again." });
    const expiresIn = Math.round((Date.parse(session.session.expiresAt) - Date.now()) / 1000);
    const token = response.headers.get("set-auth-token") ?? refreshToken;
    return c.json(tokensReply(token, expiresIn, session.user));
  });

  routes.post("/sign-out", async (c) => {
    const token = bearerToken(c.req.header("Authorization"));
    // Nothing to end without a token; the app signs out locally either way.
    if (token) await signOut(auth, token, c.req.header("X-Forwarded-For"));
    return c.json({});
  });

  // Deletes the account and everything that belongs to it, and ends every session.
  // shortcut: a valid session is enough, no fresh password or Apple sign-in; add one when the app asks for it (stories.md).
  routes.post("/delete-user", async (c) => {
    const user = await signedInUser(auth, c);
    // Deleting would drop the authenticator app too: whoever has the inbox could sign up again and set up their own.
    if (adminEmails.includes(user.email)) {
      throw new HTTPException(400, { message: "This is an admin account. Ask the team to take it off the admin list first." });
    }
    await db.transaction(async (tx) => {
      // Unused reset links hold the user id; counters hold a hash of the email.
      await tx.delete(schema.verification).where(eq(schema.verification.value, user.id));
      const counters = emailCounters.map((kind) => emailKey(kind, user.email));
      await tx.delete(schema.throttle).where(inArray(schema.throttle.key, counters));
      // Sessions, sign-in methods and personal tables go with it (on delete cascade).
      await tx.delete(schema.user).where(eq(schema.user.id, user.id));
    });
    return c.json({});
  });

  // Forgot password: the same {} whether or not the email has an account.
  routes.post("/forgot-password", async (c) => {
    const { email } = parse(emailBody, await c.req.json());
    await callAuth(auth, "/request-password-reset", { body: { email }, ip: clientIp(c.req.header("X-Forwarded-For")) });
    return c.json({});
  });

  // "Send the link again": emails only an account that isn't confirmed yet.
  routes.post("/send-verification", async (c) => {
    const { email } = parse(emailBody, await c.req.json());
    await callAuth(auth, "/send-verification-email", { body: { email }, ip: clientIp(c.req.header("X-Forwarded-For")) });
    return c.json({});
  });

  // The confirm link in the email opens this page in a browser.
  routes.get("/verify-email", async (c) => {
    const token = c.req.query("token") ?? "";
    const response = await authRequest(auth, `/verify-email?token=${encodeURIComponent(token)}`, {
      method: "GET",
      ip: clientIp(c.req.header("X-Forwarded-For")),
    });
    if (response.status === 429) return tooManyTriesReply(c, response);
    if (!response.ok) return c.html(confirmLinkExpiredPage(), 400, pageHeaders);
    return c.html(emailConfirmedPage(), 200, pageHeaders);
  });

  // The reset link opens this form. Only looking: the link still works after.
  routes.get("/reset-password", async (c) => {
    const token = c.req.query("token") ?? "";
    // better-auth's own check answers with a redirect carrying `error=` for a bad token.
    const back = encodeURIComponent(`${auth.options.baseURL}/auth/reset-password`);
    const response = await authRequest(auth, `/reset-password/${encodeURIComponent(token)}?callbackURL=${back}`, {
      method: "GET",
      ip: clientIp(c.req.header("X-Forwarded-For")),
    });
    if (response.status === 429) return tooManyTriesReply(c, response);
    const location = response.headers.get("Location") ?? "";
    if (!token || !location || new URL(location, auth.options.baseURL).searchParams.has("error")) {
      return c.html(resetLinkExpiredPage(), 400, pageHeaders);
    }
    return c.html(newPasswordPage(token), 200, pageHeaders);
  });

  // The form posts here.
  routes.post("/reset-password", async (c) => {
    const form = await c.req.parseBody();
    const token = typeof form.token === "string" ? form.token : "";
    const checked = password.safeParse(form.password);
    if (!checked.success) {
      return c.html(newPasswordPage(token, checked.error.issues[0]?.message), 400, pageHeaders);
    }
    const response = await authRequest(auth, "/reset-password", {
      body: { token, newPassword: checked.data },
      ip: clientIp(c.req.header("X-Forwarded-For")),
    });
    if (response.ok) return c.html(passwordChangedPage(), 200, pageHeaders);
    if (response.status === 429) return tooManyTriesReply(c, response);
    const code = await errorCode(response);
    if (code === "PASSWORD_COMPROMISED") {
      return c.html(newPasswordPage(token, knownErrors.PASSWORD_COMPROMISED?.[1]), 400, pageHeaders);
    }
    if (code === "INVALID_TOKEN" || code === "USER_NOT_FOUND") return c.html(resetLinkExpiredPage(), 400, pageHeaders);
    throw new Error(`better-auth /reset-password answered ${response.status}`);
  });

  return routes;
}
