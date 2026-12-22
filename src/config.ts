import { createPrivateKey } from "node:crypto";
import { z } from "zod";

/** The server's settings, read once at start-up. */
export type Config = {
  nodeEnv: "development" | "test" | "production";
  databaseUrl: string;
  authSecret: string;
  appOrigin: string;
  port: number;
  resendApiKey: string;
  emailFrom: string;
  /** Social sign-in. An empty list or no app id turns that provider off. */
  appleBundleIds: string[];
  facebookAppId?: string | undefined;
  facebookAppSecret?: string | undefined;
  googleClientIds: string[];
  /** Joshua Project's API key. Without it the daily people group is off. */
  joshuaProjectKey?: string | undefined;
  /** Lets the owner run the daily job by hand, until admin sign-in exists. Off without it. */
  adminRunToken?: string | undefined;
  /** Whose accounts open the admin pages, in small letters. */
  adminEmails: string[];
  /** Apple's push key. Without it iPhones get no notifications. */
  apns?: { keyId: string; teamId: string; privateKey: string } | undefined;
  /** Firebase's service account. Without it Android phones get no notifications. */
  fcm?: { projectId: string; clientEmail: string; privateKey: string } | undefined;
};

/** "a, b" -> ["a", "b"]; empty or missing -> []. */
const list = z
  .string()
  .optional()
  .transform((value) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean));

/** Host settings are often one line, with "\\n" where the key file has line breaks. */
const privateKey = (type: "ec" | "rsa") =>
  z
    .string()
    .transform((value) => value.replaceAll("\\n", "\n"))
    .refine((value) => {
      try {
        return createPrivateKey(value).asymmetricKeyType === type;
      } catch {
        return false;
      }
    });

/** The file Firebase gives you, pasted whole. */
const serviceAccount = z
  .string()
  .transform((value, context) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue("not JSON");
      return z.NEVER;
    }
  })
  .pipe(z.object({ project_id: z.string().regex(/^[a-z0-9-]{4,40}$/), client_email: z.email(), private_key: privateKey("rsa") }));

/** Bad settings. The message names the variables, never their values. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    DATABASE_URL: z.url(),
    BETTER_AUTH_SECRET: z.string().min(32),
    // Keep only scheme, host and port: browsers send Origin without a path or trailing slash.
    APP_ORIGIN: z.url().transform((value) => new URL(value).origin),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    RESEND_API_KEY: z.string().startsWith("re_"),
    // "Crossdrive <hello@example.org>" or a bare address.
    EMAIL_FROM: z.string().includes("@"),
    // The app's bundle ids, release and debug: Apple's tokens name one of them.
    APPLE_BUNDLE_IDS: list,
    FACEBOOK_APP_ID: z.string().min(1).optional(),
    FACEBOOK_APP_SECRET: z.string().min(1).optional(),
    GOOGLE_CLIENT_IDS: list,
    // Letters and digits only: it goes into a web address.
    JOSHUA_PROJECT_KEY: z.string().regex(/^[A-Za-z0-9]{8,64}$/).optional(),
    ADMIN_RUN_TOKEN: z.string().min(32).optional(),
    ADMIN_EMAILS: list.transform((emails) => emails.map((email) => email.toLowerCase())).pipe(z.array(z.email())),
    APNS_KEY_ID: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
    APNS_TEAM_ID: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
    APNS_PRIVATE_KEY: privateKey("ec").optional(),
    FCM_SERVICE_ACCOUNT: serviceAccount.optional(),
  })
  // Facebook needs both: the secret checks classic access tokens with Facebook.
  .refine((env) => !env.FACEBOOK_APP_ID === !env.FACEBOOK_APP_SECRET, { path: ["FACEBOOK_APP_SECRET"] })
  // Apple's three go together.
  .refine((env) => !env.APNS_KEY_ID === !env.APNS_PRIVATE_KEY && !env.APNS_TEAM_ID === !env.APNS_PRIVATE_KEY, { path: ["APNS_PRIVATE_KEY"] })
  // HTTPS only once the app is live (rules §4).
  .refine((env) => env.NODE_ENV !== "production" || env.APP_ORIGIN.startsWith("https://"), {
    path: ["APP_ORIGIN"],
  });

/** Checks the environment and returns typed settings, or throws `ConfigError`. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new ConfigError(`Missing or invalid settings: ${names.join(", ")}`);
  }
  const { data } = result;
  return {
    nodeEnv: data.NODE_ENV,
    databaseUrl: data.DATABASE_URL,
    authSecret: data.BETTER_AUTH_SECRET,
    appOrigin: data.APP_ORIGIN,
    port: data.PORT,
    resendApiKey: data.RESEND_API_KEY,
    emailFrom: data.EMAIL_FROM,
    appleBundleIds: data.APPLE_BUNDLE_IDS,
    facebookAppId: data.FACEBOOK_APP_ID,
    facebookAppSecret: data.FACEBOOK_APP_SECRET,
    googleClientIds: data.GOOGLE_CLIENT_IDS,
    joshuaProjectKey: data.JOSHUA_PROJECT_KEY,
    adminRunToken: data.ADMIN_RUN_TOKEN,
    adminEmails: data.ADMIN_EMAILS,
    apns:
      data.APNS_KEY_ID && data.APNS_TEAM_ID && data.APNS_PRIVATE_KEY
        ? { keyId: data.APNS_KEY_ID, teamId: data.APNS_TEAM_ID, privateKey: data.APNS_PRIVATE_KEY }
        : undefined,
    fcm: data.FCM_SERVICE_ACCOUNT && {
      projectId: data.FCM_SERVICE_ACCOUNT.project_id,
      clientEmail: data.FCM_SERVICE_ACCOUNT.client_email,
      privateKey: data.FCM_SERVICE_ACCOUNT.private_key,
    },
  };
}
