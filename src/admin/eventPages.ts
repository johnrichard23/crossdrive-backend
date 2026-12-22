import { escapeHtml } from "../auth/pages.ts";
import { type Editor, editorPage, fieldsOf } from "./contentPages.ts";

export const maxTeams = 12;

/** The pictures the app has for a team (`EventIcon`). Any other shows people. */
export const teamIcons = [
  { id: "", title: "People" },
  { id: "kids", title: "Bible, for kids’ camp" },
  { id: "cooking", title: "Meal" },
  { id: "film", title: "Video" },
  { id: "health", title: "Health" },
  { id: "logistics", title: "Map pin" },
];

export const people = (count: number) => (count === 1 ? "1 person is registered" : `${count} people are registered`);

export function eventPage(editor: Omit<Editor, "events"> & { registered?: number; outside?: number }) {
  const { values = {}, errors = {}, registered = 0, outside = 0 } = editor;
  const { line, area, pick } = fieldsOf(editor);
  const tick = (name: string, label: string, checked = false) =>
    `${errors[name] ? `<p class="error" id="${name}-error" role="alert">${escapeHtml(errors[name])}</p>` : ""}
<label class="choice"><input type="checkbox" name="${name}" value="yes"${checked ? " checked" : ""}${errors[name] ? ` aria-invalid="true" aria-describedby="${name}-error" autofocus` : ""}> ${label}</label>`;
  const mapHint = "In Google Maps, press and hold the place, then copy the two numbers, such as 12.8301, 123.8202.";

  const isUsed = (row: number) => ["id", "name", "summary", "slots"].some((part) => values[`team${row}-${part}`]);
  const lastUsed = Array.from({ length: maxTeams }, (_, row) => row).findLast(isUsed) ?? -1;
  const teams = Array.from({ length: Math.min(lastUsed + 4, maxTeams) }, (_, row) => {
    const name = `team${row}`;
    return `<fieldset><legend>Team ${row + 1}</legend>
<input type="hidden" name="${name}-id" value="${escapeHtml(values[`${name}-id`] ?? "")}">
${line(`${name}-name`, "Name", 60)}
${line(`${name}-summary`, "What they do (optional)", 200)}
${pick(`${name}-icon`, "Picture", teamIcons)}
${line(`${name}-slots`, "Places (optional)", 9, undefined, 'inputmode="numeric"')}
</fieldset>`;
  });

  return editorPage(
    "events",
    editor.id ? "Edit trip or camp" : "New trip or camp",
    editor,
    [
      editor.id ? `<p><a href="/admin/events/${encodeURIComponent(editor.id)}/people">People</a></p><p><a href="/admin/events/${encodeURIComponent(editor.id)}/schedule">Schedule</a></p><p><a href="/admin/events/${encodeURIComponent(editor.id)}/photos">Photos</a></p><p class="hint">Save what you typed first.</p>` : `<p class="hint">Save a draft first, then add the schedule and photos.</p>`,
      outside ? `<p class="error">${outside === 1 ? "1 part is" : `${outside} parts are`} outside the trip’s dates. Open the schedule to move ${outside === 1 ? "it" : "them"}.</p>` : "",
      registered ? `<p><strong>${people(registered)}.</strong></p>` : "",
      pick("kind", "Kind", [{ id: "trip", title: "Trip" }, { id: "camp", title: "Camp" }]),
      line("title", "Title", 100, undefined, "required"),
      line("place", "Place (optional)", 100, "Such as Bagatao Island."),
      line("travelTime", "Travel time (optional)", 60, "Such as 1 hr by boat."),
      "<h2>Dates</h2>",
      line("startsAt", "Starts", 16, "All times are Philippine time.", 'type="datetime-local" required'),
      line("endsAt", "Ends", 16, undefined, 'type="datetime-local" required'),
      "<h2>Fee and places</h2>",
      line("fee", "Fee in pesos (optional)", 20, "Leave it empty if it’s free.", 'inputmode="numeric"'),
      line("payBy", "Pay by (optional)", 10, undefined, 'type="date"'),
      line("capacity", "Places (optional)", 9, "Leave it empty for no limit. When it’s full, people can join a waiting list.", 'inputmode="numeric"'),
      tick("closed", "Stop new registrations", values.closed === "yes"),
      "<h2>About</h2>",
      area("summary", "Why we go (optional)", 500, 3),
      area("background", "About the place (optional)", 5000, 8),
      line("people", "How many people live there (optional)", 11, undefined, 'inputmode="numeric"'),
      line("locationName", "Place on the map (optional)", 100),
      line("locationArea", "Town and province (optional)", 100, "Such as Magallanes, Sorsogon."),
      line("locationMap", "Map point (optional)", 60, mapHint),
      "<h2>What to know</h2>",
      area("covers", "The fee covers (optional)", 1000, 4, "One on each line. Boat, van, meals and stay get their own picture."),
      line("notCovered", "Not covered (optional)", 200),
      area("bringList", "What to bring (optional)", 2000, 6, "One on each line. People tick these off in My Trips."),
      "<h2>Meeting up</h2>",
      line("meetupTown", "Meeting town (optional)", 100, "Everyone sees this. Only people who are going see the rest."),
      line("meetupPoint", "Where to meet (optional)", 100, "Such as Magallanes port."),
      line("meetupAt", "When to meet (optional)", 16, undefined, 'type="datetime-local"'),
      line("meetupMap", "Meeting map point (optional)", 60, mapHint),
      line("leadName", "Trip lead (optional)", 100, "Everyone who registered sees the name."),
      line("leadPhone", "Lead’s mobile number (optional)", 20, "Only people who are going see it.", 'inputmode="tel"'),
      "<h2>Teams</h2>",
      `<p class="hint">For trips. People pick one when they register, or “Wherever I’m needed”. To remove a team, clear its name. Save to get more empty ones.</p>`,
      ...teams,
      registered
        ? `<h2>People who registered</h2>
<p class="hint">The app doesn’t send them a message. Tick this when you change the dates, the fee, the pay-by day, or where and when to meet, or take it down.</p>
${tick("told", "I’ll tell the people who registered")}`
        : "",
    ].join("\n"),
  );
}
