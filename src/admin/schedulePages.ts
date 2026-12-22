import { escapeHtml, page } from "../auth/pages.ts";
import { type Errors, fieldsOf, type Values } from "./contentPages.ts";

type Trip = { id: string; title: string };
const pathOf = (trip: Trip) => `/admin/events/${encodeURIComponent(trip.id)}`;

const time = new Intl.DateTimeFormat("en", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" });

const notices: Record<string, string> = {
  saved: "Saved.",
  deleted: "Deleted.",
  shown: "People who are going can see the schedule now.",
  hidden: "Hidden. The app says the schedule isn’t ready yet.",
};

export function schedulePage({
  trip,
  shown,
  items,
  done = "",
  error,
}: {
  trip: Trip;
  shown: boolean;
  items: { id: string; title: string; startsAt: Date; team: string | null; isOutside: boolean }[];
  done?: string | undefined;
  error?: string;
}) {
  const path = `${pathOf(trip)}/schedule`;
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  return page(
    "Schedule",
    `<p><a href="${pathOf(trip)}">${escapeHtml(trip.title)}</a></p>
${notice ? `<p role="status"><strong>${notice}</strong></p>` : ""}
${error ? `<p class="error" role="alert">${error}</p>` : ""}
<p class="hint">${shown ? "People who are going see this in My Trips, and each change shows there right away. The app doesn’t send a message." : "Not in the app yet."}</p>
<p><a href="${path}/new">Add a part</a></p>
${items.length ? "" : "<p>No parts yet.</p>"}
<ul>${items
      .map(
        (item) => `<li><a href="${path}/${encodeURIComponent(item.id)}">${escapeHtml(item.title)}</a>
<p class="hint">${escapeHtml([time.format(item.startsAt), item.team && `Only ${item.team}`].filter(Boolean).join(" · "))}</p>
${item.isOutside ? `<p class="error">Outside the trip’s dates</p>` : ""}</li>`,
      )
      .join("")}</ul>
<form method="post" action="${path}">
${shown ? `<button name="action" value="hide" class="quiet">Hide the schedule</button>` : `<button name="action" value="publish">Show it to people who are going</button>`}
</form>`,
  );
}

export function schedulePartPage(editor: {
  trip: Trip;
  teams: { id: string; name: string }[];
  id?: string | undefined;
  newId?: string;
  version?: string | undefined;
  values: Values;
  errors?: Errors;
  changed?: boolean;
}) {
  const { trip, teams, id, newId = crypto.randomUUID(), version = "", errors = {}, changed } = editor;
  const { line, area, pick } = fieldsOf(editor);
  const list = `${pathOf(trip)}/schedule`;
  const path = `${list}/${encodeURIComponent(id ?? "new")}`;
  return page(
    id ? "Edit part" : "New part",
    `<p><a href="${list}">Schedule for ${escapeHtml(trip.title)}</a></p>
${Object.keys(errors).length ? `<p class="error">Not saved. Fix the fields marked below.</p>` : ""}
${
  changed
    ? `<p class="error" role="alert">Someone changed this after you opened it.</p>
<p>What you typed is below, not saved yet. <a href="${path}" target="_blank" rel="noopener">See their version in a new tab</a>. Saving here replaces it.</p>`
    : ""
}
<form method="post" action="${path}">
${id ? `<input type="hidden" name="version" value="${escapeHtml(version)}">` : `<input type="hidden" name="newId" value="${escapeHtml(newId)}">`}
${[
  line("title", "Title", 100, "Such as Boat to Bagatao Island.", "required"),
  line("startsAt", "Starts", 16, "Philippine time.", 'type="datetime-local" required'),
  line("endsAt", "Ends (optional)", 16, undefined, 'type="datetime-local"'),
  pick("teamId", "Who it’s for", [{ id: "", title: "Everyone" }, ...teams.map((team) => ({ id: team.id, title: `Only ${team.name}` }))]),
  line("place", "Place (optional)", 100),
  line("map", "Map point (optional)", 60, "In Google Maps, press and hold the place, then copy the two numbers, such as 12.8301, 123.8202."),
  area("summary", "What happens (optional)", 1000, 4),
  line("bring", "What to bring (optional)", 200),
  line("askName", "Who to ask (optional)", 100),
  line("askPhone", "Their mobile number (optional)", 20, undefined, 'inputmode="tel"'),
].join("\n")}
<button>Save</button>
</form>
${
  id
    ? `<details><summary>Delete this part</summary>
<form method="post" action="${path}/delete">
<p>This can’t be undone.</p>
<button class="quiet">Delete for good</button>
</form></details>`
    : ""
}`,
  );
}
