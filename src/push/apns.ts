import http2 from "node:http2";
import type { Config } from "../config.ts";
import { signedToken, type PushSender } from "./push.ts";

const appleHosts = { sandbox: "https://api.sandbox.push.apple.com", production: "https://api.push.apple.com" };

/** Apple refuses a token over an hour old, or a new one more often than every 20 minutes. */
const tokenLifeMs = 50 * 60_000;

/** Sends to iPhones through Apple (APNs), which only speaks HTTP/2, so not `fetch`. */
export function apnsSender(
  { keyId, teamId, privateKey }: NonNullable<Config["apns"]>,
  { hosts = appleHosts, timeoutMs = 15_000 } = {},
): PushSender {
  const sessions = new Map<string, http2.ClientHttp2Session>();
  let signed = { token: "", at: -Infinity };

  function authorization() {
    const now = Date.now();
    if (now - signed.at > tokenLifeMs) {
      signed = { token: signedToken({ alg: "ES256", kid: keyId }, { iss: teamId, iat: Math.floor(now / 1000) }, privateKey), at: now };
    }
    return `bearer ${signed.token}`;
  }

  /** The open connection to a host: Apple asks senders to reuse one. */
  function sessionTo(host: string) {
    const open = sessions.get(host);
    if (open && !open.closed && !open.destroyed) return open;
    const session = http2.connect(host);
    const forget = () => {
      if (sessions.get(host) === session) sessions.delete(host);
    };
    // Each request reports its own failure; without this listener the error would stop the server.
    session.on("error", forget).on("goaway", forget).on("close", forget);
    session.setTimeout(60_000, () => session.close());
    session.unref();
    sessions.set(host, session);
    return session;
  }

  async function post(host: string, headers: http2.OutgoingHttpHeaders, body: string) {
    const session = sessionTo(host);
    try {
      const stream = session.request({ ":method": "POST", ...headers }, { signal: AbortSignal.timeout(timeoutMs) });
      stream.end(body);
      let status = 0;
      stream.on("response", (reply) => (status = reply[":status"] ?? 0));
      let text = "";
      for await (const chunk of stream) text += chunk;
      return { status, reason: status === 200 ? "" : reasonIn(text) };
    } catch (error) {
      // Start the next message on a fresh connection.
      sessions.delete(host);
      session.close();
      throw error;
    }
  }

  return async ({ token, environment, appId }, message) => {
    try {
      const { status, reason } = await post(
        hosts[environment ?? "production"],
        {
          ":path": `/3/device/${token}`,
          authorization: authorization(),
          "apns-topic": appId,
          "apns-push-type": "alert",
          "apns-collapse-id": message.collapseId,
          "apns-expiration": String(Math.floor(message.expiresAt.getTime() / 1000)),
        },
        JSON.stringify({ aps: { alert: { title: message.title, body: message.body }, sound: "default" }, link: message.link }),
      );
      if (status === 200) return "sent";
      if (status === 410 || reason === "BadDeviceToken") return "dead";
      console.error(`Push to iPhone failed: ${status} ${reason}`);
    } catch (error) {
      console.error("Push to iPhone failed:", error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : "unknown");
    }
    return "failed";
  };
}

/** Apple's one-word reason, or "unknown". */
function reasonIn(text: string) {
  return /"reason"\s*:\s*"(\w{1,60})"/.exec(text)?.[1] ?? "unknown";
}
