/** Sends one plain-text email. Tests pass a fake; the server passes `resendSender`. */
export type SendEmail = (message: { to: string; subject: string; text: string }) => Promise<void>;

/** Sends through Resend's HTTP API (resend.com/docs/api-reference/emails/send-email). */
export function resendSender(apiKey: string, from: string): SendEmail {
  return async ({ to, subject, text }) => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, text }),
      // Every call to another service needs a time limit, or a slow Resend stalls our requests.
      signal: AbortSignal.timeout(10_000),
    });
    // The status alone: Resend's error body can repeat the recipient's address.
    if (!response.ok) throw new Error(`Resend refused the email (${response.status})`);
  };
}
