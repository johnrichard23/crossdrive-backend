import { escapeHtml, page } from "../auth/pages.ts";
import type { registration, registrationDetails } from "../db/schema.ts";
import { day } from "./contentPages.ts";
import { control } from "./pages.ts";

type Row = typeof registration.$inferSelect;
type Trip = { id: string; kind: string; title: string; feeMinor: number | null; capacity: number | null };

const listPath = (tripId: string) => `/admin/events/${encodeURIComponent(tripId)}/people`;
const personPath = (tripId: string, id: string) => `${listPath(tripId)}/${encodeURIComponent(id)}`;
const time = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila" });
const pesos = (minor: number) => `₱${(minor / 100).toLocaleString("en")}`;

const hasPlace = (row: Row) => row.status === "pending" || row.status === "going";
const isToCheck = (row: Row, trip: Trip) => !!trip.feeMinor && hasPlace(row) && !row.paid && !!row.paymentSentAt;
const teamName = (trip: Trip, team: string | null) => (trip.kind === "trip" ? (team ?? "Wherever needed") : undefined);

const groups: { title: string; has: (row: Row, trip: Trip) => boolean }[] = [
  { title: "Receipts to check", has: isToCheck },
  { title: "Waiting for a coordinator", has: (row, trip) => row.status === "pending" && !isToCheck(row, trip) },
  { title: "Going", has: (row, trip) => row.status === "going" && !isToCheck(row, trip) },
  { title: "Waiting list", has: (row) => row.status === "waitlisted" },
  { title: "Cancelled", has: (row) => row.status === "cancelled" },
];

export function peoplePage(trip: Trip, people: { row: Row; name: string; team: string | null }[]) {
  const taken = people.filter(({ row }) => hasPlace(row)).length;
  const places = trip.capacity === null ? `${taken} ${taken === 1 ? "place" : "places"} taken` : `${taken} of ${trip.capacity} places taken`;
  return page(
    "People",
    `<p><a href="/admin/events/${encodeURIComponent(trip.id)}">${escapeHtml(trip.title)}</a></p>
${people.length ? `<p><strong>${places}.</strong></p>` : "<p>Nobody has registered yet.</p>"}
${groups
  .map(({ title, has }) => {
    const here = people.filter(({ row }) => has(row, trip));
    if (!here.length) return "";
    return `<h2>${title} (${here.length})</h2>
<ul>${here
      .map(({ row, name, team }) => {
        const notes = [teamName(trip, team), trip.feeMinor && row.status !== "waitlisted" && (row.paid ? "Paid" : "Not paid yet"), row.reference];
        return `<li><a href="${personPath(trip.id, row.id)}">${escapeHtml(name)}</a><p class="hint">${escapeHtml(notes.filter(Boolean).join(" · "))}</p></li>`;
      })
      .join("")}</ul>`;
  })
  .join("\n")}`,
  );
}

const statuses = { pending: "Waiting for a coordinator", going: "Going", waitlisted: "On the waiting list", cancelled: "Cancelled" };

const notices: Record<string, string> = {
  paid: "Marked as paid. They’re going.",
  going: "Place confirmed. They’re going.",
  undone: "Put back to waiting.",
  cancelled: "Cancelled.",
  placed: "They have a place now.",
};

const phoneLink = (phone: string) => `<a href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a>`;

