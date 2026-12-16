import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createEmailVerificationToken } from "better-auth/api";
import { bearer } from "better-auth/plugins/bearer";
import { haveIBeenPwned } from "better-auth/plugins/haveibeenpwned";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import type { SendEmail } from "../email.ts";
import { countEvent, emailKey } from "./throttle.ts";

/** How long a session lasts without use: 7 days. Each day of use pushes it forward again. */
export const SESSION_SECONDS = 60 * 60 * 24 * 7;

/** Builds better-auth from the server's settings, database and email sender. */
export function createAuth(config: Config, db: Db, sendEmail: SendEmail) {
  const sendConfirmLink = (to: string, url: string) =>
    sendEmail({ to, subject: "Confirm your email", text: `Tap the link to confirm your email for Crossdrive:\n\n${url}` });

  return betterAuth({
    secret: config.authSecret,
    baseURL: config.appOrigin,
    basePath: "/auth/internal",
    trustedOrigins: [config.appOrigin],
    // Info lines can hold email addresses; keep warnings and errors only.
    logger: { level: "warn", log: logWithoutPersonalData },
    database: drizzleAdapter(db, { provider: "pg", schema }),
    user: {
      additionalFields: {
        agreedAt: { type: "date", required: false, input: false },
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      // Someone signed up with an email that already has an account.
      onExistingUserSignUp: async ({ user }) => {
        // At most one email an hour, however often someone tries: no inbox flooding.
        if ((await countEvent(db, emailKey("sign-up-email", user.email), 60 * 60)) > 1) return;
        if (!user.emailVerified) {
          // They never confirmed (maybe the first email got lost): send a fresh link.
          const token = await createEmailVerificationToken(config.authSecret, user.email, undefined, 60 * 60, {
            userId: user.id,
          });
          await sendConfirmLink(user.email, `${config.appOrigin}/auth/internal/verify-email?token=${token}&callbackURL=%2F`);
          return;
        }
        await sendEmail({
          to: user.email,
          subject: "Someone tried to sign up with your email",
          text:
            "Someone tried to create a Crossdrive account with this email address.\n\n" +
            "If it was you, you already have an account: sign in, or use \"Forgot password\" in the app.\n" +
            "If it wasn't you, you can ignore this email. Your account hasn't changed.",
        });
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Only our sign-up route reaches this path, and it requires hasAgreed.
          before: async (user, context) =>
            context?.path === "/sign-up/email" ? { data: { ...user, agreedAt: new Date() } } : undefined,
        },
      },
      session: {
        create: {
          // We don't need to know where people sign in from, so we don't keep it.
          before: async (session) => ({ data: { ...session, ipAddress: null } }),
        },
      },
    },
    emailVerification: {
      sendVerificationEmail: ({ user, url }) => sendConfirmLink(user.email, url),
    },
    session: {
      expiresIn: SESSION_SECONDS,
      updateAge: 60 * 60 * 24, // renew at most once a day while in use
    },
    // Counted per IP (routes.ts passes it on). Stored in the database so the
    // count survives restarts and holds across more than one server. High
    // enough for a crowd on one Wi-Fi or mobile network; routes.ts adds a
    // tight limit per account.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/sign-in/email": { window: 60, max: 30 },
        "/sign-up/email": { window: 60, max: 30 },
      },
    },
    plugins: [bearer(), haveIBeenPwned()],
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Prints better-auth's warnings and errors without personal data. An error's
 * message and fields can hold an email (a database error's `detail`, or the
 * query's values), so only its name, code and stack lines are kept.
 */
function logWithoutPersonalData(level: string, message: string, ...args: unknown[]) {
  const safe = args.map((arg) => {
    if (!(arg instanceof Error)) return "[details hidden]";
    const code = (arg.cause as { code?: string } | undefined)?.code ?? (arg as { code?: string }).code;
    const frames = arg.stack?.split("\n").filter((line) => line.trimStart().startsWith("at ")) ?? [];
    return [`${arg.name}${code ? ` (${code})` : ""}`, ...frames].join("\n");
  });
  console[level === "error" ? "error" : "warn"](`[better-auth] ${level}: ${message}`, ...safe);
}
