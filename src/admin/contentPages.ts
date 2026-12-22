import { escapeHtml, page } from "../auth/pages.ts";
import { control, field } from "./pages.ts";

export type Values = Record<string, string>;
export type Errors = Record<string, string>;
type Choice = { id: string; title: string };
export type Editor = {
  id?: string | undefined;
  /** The stored row this page was drawn from. */
  version?: string | undefined;
  /** The id a new item gets when it's saved. */
  newId?: string;
  at?: Date | null | undefined;
  values?: Values;
  errors?: Errors;
  events: Choice[];
  done?: string | undefined;
  /** Someone else saved first. */
  changed?: boolean;
};

export const day = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "Asia/Manila" });

function status(at: Date | null | undefined) {
  if (!at) return "Draft, not in the app";
  return `${at <= new Date() ? "In the app since" : "Shows from"} ${day.format(at)}`;
}

const notices: Record<string, string> = {
  saved: "Saved.",
  published: "Published. It’s in the app now.",
  "taken-down": "Taken down. The app no longer shows it, and it’s a draft again.",
};

const names = {
  stories: { title: "Stories", add: "Write a story", empty: "No stories yet." },
  events: { title: "Trips and camps", add: "Add a trip or camp", empty: "No trips or camps yet." },
  ministries: { title: "Ministries", add: "Add a ministry", empty: "No ministries yet." },
  prayers: { title: "Prayer items", add: "Write a prayer", empty: "No prayer items yet." },
};

export const contentListPage = (
  kind: keyof typeof names,
  rows: { id: string; title: string; at: Date | null; team?: string | null; todayOn?: string | null; note?: string }[],
) =>
  page(
    names[kind].title,
    `<p><a href="/admin">Admin home</a></p>
<p><a href="/admin/${kind}/new">${names[kind].add}</a></p>
${rows.length ? "" : `<p>${names[kind].empty}</p>`}
<ul>${rows
      .map((row) => {
        const short = row.title.length > 100 ? `${row.title.slice(0, 100)}…` : row.title;
        const notes = [status(row.at), row.note, row.team && `Only the ${row.team} team`, row.todayOn && `Prayer for ${day.format(new Date(row.todayOn))}`];
        return `<li><a href="/admin/${kind}/${encodeURIComponent(row.id)}">${escapeHtml(short)}</a><p class="hint">${escapeHtml(notes.filter(Boolean).join(" · "))}</p></li>`;
      })
      .join("")}</ul>`,
  );

export const missingPage = () => page("Not found", `<p>It isn’t here. <a href="/admin">Go to the admin home</a></p>`);

export function editorPage(kind: keyof typeof names, title: string, { id, version = "", newId = crypto.randomUUID(), at, errors = {}, done = "", changed }: Omit<Editor, "events">, fields: string) {
  const live = !!at && at <= new Date();
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  return page(
    title,
    `<p><a href="/admin/${kind}">${names[kind].title}</a></p>
${notice ? `<p role="status"><strong>${notice}</strong></p>` : ""}
${Object.keys(errors).length ? `<p class="error">Not saved. Fix the fields marked below.</p>` : ""}
${
  changed
    ? `<p class="error" role="alert">Someone changed this after you opened it.</p>
<p>What you typed is below, not saved yet. <a href="/admin/${kind}/${encodeURIComponent(id ?? "")}" target="_blank" rel="noopener">See their version in a new tab</a>. Saving here replaces it.</p>`
    : ""
}
<p class="hint">${status(at)}</p>
${kind === "stories" ? (id ? `<p><a href="/admin/stories/${encodeURIComponent(id)}/photos">Photos</a></p><p class="hint">Save what you typed first.</p>` : `<p class="hint">Save a draft first, then add photos.</p>`) : ""}
<form method="post" action="/admin/${kind}/${encodeURIComponent(id ?? "new")}">
${id ? `<input type="hidden" name="version" value="${escapeHtml(version)}">` : `<input type="hidden" name="newId" value="${escapeHtml(newId)}">`}
${fields}
${
  live
    ? `<button name="action" value="save">Save changes</button>
<button name="action" value="take-down" class="quiet" formnovalidate>Take down</button>
<p class="hint">Taking it down doesn’t save changes you typed above.</p>`
    : `<button name="action" value="save" class="quiet">Save draft</button>
<button name="action" value="publish">Publish</button>`
}
</form>`,
  );
}

