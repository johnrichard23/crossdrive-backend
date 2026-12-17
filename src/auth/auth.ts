import { betterAuth } from "better-auth";
import { and, eq } from "drizzle-orm";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createEmailVerificationToken } from "better-auth/api";
import { bearer } from "better-auth/plugins/bearer";
import { haveIBeenPwned } from "better-auth/plugins/haveibeenpwned";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import type { SendEmail } from "../email.ts";
import { clearCount, countEvent, emailKey } from "./throttle.ts";

/** How long a session lasts without use: 7 days. Each day of use pushes it forward again. */
export const SESSION_SECONDS = 60 * 60 * 24 * 7;

/** Starts email work without waiting for it. Tests pass their own, to wait for it. */
export type RunInBackground = (work: () => Promise<void>) => void;

export const inBackground: RunInBackground = (work) => {
  work().catch((error: unknown) => logWithoutPersonalData("error", "Sending an email failed", error));
};

/**
 * Builds better-auth from the server's settings, database and email sender.
 * Emails go out in the background: a reply that waited for one would be slower,
 * or fail, only when the email has an account, and so give that away.
 */
export function createAuth(config: Config, db: Db, sendEmail: SendEmail, runInBackground = inBackground) {
  /** Counts one email of this kind to `to`; false once it's over `max` this hour. */
  const underHourlyLimit = async (kind: Parameters<typeof emailKey>[0], to: string, max: number) =>
    (await countEvent(db, emailKey(kind, to), 60 * 60)) <= max;

  // Links point at our public pages (routes.ts), not better-auth's internal ones.
  const sendConfirmLink = async (to: string, token: string) => {
    if (!(await underHourlyLimit("confirm-email", to, 3))) return;
    const url = `${config.appOrigin}/auth/verify-email?token=${encodeURIComponent(token)}`;
    await sendEmail({
      to,
      subject: "Confirm your email",
      text: `Tap the link to confirm your email for Crossdrive:\n\n${url}\n\nThe link works for 1 hour.`,
    });
  };

  /**
   * A Facebook link made before anyone proved the email came from a Facebook
   * account showing that email, which may not be its owner's. Once the inbox
   * owner turns up another way (sign-up, password reset), the link goes.
   */
  const dropUnprovenFacebook = async (user: { id: string; emailVerified: boolean }) => {
    if (user.emailVerified) return;
    await db
      .delete(schema.account)
      .where(and(eq(schema.account.userId, user.id), eq(schema.account.providerId, "facebook")));
  };

  return betterAuth({
    socialProviders: socialProviders(config),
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
      onExistingUserSignUp: async ({ user }) =>
        runInBackground(async () => {
          await dropUnprovenFacebook(user);
          // At most one email an hour, however often someone tries: no inbox flooding.
          if (!(await underHourlyLimit("sign-up-email", user.email, 1))) return;
          if (!user.emailVerified) {
            // They never confirmed (maybe the first email got lost): send a fresh link.
            const token = await createEmailVerificationToken(config.authSecret, user.email, undefined, 60 * 60, {
              userId: user.id,
            });
            await sendConfirmLink(user.email, token);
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
        }),
      sendResetPassword: async ({ user, token }) =>
        runInBackground(async () => {
          if (!(await underHourlyLimit("reset-email", user.email, 3))) {
            // Not emailed, so nobody can use it: don't keep it for its hour.
            await db.delete(schema.verification).where(eq(schema.verification.identifier, `reset-password:${token}`));
            return;
          }
          const url = `${config.appOrigin}/auth/reset-password?token=${encodeURIComponent(token)}`;
          await sendEmail({
            to: user.email,
            subject: "Reset your password",
            text:
              `Tap the link to choose a new password for Crossdrive:\n\n${url}\n\n` +
              "The link works for 1 hour. If you didn't ask for this, you can ignore this email. Your password hasn't changed.",
          });
        }),
      // A new password signs out every phone, in case the old one was stolen.
      revokeSessionsOnPasswordReset: true,
      // ...lifts the "too many wrong passwords" lock, so the owner can sign in at once,
      // and confirms the email: the link could only be opened from that inbox.
      onPasswordReset: async ({ user }) => {
        // `user` is as it was before the reset, so this sees whether the email was proved yet.
        await dropUnprovenFacebook(user);
        await clearCount(db, emailKey("sign-in-failures", user.email));
        await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, user.id));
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
      sendVerificationEmail: async ({ user, token }) => runInBackground(() => sendConfirmLink(user.email, token)),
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
        // better-auth allows only 3 a minute here; too few for a shared IP.
        // Each inbox has its own limit in the email senders above.
        "/request-password-reset": { window: 60, max: 30 },
        "/send-verification-email": { window: 60, max: 30 },
        "/sign-in/social": { window: 60, max: 30 },
      },
    },
    plugins: [bearer(), haveIBeenPwned()],
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Apple, Facebook and Google, each only when its settings are there. The app
 * signs in on the phone and sends us the provider's signed identity token;
 * better-auth checks its signature, issuer, audience, expiry and nonce.
 *
 * Every provider sets `requireEmailVerification`: an email the provider hasn't
 * confirmed gets our confirm link before any session, and is never joined to an
 * account that already has it. Apple and Google confirm emails in the token;
 * Facebook never says so, so a new Facebook person always confirms first.
 */
function socialProviders({ appleBundleIds, facebookAppId, facebookAppSecret, googleClientIds }: Config) {
  return {
    ...(appleBundleIds.length > 0 && {
      apple: { clientId: appleBundleIds[0] ?? "", audience: appleBundleIds, requireEmailVerification: true },
    }),
    ...(facebookAppId &&
      facebookAppSecret && {
        facebook: { clientId: facebookAppId, clientSecret: facebookAppSecret, requireEmailVerification: true },
      }),
    ...(googleClientIds.length > 0 && {
      google: { clientId: googleClientIds, requireEmailVerification: true },
    }),
  };
}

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
