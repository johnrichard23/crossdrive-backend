import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { vi } from "vitest";

/**
 * Stand-ins for Apple, Facebook and Google, so tests can make real signed
 * identity tokens without the internet. The server checks them exactly as it
 * checks real ones; only the public keys come from us instead of the provider.
 */
export const providerSettings = {
  appleBundleIds: ["org.crossdrive.test", "org.crossdrive.test.debug"],
  facebookAppId: "fb-app",
  facebookAppSecret: "fb-secret",
  googleClientIds: ["google-client"],
};

const issuers = {
  apple: "https://appleid.apple.com",
  facebook: "https://www.facebook.com",
  google: "https://accounts.google.com",
} as const;

const audiences = {
  apple: "org.crossdrive.test",
  facebook: providerSettings.facebookAppId,
  google: "google-client",
} as const;

type Provider = keyof typeof issuers;

const { privateKey, publicKey } = await generateKeyPair("RS256");
const publicJwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };

/** A key the provider never published: tokens signed with it are forgeries. */
const forger = await generateKeyPair("RS256");

let counter = 0;

/**
 * A signed identity token as `provider` would issue it. `claims` override the
 * defaults; `forged` signs it with a key the provider never published.
 */
export async function identityToken(
  provider: Provider,
  claims: JWTPayload & Record<string, unknown> = {},
  { forged = false } = {},
) {
  counter += 1;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuers[provider],
    aud: audiences[provider],
    sub: `${provider}-user-1`,
    iat: now,
    exp: now + 600,
    jti: `token-${counter}`,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .sign(forged ? forger.privateKey : privateKey);
}

/** Facebook classic access tokens the fake Graph API knows, and whose they are. */
const classicTokens = new Map<string, { appId: string; profile: Record<string, unknown> }>();

/** A classic Facebook access token, issued to `appId` (ours unless given). */
export function facebookAccessToken(profile: Record<string, unknown>, appId = providerSettings.facebookAppId) {
  counter += 1;
  const token = `classic-${counter}`;
  classicTokens.set(token, { appId, profile });
  return token;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

/**
 * Replaces `fetch` with the providers' public key pages, Facebook's Graph API
 * and a clean breach check. Undo with `vi.unstubAllGlobals()`.
 */
export function fakeProviders() {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const keys = { keys: [publicJwk] };
    if (url.href === "https://appleid.apple.com/auth/keys") return json(keys);
    if (url.href === "https://limited.facebook.com/.well-known/oauth/openid/jwks/") return json(keys);
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return json(keys);
    if (url.href.startsWith("https://graph.facebook.com/debug_token")) {
      const known = classicTokens.get(url.searchParams.get("input_token") ?? "");
      const appToken = `${providerSettings.facebookAppId}|${providerSettings.facebookAppSecret}`;
      if (!known || url.searchParams.get("access_token") !== appToken) return json({ data: { is_valid: false } });
      return json({ data: { is_valid: true, app_id: known.appId, user_id: known.profile.id } });
    }
    if (url.href.startsWith("https://graph.facebook.com/me")) {
      const header = new Headers(input instanceof Request ? input.headers : init?.headers).get("Authorization");
      const known = classicTokens.get(header?.replace(/^Bearer /, "") ?? "");
      return known ? json({ picture: { data: { url: "" } }, ...known.profile }) : new Response(null, { status: 401 });
    }
    // The breach check for passwords: nothing is leaked.
    if (url.hostname === "api.pwnedpasswords.com") return new Response("");
    throw new Error(`Unexpected fetch in a test: ${url.origin}`);
  });
}
