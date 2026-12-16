import { afterEach, describe, expect, test, vi } from "vitest";
import { resendSender } from "../src/email.ts";

const message = { to: "ana@example.com", subject: "Confirm your email", text: "Tap the link" };

/** Replaces the internet with a fake that answers `status` and remembers what it was sent. */
function fakeResend(status: number) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: "email-1" }), { status });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resendSender", () => {
  test("posts the message to Resend with the API key", async () => {
    const calls = fakeResend(200);
    const send = resendSender("re_test_key", "Crossdrive <hello@example.org>");

    await send(message);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe("https://api.resend.com/emails");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toMatchObject({ Authorization: "Bearer re_test_key" });
    expect(JSON.parse(String(call?.init.body))).toEqual({
      from: "Crossdrive <hello@example.org>",
      to: ["ana@example.com"],
      subject: "Confirm your email",
      text: "Tap the link",
    });
  });

  test("gives up after a time limit instead of hanging", async () => {
    const calls = fakeResend(200);

    await resendSender("re_test_key", "hello@example.org")(message);

    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("fails when Resend refuses, without naming the recipient", async () => {
    fakeResend(422);

    const sending = resendSender("re_test_key", "hello@example.org")(message);

    await expect(sending).rejects.toThrow("Resend refused the email (422)");
    await expect(sending).rejects.not.toThrow("ana@example.com");
  });
});