export function personPage({
  trip,
  person,
  done = "",
  problem,
  note = "",
  noteError,
}: {
  trip: Trip;
  person: { row: Row; version: string; name: string; team: string | null; phone: string | null; messenger: string | null; receiptType: string | null; receiptAt: Date | null };
  done?: string | undefined;
  problem?: string;
  note?: string;
  noteError?: string | undefined;
}) {
  const { row, version, name, team, phone, messenger, receiptType, receiptAt } = person;
  const path = personPath(trip.id, row.id);
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  const fee = trip.feeMinor;
  const hidden = `<input type="hidden" name="version" value="${escapeHtml(version)}">`;
  const button = (action: string, label: string, quiet = false) => `<button name="action" value="${action}"${quiet ? ' class="quiet"' : ""}>${label}</button>`;
  const isConfirmed = row.status === "going" || row.paid;

  const buttons = hasPlace(row)
    ? [
        fee && !row.paid ? button("paid", "Payment received, they’re going") : "",
        row.status === "pending" ? button("going", fee ? "Confirm before they pay" : "Confirm their place", !!fee) : "",
        isConfirmed ? `${button("undo", "Put back to waiting", true)}\n<p class="hint">For a mistake. They keep their place${fee ? ", and the app says not paid yet" : ""}.</p>` : "",
      ]
    : [button("place", row.status === "cancelled" ? "Give their place back" : "Give them a place")];

  return page(
    escapeHtml(name),
    `<p><a href="${listPath(trip.id)}">People on ${escapeHtml(trip.title)}</a></p>
${notice ? `<p role="status"><strong>${notice}</strong> The app shows it now but doesn’t send a message, so text them.</p>` : ""}
${problem ? `<p class="error" role="alert">${problem}</p>` : ""}
<p><strong>${statuses[row.status]}</strong></p>
${row.status === "cancelled" && row.cancelNote ? `<p>They see: ${escapeHtml(row.cancelNote)}</p>` : ""}
${row.status === "cancelled" && row.paid ? "<p><strong>They had paid.</strong> Send the fee back if you haven’t yet.</p>" : ""}
<ul>
${[
  phone && `Mobile: ${phoneLink(phone)}`,
  messenger && `Messenger: ${escapeHtml(messenger)}`,
  teamName(trip, team) && `Team: ${escapeHtml(teamName(trip, team) ?? "")}`,
  `Registered: ${day.format(row.createdAt)}`,
  fee && `Fee: ${pesos(fee)}, ${row.paid ? "paid" : "not paid yet"}`,
  fee && `Payment code: ${escapeHtml(row.reference)}`,
]
  .filter(Boolean)
  .map((each) => `<li>${each}</li>`)
  .join("\n")}
</ul>
${
  receiptType && receiptAt
    ? `<h2>Receipt</h2>
<p class="hint">Sent ${time.format(receiptAt)}. Check the amount and the payment code, and that the money arrived.</p>
${receiptType === "application/pdf" ? `<p><a href="${path}/receipt" target="_blank" rel="noopener">Open the receipt (PDF)</a></p>` : `<a href="${path}/receipt" target="_blank" rel="noopener"><img src="${path}/receipt" alt="Receipt from ${escapeHtml(name)}. Opens larger."></a>`}`
    : ""
}
<form method="post" action="${path}">
${hidden}
${buttons.filter(Boolean).join("\n")}
</form>
${
  row.status === "cancelled"
    ? ""
    : `<details${note || noteError ? " open" : ""}><summary>Cancel their registration</summary>
<form method="post" action="${path}">
${hidden}
${control("note", "Why", { hint: `They see this in the app.${row.paid ? " They paid, so say how the fee comes back." : ""}`, error: noteError }, (shared) => `<textarea ${shared} maxlength="300" rows="3" required>\n${escapeHtml(note)}</textarea>`)}
${button("cancel", "Cancel their registration", true)}
</form></details>`
}
<h2>Emergency contact and health notes</h2>
<p class="hint">Open these only when you need them. Your name and the time are recorded.</p>
<form method="post" action="${path}/details"><button class="quiet">Open them</button></form>`,
  );
}

export function detailsPage({
  tripId,
  personId,
  name,
  details,
  openings,
}: {
  tripId: string;
  personId: string;
  name: string;
  details: typeof registrationDetails.$inferSelect | undefined;
  openings: { at: Date; by: string | null }[];
}) {
  return page(
    "Emergency contact and health notes",
    `<p><a href="${personPath(tripId, personId)}">${escapeHtml(name)}</a></p>
${
  details
    ? `<h2>Emergency contact</h2>
<p>${escapeHtml(details.emergencyName)}<br>${phoneLink(details.emergencyPhone)}</p>
<h2>Health and other notes</h2>
<p>${details.notes ? escapeHtml(details.notes).replaceAll("\n", "<br>") : "None."}</p>`
    : "<p>They didn’t give any.</p>"
}
<h2>Who opened this</h2>
<ul>${openings.map((each) => `<li>${escapeHtml(each.by ?? "A former admin")}<p class="hint">${time.format(each.at)}</p></li>`).join("")}</ul>`,
  );
}
