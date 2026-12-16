import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { type Auth, SESSION_SECONDS } from "./auth.ts";
import { clearCount, countEvent, emailKey, secondsToWait } from "./throttle.ts";

/** Wrong passwords allowed per account in an hour, whatever IPs they come from. */
const SIGN_IN_FAILURES_PER_HOUR = 10;

// The messages match the iOS app's own wording for the same problems.
const email = z.string("Enter a valid email address.").trim().pipe(z.email("Enter a valid email address."));

const signUpBody = z.object({
  name: z
    .string("Enter your name.")
    .trim()
    .min(1, "Enter your name.")
    .max(100, "Use 100 characters or fewer for your name."),
  email,
  password: z
    .string("Use at least 8 characters.")
    .min(8, "Use at least 8 characters.")
    .max(128, "Use 128 characters or fewer."),
  hasAgreed: z.literal(true, "Agree to continue."),
});

const signInBody = z.object({
  email,
  password: z.string("Enter your password.").min(1, "Enter your password.").max(128, "Enter your password."),
});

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
function tooManyTries(retryAfter: number | string) {
  return new HTTPException(429, {
    message: "Too many tries. Try again later.",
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

/**
 * Calls one of better-auth's own routes from inside the server. Going through
 * `auth.handler` (not `auth.api`) keeps better-auth's rate limits and origin checks.
 */
async function callAuth(
  auth: Auth,
  path: string,
  {
    method = "POST",
    body,
    token,
    ip,
    allow,
  }: { method?: "GET" | "POST"; body?: unknown; token?: string; ip?: string | undefined; allow?: string } = {},
) {
  const origin = auth.options.baseURL;
  const headers = new Headers({ Origin: origin });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  // better-auth counts rate limits per IP; it reads this header.
  if (ip) headers.set("X-Forwarded-For", ip);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await auth.handler(
    new Request(`${origin}/auth/internal${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
  );
  if (response.ok) return response;
  if (response.status === 429) throw tooManyTries(response.headers.get("X-Retry-After") ?? 60);
  const error = (await response.json().catch(() => ({}))) as { code?: string };
  if (allow && error.code === allow) return response;
  const known = error.code ? knownErrors[error.code] : undefined;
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
function clientIp(forwardedFor: string | undefined) {
  return forwardedFor?.split(",").at(-1)?.trim() || undefined;
}

/** The bearer token from `Authorization: Bearer <token>`, if any. */
function bearerToken(header: string | undefined) {
  return header?.match(/^Bearer (.+)$/i)?.[1]?.trim();
}

/** The app-shaped auth routes the iOS app calls (`/auth/...`). */
export function authRoutes(auth: Auth, db: Db) {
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
    const body = parse(signInBody, await c.req.json());
    // Counted for every email, with an account or not, so the limit reveals nothing.
    const failures = emailKey("sign-in-failures", body.email);
    const wait = await secondsToWait(db, failures, SIGN_IN_FAILURES_PER_HOUR, 60 * 60);
    if (wait > 0) throw tooManyTries(wait);
    const response = await callAuth(auth, "/sign-in/email", {
      body,
      ip: clientIp(c.req.header("X-Forwarded-For")),
    }).catch(async (error: unknown) => {
      if (error instanceof HTTPException && error.status === 401) await countEvent(db, failures, 60 * 60);
      throw error;
    });
    await clearCount(db, failures);
    // The bearer plugin puts the signed token in this header.
    const token = response.headers.get("set-auth-token");
    if (!token) throw new Error("better-auth sign-in gave no token");
    const { user } = (await response.json()) as { user: { id: string; name: string } };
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
    if (token) await callAuth(auth, "/sign-out", { token, body: {}, ip: clientIp(c.req.header("X-Forwarded-For")) });
    return c.json({});
  });

  return routes;
}
