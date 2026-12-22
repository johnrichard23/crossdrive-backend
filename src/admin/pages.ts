import { escapeHtml, page } from "../auth/pages.ts";

type About = { hint?: string; error?: string | undefined };

/** A form control with its label, hint and error, tied together for screen readers. `draw` gets the attributes they share. */
export function control(name: string, label: string, { hint, error }: About, draw: (shared: string) => string) {
  const described = [hint && `${name}-hint`, error && `${name}-error`].filter(Boolean).join(" ");
  return `<label for="${name}">${label}</label>
${hint ? `<p class="hint" id="${name}-hint">${hint}</p>` : ""}
${error ? `<p class="error" id="${name}-error" role="alert">${escapeHtml(error)}</p>` : ""}
${draw(`id="${name}" name="${name}"${described ? ` aria-describedby="${described}"` : ""}${error ? ' aria-invalid="true" autofocus' : ""}`)}`;
}

export const field = (name: string, label: string, attributes: string, { value = "", ...about }: About & { value?: string } = {}) =>
  control(name, label, about, (shared) => `<input ${shared} value="${escapeHtml(value)}" ${attributes}>`);

const codeField = (error?: string, hint?: string) =>
  field("code", "Code", 'required autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="40"', { ...(hint && { hint }), error });

export const adminSignInPage = (email = "", error?: string) =>
  page(
    "Admin sign in",
    `<form method="post" action="/admin/sign-in">
${field("email", "Email", 'required type="email" autocomplete="username"', { value: email, error })}
${field("password", "Password", 'required type="password" autocomplete="current-password" maxlength="128"')}
<button type="submit">Sign in</button>
</form>`,
  );

/** For a form sent after the sign-in ran out: reloading this page sends the same form again. */
export const signInAgainPage = () =>
  page(
    "Your sign-in ended",
    `<p>Nothing was saved yet. Keep this page open so you don’t lose what you typed.</p>
<ol>
<li><a href="/admin/sign-in" target="_blank" rel="noopener">Sign in again in a new tab</a>.</li>
<li>Come back to this tab and reload it. When your browser asks to send the form again, say yes.</li>
</ol>`,
  );

export const setUpPage = (email: string, secret: string, error?: string) => {
  const link = `otpauth://totp/Crossdrive:${encodeURIComponent(email)}?secret=${secret}&issuer=Crossdrive`;
  return page(
    "Set up your authenticator app",
    `<p>Admins sign in with a password and a code from an app such as Apple Passwords or Google Authenticator.</p>
<ol>
<li><a href="${escapeHtml(link)}">Open your authenticator app</a>, or add an account in the app yourself and type this key:<br><code>${secret.replace(/.{4}(?=.)/g, "$& ")}</code></li>
<li>Type the 6-digit code the app shows.</li>
</ol>
<form method="post" action="/admin/set-up">
<input type="hidden" name="secret" value="${secret}">
${codeField(error)}
<button type="submit">Turn on</button>
</form>`,
  );
};

export const backupCodesPage = (codes: string[]) =>
  page(
    "Save your backup codes",
    `<p>Each code signs you in once if you lose your phone. Keep them somewhere safe. We won’t show them again.</p>
<ul>${codes.map((code) => `<li><code>${code}</code></li>`).join("")}</ul>
<p><a href="/admin">I saved them, go to the admin page</a></p>`,
  );

export const codePage = (error?: string) =>
  page(
    "Enter your code",
    `<form method="post" action="/admin/code">
${codeField(error, "The 6 digits in your authenticator app, or a backup code.")}
<button type="submit">Continue</button>
</form>
${signOutForm}`,
  );

const signOutForm = `<form method="post" action="/admin/sign-out"><button type="submit" class="quiet">Sign out</button></form>`;

export const adminHomePage = (name: string) =>
  page("Crossdrive admin", `<p>Signed in as ${escapeHtml(name)}.</p>\n<ul>\n<li><a href="/admin/events">Trips and camps</a></li>\n<li><a href="/admin/ministries">Ministries</a></li>\n<li><a href="/admin/stories">Stories</a></li>\n<li><a href="/admin/prayers">Prayer items</a></li>\n<li><a href="/admin/giving">GCash and bank account</a></li>\n<li><a href="/admin/jobs">Run a job now</a></li>\n</ul>\n<p><a href="/admin/new-phone">Set up a new phone or get new backup codes</a></p>\n${signOutForm}`);
