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
};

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
  })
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
  };
}
