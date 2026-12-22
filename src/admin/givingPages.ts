import { escapeHtml, page } from "../auth/pages.ts";
import type { givingChannel, givingChannelAudit } from "../db/schema.ts";
import { checkEnds } from "../giving/channels.ts";
import { day, type Errors, fieldsOf, type Values } from "./contentPages.ts";
import { field } from "./pages.ts";

export type Channel = typeof givingChannel.$inferSelect;

export const channelNames = { gcash: "GCash number", bank: "Bank account" };
const kinds = ["gcash", "bank"] as const;
const time = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila" });

const isShown = (row: Channel, now: Date) => row.status === "verified" && !!row.lastCheckedAt && checkEnds(row.lastCheckedAt) >= now;
/** The last 4 digits only: emails get forwarded, and pages must not give the number away. */
export const ending = (row: Channel) => `ending in ${row.number.replace(/\D/g, "").slice(-4)}`;

function statusOf(row: Channel, now: Date) {
  if (row.status === "hidden") return "Hidden, not in the app.";
  if (row.status === "pending" || !row.lastCheckedAt) return "Not in the app yet. Check it first.";
  const checked = `last checked ${day.format(row.lastCheckedAt)}`;
  return isShown(row, now) ? `In the app, ${checked}. Check it again by ${day.format(checkEnds(row.lastCheckedAt))}, or the app stops showing it.` : `Not in the app. It was ${checked}, more than 90 days ago. Check it again.`;
}

export function givingPage(rows: Channel[], now: Date) {
  const item = (row: Channel) => {
    // The full number shows only once it's in the app: verifying means typing it from GCash or the bank.
    const number = isShown(row, now) ? row.number : ending(row);
    return `<li><a href="/admin/giving/${row.id}">${escapeHtml([row.bankName ?? "GCash", number].join(", "))}</a>
<p class="hint">${escapeHtml(row.accountName)} · ${statusOf(row, now)}</p></li>`;
  };
  const [gcash, bank] = kinds.map((kind) => rows.find((row) => row.kind === kind && isShown(row, now)));
  return page(
    "GCash and bank account",
    `<p><a href="/admin">Admin home</a></p>
<p class="hint">Where people send gifts and trip fees. One of each shows in the app.</p>
${gcash ? "" : `<p class="error">No GCash number is in the app, so people can’t give to a ministry and don’t see where to pay for a trip.</p>`}
${gcash && bank && gcash.accountName !== bank.accountName ? `<p class="error">The app shows one account name, “${escapeHtml(gcash.accountName)}”, for the bank account too.</p>` : ""}
${kinds
  .map((kind) => {
    const here = rows.filter((row) => row.kind === kind);
    const open = here.filter((row) => row.status !== "hidden");
    const hidden = here.filter((row) => row.status === "hidden");
    return `<h2>${channelNames[kind]}</h2>
${open.length ? `<ul>${open.map(item).join("")}</ul>` : "<p>None yet.</p>"}
<p><a href="/admin/giving/new/${kind}">${open.length ? "Change it" : "Add one"}</a></p>
${hidden.length ? `<details><summary>Hidden (${hidden.length})</summary><ul>${hidden.map(item).join("")}</ul></details>` : ""}`;
  })
  .join("\n")}
<p><a href="/admin/giving/history">History of changes</a></p>`,
  );
}

export function newChannelPage(kind: Channel["kind"], values: Values, errors: Errors = {}) {
  const { line } = fieldsOf({ values, errors });
  return page(
    `New ${kind === "gcash" ? "GCash number" : "bank account"}`,
    `<p><a href="/admin/giving">GCash and bank account</a></p>
<p>It isn’t in the app until you check it on the next page. The one there now stays until then. Every admin gets an email.</p>
${Object.keys(errors).length ? `<p class="error">Not saved. Fix the fields marked below.</p>` : ""}
<form method="post" action="/admin/giving/new/${kind}">
${[
  kind === "bank" ? line("bankName", "Bank", 60, "Such as BPI.", "required") : "",
  line("number", kind === "gcash" ? "GCash number" : "Account number", 40, undefined, `required autocomplete="off" inputmode="${kind === "gcash" ? "tel" : "text"}"`),
  line("accountName", "Account name", 100, "The app shows the GCash account’s name for both.", 'required autocomplete="off"'),
].join("\n")}
<button>Add</button>
</form>`,
  );
}

