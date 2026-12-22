/**
 * The small web pages that email links open. Plain HTML, no scripts, nothing
 * loaded from elsewhere: the reset page's address holds a secret token.
 */

/** Makes text safe to put inside HTML, including attribute values. */
export function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Headers for every page: never cached, no scripts, forms post only to us. */
export const pageHeaders = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export function page(title: string, body: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Crossdrive</title>
<style>
  body { font: 1.0625rem/1.5 system-ui, sans-serif; color: #1c1c1e; background: #fff; margin: 0; padding: 48px 24px; }
  main { max-width: 28rem; margin: 0 auto; }
  h1 { font-size: 1.75rem; line-height: 1.2; margin: 0 0 12px; }
  label { display: block; font-weight: 600; margin: 24px 0 4px; }
  .hint { color: #55555a; font-size: 0.9375rem; margin: 0 0 8px; }
  .error { color: #b3261e; font-weight: 600; }
  input, textarea, select { box-sizing: border-box; width: 100%; font: inherit; padding: 12px; border: 1px solid #8e8e93; border-radius: 10px; }
  button { margin-top: 24px; width: 100%; min-height: 48px; font: inherit; font-weight: 600; color: #fff; background: #1c1c1e; border: 0; border-radius: 12px; }
  textarea { resize: vertical; }
  h2 { font-size: 1.25rem; margin: 40px 0 0; }
  fieldset { border: 0; margin: 24px 0 0; padding: 0; }
  legend { font-weight: 600; padding: 0; }
  .choice { display: flex; gap: 12px; align-items: baseline; font-weight: 400; margin: 0; padding: 10px 0; }
  .choice input { width: auto; flex: none; }
  .photos { list-style: none; padding: 0; }
  .photos li { margin: 0 0 32px; }
  .photos p { margin: 8px 0 0; }
  img { display: block; max-width: 100%; height: auto; border-radius: 10px; }
  summary { padding: 12px 0; }
  select { background: #fff; color: inherit; }
  input:focus-visible, textarea:focus-visible, select:focus-visible, button:focus-visible, summary:focus-visible { outline: 3px solid #0a66c2; outline-offset: 2px; }
  li { margin: 0 0 12px; }
  code { font-size: 1.0625rem; overflow-wrap: anywhere; }
  a { color: #0a58a8; }
  .quiet { color: inherit; background: none; border: 1px solid #8e8e93; }
  @media (prefers-color-scheme: dark) {
    body { color: #f2f2f7; background: #000; }
    .hint { color: #aeaeb2; }
    .error { color: #ff8a80; }
    input, textarea, select { color-scheme: dark; color: #f2f2f7; background: #1c1c1e; border-color: #8e8e93; }
    button { color: #000; background: #f2f2f7; }
    a { color: #8ab4f8; }
    .quiet { color: inherit; background: none; }
  }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
${body}
</main>
</body>
</html>`;
}

export const emailConfirmedPage = () =>
  page("Email confirmed", "<p>Go back to the Crossdrive app to carry on.</p>");

export const confirmLinkExpiredPage = () =>
  page(
    "This link has expired",
    "<p>Open the Crossdrive app and tap “Send the link again” to get a new one.</p>",
  );

export const resetLinkExpiredPage = () =>
  page(
    "This link has expired",
    "<p>Open the Crossdrive app and tap “Forgot your password?” to get a new one.</p>",
  );

export const passwordChangedPage = () =>
  page(
    "Password changed",
    "<p>Go back to the Crossdrive app and sign in with your new password. You’ve been signed out on your other devices.</p>",
  );

export const tooManyTriesPage = () => page("Too many tries", "<p>Wait a few minutes, then open the link again.</p>");

/** The form for a new password. `error` is shown above the field when the last try failed. */
export function newPasswordPage(token: string, error?: string) {
  return page(
    "Choose a new password",
    `<form method="post" action="/auth/reset-password">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<label for="password">New password</label>
<p class="hint" id="password-hint">At least 8 characters.</p>
${error ? `<p class="error" id="password-error" role="alert">${escapeHtml(error)}</p>` : ""}
<input type="password" id="password" name="password" autocomplete="new-password" required minlength="8" maxlength="128"
  aria-describedby="password-hint${error ? " password-error" : ""}"${error ? ' aria-invalid="true" autofocus' : ""}>
<button type="submit">Save password</button>
</form>`,
  );
}
