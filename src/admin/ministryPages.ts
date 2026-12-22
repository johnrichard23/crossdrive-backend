import { escapeHtml, page } from "../auth/pages.ts";
import { day, type Editor, editorPage, type Errors, fieldsOf, type Values } from "./contentPages.ts";

/** Named as the app's section headings. */
export const ministryKinds = [
  { id: "bibleStudy", title: "Bible studies" },
  { id: "school", title: "Send a kid to school" },
  { id: "skill", title: "Teach a skill" },
];

export function ministryPage(editor: Omit<Editor, "events">) {
  const { line, area, pick } = fieldsOf(editor);
  const path = `/admin/ministries/${encodeURIComponent(editor.id ?? "")}`;
  const digits = 'inputmode="numeric"';
  return editorPage(
    "ministries",
    editor.id ? "Edit ministry" : "New ministry",
    editor,
    [
      editor.id
        ? `<p><a href="${path}/news">News</a></p><p><a href="${path}/prayers">Prayer points</a></p><p><a href="${path}/photos">Photos</a></p><p class="hint">Save what you typed first.</p>`
        : `<p class="hint">Save a draft first, then add news, prayer points and photos.</p>`,
      pick("kind", "Section in the app", ministryKinds),
      line("name", "Name", 60, "For a Bible study, the community, such as Gatbo.", "required"),
      line("schedule", "How often (optional)", 60, "Such as Every week."),
      line("place", "Place (optional)", 100, "Such as Bacon, Sorsogon City."),
      line("partner", "Partner (optional)", 60, "Who teaches a skill with CrossDrive. Only “Teach a skill” shows it."),
      area("summary", "About (optional)", 500, 4),
      line("position", "Order in the list", 3, "Lower numbers come first.", `required ${digits}`),
      "<h2>School fund</h2>",
      `<p class="hint">Only for “Send a kid to school”. The app then shows the fund instead of news, prayer points and photos, apart from the cover. Count real gifts here: what people promise in the app doesn’t change these numbers.</p>`,
      line("kidsPaid", "Kids paid for (optional)", 9, undefined, digits),
      line("kidsGoal", "Kids you aim for (optional)", 9, undefined, digits),
      line("raised", "Given so far this school year, in pesos (optional)", 20, undefined, digits),
      line("goal", "Goal this school year, in pesos (optional)", 20, undefined, digits),
      area("costs", "What one kid needs for one month (optional)", 1000, 4, "One on each line, with a colon before the pesos, such as School fees: 450."),
      "<h2>What’s needed</h2>",
      `<p class="hint">One thing people can give to, such as Bibles for new believers.</p>`,
      line("needTitle", "What it is (optional)", 100),
      line("needRaised", "Given so far, in pesos (optional)", 20, undefined, digits),
      line("needGoal", "Goal in pesos (optional)", 20, undefined, digits),
    ].join("\n"),
  );
}

const postNames = {
  news: { title: "News", add: "Write news", edit: "Edit news", label: "News", empty: "No news yet.", hint: "The app shows the newest 20, each with the day you posted it." },
  prayers: {
    title: "Prayer points",
    add: "Write a prayer point",
    edit: "Edit prayer point",
    label: "Prayer point",
    empty: "No prayer points yet.",
    hint: "The app shows only the newest. Write a new one to replace it.",
  },
};
export type PostKind = keyof typeof postNames;
type Ministry = { id: string; name: string; isLive: boolean; showsFund: boolean };

const notices: Record<string, string> = { saved: "Saved.", deleted: "Deleted." };

const whereItShows = ({ isLive, showsFund }: Ministry) =>
  `${showsFund ? `<p class="error">The app shows only its fund for this ministry, so nobody sees what you post here.</p>` : ""}
${isLive ? "" : `<p class="hint">This ministry is a draft. What you post shows once you publish it.</p>`}`;

export function postListPage({
  ministry,
  kind,
  posts,
  done = "",
}: {
  ministry: Ministry;
  kind: PostKind;
  posts: { id: string; body: string; postedAt: Date; prayed?: number }[];
  done?: string | undefined;
}) {
  const names = postNames[kind];
  const path = `/admin/ministries/${encodeURIComponent(ministry.id)}`;
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  const isShown = ministry.isLive && !ministry.showsFund;
  return page(
    names.title,
    `<p><a href="${path}">${escapeHtml(ministry.name)}</a></p>
${notice ? `<p role="status"><strong>${notice}</strong></p>` : ""}
${whereItShows(ministry)}
<p class="hint">${names.hint}</p>
<p><a href="${path}/${kind}/new">${names.add}</a></p>
${posts.length ? "" : `<p>${names.empty}</p>`}
<ul>${posts
      .map((post, at) => {
        const notes = [
          day.format(post.postedAt),
          post.prayed !== undefined && `Prayed ${post.prayed === 1 ? "once" : `${post.prayed} times`}`,
          kind === "prayers" && at === 0 && isShown && "The app shows this one",
        ];
        const short = post.body.length > 100 ? `${post.body.slice(0, 100)}…` : post.body;
        return `<li><a href="${path}/${kind}/${encodeURIComponent(post.id)}">${escapeHtml(short)}</a><p class="hint">${notes.filter(Boolean).join(" · ")}</p></li>`;
      })
      .join("")}</ul>`,
  );
}

export function postPage(editor: {
  ministry: Ministry;
  kind: PostKind;
  id?: string | undefined;
  newId?: string;
  version?: string | undefined;
  values?: Values;
  errors?: Errors;
  changed?: boolean;
}) {
  const { ministry, kind, id, newId = crypto.randomUUID(), version = "", errors = {}, changed } = editor;
  const names = postNames[kind];
  const list = `/admin/ministries/${encodeURIComponent(ministry.id)}/${kind}`;
  const path = `${list}/${encodeURIComponent(id ?? "new")}`;
  const hint =
    kind === "prayers"
      ? id && "Correct it here. It keeps its “I prayed” count, so write a new one for a new prayer."
      : "Leave out the names of children and of anyone who didn’t agree.";
  return page(
    id ? names.edit : names.add,
    `<p><a href="${list}">${names.title} for ${escapeHtml(ministry.name)}</a></p>
${Object.keys(errors).length ? `<p class="error">Not saved. Fix the field marked below.</p>` : ""}
${
  changed
    ? `<p class="error" role="alert">Someone changed this after you opened it.</p>
<p>What you typed is below, not saved yet. <a href="${path}" target="_blank" rel="noopener">See their version in a new tab</a>. Saving here replaces it.</p>`
    : ""
}
${whereItShows(ministry)}
<form method="post" action="${path}">
${id ? `<input type="hidden" name="version" value="${escapeHtml(version)}">` : `<input type="hidden" name="newId" value="${escapeHtml(newId)}">`}
${fieldsOf(editor).area("body", names.label, 1000, 6, hint || undefined, "required")}
<button>${id ? "Save changes" : "Post"}</button>
</form>
${
  id
    ? `<details><summary>Delete this</summary>
<form method="post" action="${path}/delete">
<p>This can’t be undone.${kind === "prayers" ? " Its “I prayed” count goes too, and the app shows the one before it." : ""}</p>
<button class="quiet">Delete for good</button>
</form></details>`
    : ""
}`,
  );
}
