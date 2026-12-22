import type { Config } from "../config.ts";
import { signedToken, type PushSender } from "./push.ts";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const signInUrl = "https://oauth2.googleapis.com/token";
const timeoutMs = 15_000;

/** Sends to Android phones through Google (Firebase Cloud Messaging, HTTP v1). */
export function fcmSender({ projectId, clientEmail, privateKey }: NonNullable<Config["fcm"]>, fetcher: Fetcher = fetch): PushSender {
  let access: { token: Promise<string>; until: number } | undefined;

  /** Google swaps a note signed with our key for a pass that lasts an hour. */
  async function signIn() {
    const iat = Math.floor(Date.now() / 1000);
    const claims = { iss: clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: signInUrl, iat, exp: iat + 3600 };
    const response = await fetcher(signInUrl, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signedToken({ alg: "RS256" }, claims, privateKey) }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const body = response.ok ? ((await response.json()) as { access_token?: unknown }) : {};
    if (typeof body.access_token !== "string") throw Object.assign(new Error(), { name: "GoogleSignInRefused" });
    return body.access_token;
  }

  /** The current pass. Messages sent at the same moment share one sign-in. */
  function accessToken() {
    if (!access || Date.now() > access.until) {
      const token = signIn();
      access = { token, until: Date.now() + 50 * 60_000 };
      // A failed sign-in isn't kept, so the next message tries again.
      token.catch(() => (access = undefined));
    }
    return access.token;
  }

  return async ({ token, appId }, message) => {
    try {
      const response = await fetcher(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            token,
            notification: { title: message.title, body: message.body },
            data: { link: message.link },
            android: {
              priority: "HIGH",
              collapse_key: message.collapseId,
              ttl: `${Math.max(0, Math.floor((message.expiresAt.getTime() - Date.now()) / 1000))}s`,
              restricted_package_name: appId,
            },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      if (response.ok) return "sent";
      const reason = /"errorCode"\s*:\s*"(\w{1,60})"/.exec(await response.text())?.[1] ?? "unknown";
      if (reason === "UNREGISTERED") return "dead";
      console.error(`Push to Android failed: ${response.status} ${reason}`);
    } catch (error) {
      // The name only: a garbled reply's error quotes the reply, which can hold our pass.
      console.error("Push to Android failed:", error instanceof Error ? error.name : "unknown");
    }
    return "failed";
  };
}
