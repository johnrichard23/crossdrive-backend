import { createVerify, generateKeyPairSync } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { apnsSender } from "../src/push/apns.ts";
import { fcmSender } from "../src/push/fcm.ts";

const message = {
  title: "Your trip is tomorrow",
  body: "Tap to see where and when to meet.",
  link: "crossdrive://trips/behia",
  collapseId: "trip-1",
  expiresAt: new Date("2026-12-11T21:30:00Z"),
};
const appId = "com.crossdrivemissions.crossdrive" as const;
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("iPhone sender", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = { keyId: "ABC123DEFG", teamId: "DEF123GHIJ", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const device = { token: "ab".repeat(32), environment: "sandbox" as const, appId };

  /** A stand-in for Apple: HTTP/2 on this machine, answering each request with the next reply. */
  async function fakeApple(...replies: { status: number; reason?: string; hang?: boolean }[]) {
    const requests: { headers: http2.IncomingHttpHeaders; body: any }[] = [];
    let connections = 0;
    const server = http2.createServer();
    const sessions = new Set<http2.ServerHttp2Session>();
    server.on("session", (session) => {
      connections++;
      sessions.add(session);
    });
    server.on("stream", async (stream, headers) => {
      stream.on("error", () => {});
      let body = "";
      for await (const chunk of stream) body += chunk;
      requests.push({ headers, body: JSON.parse(body) });
      const reply = replies[Math.min(requests.length, replies.length) - 1] ?? { status: 200 };
      if (reply.hang) return;
      stream.respond({ ":status": reply.status });
      stream.end(reply.reason ? JSON.stringify({ reason: reply.reason }) : "");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    onTestFinished(() => {
      for (const session of sessions) session.destroy();
      server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, requests, connections: () => connections, drop: () => sessions.forEach((session) => session.destroy()) };
  }

  test("sends the text and link to Apple, signed with our key", async () => {
    const apple = await fakeApple();
    const send = apnsSender(key, { hosts: { sandbox: apple.url, production: "http://127.0.0.1:1" } });

    expect(await send(device, message)).toBe("sent");

    const [{ headers, body }] = apple.requests as [(typeof apple.requests)[0]];
    expect(headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${device.token}`,
      "apns-topic": appId,
      "apns-push-type": "alert",
      "apns-collapse-id": "trip-1",
      "apns-expiration": String(message.expiresAt.getTime() / 1000),
    });
    expect(body).toEqual({ aps: { alert: { title: message.title, body: message.body }, sound: "default" }, link: message.link });
    const [head, claims, signature] = headers.authorization!.replace("bearer ", "").split(".") as [string, string, string];
    expect(decode(head)).toEqual({ alg: "ES256", kid: key.keyId });
    expect(decode(claims)).toEqual({ iss: key.teamId, iat: expect.any(Number) });
    const valid = createVerify("SHA256").update(`${head}.${claims}`).verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, signature, "base64url");
    expect(valid).toBe(true);
  });

  test("a live token goes to Apple's live server", async () => {
    const apple = await fakeApple();
    const send = apnsSender(key, { hosts: { sandbox: "http://127.0.0.1:1", production: apple.url } });

    expect(await send({ ...device, environment: "production" }, message)).toBe("sent");
  });

  test.each([
    [410, "Unregistered", "dead"],
    [410, "ExpiredToken", "dead"],
    [400, "BadDeviceToken", "dead"],
    // Our mistakes, or theirs: the phone is fine, so its token must stay.
    [400, "DeviceTokenNotForTopic", "failed"],
    [403, "InvalidProviderToken", "failed"],
    [429, "TooManyRequests", "failed"],
    [500, "InternalServerError", "failed"],
  ])("Apple's %i %s means %s", async (status, reason, outcome) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const apple = await fakeApple({ status, reason });

    expect(await apnsSender(key, { hosts: { sandbox: apple.url, production: apple.url } })(device, message)).toBe(outcome);
  });

  test("a failure is logged with Apple's reason, never the phone's token", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const apple = await fakeApple({ status: 403, reason: "InvalidProviderToken" });

    await apnsSender(key, { hosts: { sandbox: apple.url, production: apple.url } })(device, message);

    expect(log.mock.calls.join()).toContain("InvalidProviderToken");
    expect(log.mock.calls.join()).not.toContain(device.token);
  });

  test("reuses one connection and one signed token, and signs a new one after 50 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T10:00:00Z"));
    const apple = await fakeApple();
    const send = apnsSender(key, { hosts: { sandbox: apple.url, production: apple.url } });

    await send(device, message);
    vi.setSystemTime(new Date("2026-12-11T10:49:00Z"));
    await send(device, message);
    vi.setSystemTime(new Date("2026-12-11T10:51:00Z"));
    await send(device, message);

    const [first, second, third] = apple.requests.map((request) => request.headers.authorization);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(apple.connections()).toBe(1);
  });

  test("Apple unreachable, or never answering, is a failure and not a crash", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const silent = await fakeApple({ status: 200, hang: true });
    const send = apnsSender(key, { hosts: { sandbox: silent.url, production: "http://127.0.0.1:1" }, timeoutMs: 300 });

    expect(await send(device, message)).toBe("failed");
    expect(await send({ ...device, environment: "production" }, message)).toBe("failed");
  });

  test("connects again after Apple drops the connection", async () => {
    const apple = await fakeApple();
    const send = apnsSender(key, { hosts: { sandbox: apple.url, production: apple.url } });
    await send(device, message);

    apple.drop();
    await new Promise((done) => setTimeout(done, 100));

    expect(await send(device, message)).toBe("sent");
    expect(apple.connections()).toBe(2);
  });
});

describe("Android sender", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = {
    projectId: "crossdrive-test",
    clientEmail: "push@crossdrive-test.iam.gserviceaccount.com",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const device = { token: "fcm-token-1", environment: null, appId };

  /** A stand-in for Google: one address signs us in, the other takes messages. */
  function fakeGoogle({ status = 200, body = {} as unknown, signIn = 200 } = {}) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return url === "https://oauth2.googleapis.com/token"
        ? Response.json({ access_token: "google-access", expires_in: 3600 }, { status: signIn })
        : Response.json(body, { status });
    };
    return { fetcher, calls, signIns: () => calls.filter((call) => call.url.includes("oauth2")), sends: () => calls.filter((call) => call.url.includes("fcm")) };
  }

  test("signs in to Google, then sends the text and link", async () => {
    const google = fakeGoogle();

    expect(await fcmSender(account, google.fetcher)(device, message)).toBe("sent");

    const form = new URLSearchParams(String(google.signIns()[0]!.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [head, claims, signature] = form.get("assertion")!.split(".") as [string, string, string];
    expect(decode(claims)).toMatchObject({ iss: account.clientEmail, aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/firebase.messaging" });
    expect(createVerify("SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url")).toBe(true);

    const [send] = google.sends();
    expect(send!.url).toBe("https://fcm.googleapis.com/v1/projects/crossdrive-test/messages:send");
    expect(send!.init.headers).toMatchObject({ Authorization: "Bearer google-access" });
    expect(JSON.parse(String(send!.init.body))).toEqual({
      message: {
        token: device.token,
        notification: { title: message.title, body: message.body },
        data: { link: message.link },
        android: { priority: "HIGH", collapse_key: "trip-1", ttl: expect.stringMatching(/^\d+s$/), restricted_package_name: appId },
      },
    });
  });

  test("a message that is already too late has no negative lifetime", async () => {
    const google = fakeGoogle();

    await fcmSender(account, google.fetcher)(device, { ...message, expiresAt: new Date(0) });

    expect(JSON.parse(String(google.sends()[0]!.init.body)).message.android.ttl).toBe("0s");
  });

  test("signs in once for many messages, even at the same moment", async () => {
    const google = fakeGoogle();
    const send = fcmSender(account, google.fetcher);

    await Promise.all([send(device, message), send(device, message)]);
    await send(device, message);

    expect(google.signIns()).toHaveLength(1);
    expect(google.sends()).toHaveLength(3);
  });

  const errorBody = (errorCode: string) => ({ error: { status: "X", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }] } });
  test.each([
    [404, "UNREGISTERED", "dead"],
    // A wrong project also answers 404; that is our mistake, so the phone stays.
    [404, "NOT_FOUND", "failed"],
    [400, "INVALID_ARGUMENT", "failed"],
    [403, "SENDER_ID_MISMATCH", "failed"],
    [503, "UNAVAILABLE", "failed"],
  ])("Google's %i %s means %s", async (status, code, outcome) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await fcmSender(account, fakeGoogle({ status, body: errorBody(code) }).fetcher)(device, message)).toBe(outcome);

    expect(log.mock.calls.join()).not.toContain(device.token);
  });

  test("a failed sign-in is a failure, and the next message tries again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const google = fakeGoogle({ signIn: 500 });
    const send = fcmSender(account, google.fetcher);

    expect(await send(device, message)).toBe("failed");
    expect(await send(device, message)).toBe("failed");

    expect(google.signIns()).toHaveLength(2);
    expect(google.sends()).toHaveLength(0);
  });

  test("a garbled sign-in reply is logged without quoting it: it can hold our pass", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetcher = async () => new Response("secret-pass-123");

    expect(await fcmSender(account, fetcher)(device, message)).toBe("failed");

    expect(log).toHaveBeenCalled();
    expect(log.mock.calls.join()).not.toContain("secret");
  });

  test("a refused sign-in says so in the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await fcmSender(account, fakeGoogle({ signIn: 400 }).fetcher)(device, message);

    expect(log.mock.calls.join()).toContain("GoogleSignInRefused");
  });

  test("both requests refuse redirects, so our credentials can't be carried to another host", async () => {
    const google = fakeGoogle();
    await fcmSender(account, google.fetcher)(device, message);
    expect(google.calls.map((call) => call.init.redirect)).toEqual(["error", "error"]);
  });
});