/** One field's `control`, filled with its value and error. */
export function fieldsOf({ values = {}, errors = {} }: Pick<Editor, "values" | "errors">) {
  const about = (name: string, hint?: string) => ({ ...(hint && { hint }), error: errors[name] });
  return {
    line: (name: string, label: string, max: number, hint?: string, attributes = "") =>
      field(name, label, `maxlength="${max}" ${attributes}`, { ...about(name, hint), value: values[name] ?? "" }),
    area: (name: string, label: string, max: number, rows: number, hint?: string, attributes = "") =>
      // HTML drops the first line break inside a textarea.
      control(name, label, about(name, hint), (shared) => `<textarea ${shared} maxlength="${max}" rows="${rows}" ${attributes}>\n${escapeHtml(values[name] ?? "")}</textarea>`),
    pick: (name: string, label: string, options: Choice[], hint?: string) =>
      control(
        name,
        label,
        about(name, hint),
        (shared) =>
          `<select ${shared}>${options
            .map((option) => `<option value="${escapeHtml(option.id)}"${option.id === (values[name] ?? "") ? " selected" : ""}>${escapeHtml(option.title)}</option>`)
            .join("")}</select>`,
      ),
  };
}

const storyKinds = [
  { id: "trip", title: "Trip" },
  { id: "camp", title: "Camp" },
  { id: "conference", title: "Conference" },
];

export function storyPage(editor: Editor) {
  const { line, area, pick } = fieldsOf(editor);
  return editorPage(
    "stories",
    editor.id ? "Edit story" : "New story",
    editor,
    [
      pick("kind", "Kind", storyKinds),
      line("title", "Title", 100, undefined, "required"),
      line("summary", "Summary (optional)", 200, "The line under the title in the list."),
      line("byline", "Written by (optional)", 100),
      area("body", "Story", 20_000, 14, "Leave an empty line between paragraphs."),
      area("quote", "Quote (optional)", 300, 3, "The home screen shows this. Without one it shows the title."),
      line("quoteCaption", "Who said it (optional)", 100),
      line("filmCredit", "Film made by (optional)", 100),
      pick("eventId", "Trip or camp it’s about", [{ id: "", title: "None" }, ...editor.events], "People who went see “Read the story” in My Trips."),
    ].join("\n"),
  );
}

export function prayerPage(editor: Editor) {
  const { line, area, pick } = fieldsOf(editor);
  const live = !!editor.at && editor.at <= new Date();
  const audience = [{ id: "", title: "Everyone" }, ...editor.events.map((each) => ({ id: each.id, title: `Only the ${each.title} team` }))];
  const current = audience.find((each) => each.id === (editor.values?.eventId ?? ""));
  return editorPage(
    "prayers",
    editor.id ? "Edit prayer" : "New prayer",
    editor,
    [
      area("body", "Prayer", 1000, 6, undefined, "required"),
      line("tag", "Label (optional)", 40, "A few words, such as “School fund”."),
      live
        ? `<p><strong>Who sees it:</strong> ${escapeHtml(current?.title ?? "Everyone")}. To change this, take it down first.</p>`
        : pick("eventId", "Who sees it", audience, "A team is everyone marked as going."),
      line("todayOn", "Prayer for the day (optional)", 10, "Shows at the top of the Pray tab on this day. Publish it too.", 'type="date"'),
    ].join("\n"),
  );
}