const notices: Record<string, string> = {
  added: "Added. Now check it.",
  same: "This one is in the list already.",
  verified: "Verified. It’s in the app now.",
  hidden: "Hidden. The app no longer shows it.",
};

export function channelPage({ row, version, now, done = "", problem, typed = "" }: { row: Channel; version: string; now: Date; done?: string | undefined; problem?: string; typed?: string | undefined }) {
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  const where = row.kind === "gcash" ? "the GCash app" : "the bank’s app or passbook";
  return page(
    `${channelNames[row.kind]} ${ending(row)}`,
    `<p><a href="/admin/giving">GCash and bank account</a></p>
${notice ? `<p role="status"><strong>${notice}</strong></p>` : ""}
<p>${statusOf(row, now)}</p>
<ul>
${row.bankName ? `<li>Bank: ${escapeHtml(row.bankName)}</li>` : ""}
<li>Account name: ${escapeHtml(row.accountName)}</li>
</ul>
<h2>Check it</h2>
<ol>
<li>Open ${where} and check that the account is CrossDrive’s and the name is right.</li>
<li>Type the number from there, not from a message.</li>
</ol>
<form method="post" action="/admin/giving/${row.id}/verify">
<input type="hidden" name="version" value="${escapeHtml(version)}">
${field("number", "Number", 'required maxlength="40" autocomplete="off" inputmode="tel"', { value: typed, error: problem })}
<button>${isShown(row, now) ? "I checked it, keep it in the app" : "I checked it, show it in the app"}</button>
</form>
${
  row.status === "hidden"
    ? ""
    : `<h2>Something wrong?</h2>
<form method="post" action="/admin/giving/${row.id}/hide">
<button class="quiet">Hide it now</button>
${row.status === "verified" ? `<p class="hint">${row.kind === "gcash" ? "People can’t give to a ministry until a GCash number is in the app again." : "People can still give by GCash."}</p>` : ""}
</form>`
}`,
  );
}

type Log = typeof givingChannelAudit.$inferSelect;
/** A row as the database trigger wrote it. */
type Logged = { kind: Channel["kind"]; number: string; account_name: string; bank_name: string | null; status: Channel["status"] } | null;

function whatHappened({ action }: Log, before: Logged, after: Logged) {
  if (action === "insert") return "Added";
  if (action === "delete" || !after) return "Deleted";
  if (before && (["kind", "number", "account_name", "bank_name"] as const).some((key) => before[key] !== after[key])) return "Details changed";
  if (after.status === "verified") return before?.status === "verified" ? "Checked again" : "Verified";
  return after.status === "hidden" ? "Hidden" : "Waiting for a check";
}

export function givingHistoryPage(entries: { log: Log; by: string | null }[], hasOlder: boolean) {
  return page(
    "History of changes",
    `<p><a href="/admin/giving">GCash and bank account</a></p>
${entries.length ? "" : "<p>No changes yet.</p>"}
<ul>${entries
      .map(({ log, by }) => {
        const [before, after] = [log.before as Logged, log.after as Logged];
        const row = after ?? before;
        const who = by ?? (log.actor.startsWith("admin:") ? "A former admin" : "Outside these pages");
        return `<li><strong>${whatHappened(log, before, after)}</strong>: ${escapeHtml([row?.bank_name ?? "GCash", row?.number, row?.account_name].filter(Boolean).join(", "))}
<p class="hint">${escapeHtml(who)} · ${time.format(log.at)}</p></li>`;
      })
      .join("")}</ul>
${hasOlder ? `<p><a href="/admin/giving/history?before=${entries.at(-1)?.log.id}">Older changes</a></p>` : ""}`,
  );
}
