import { escapeHtml, page } from "../auth/pages.ts";
import { day, type Errors, type Values } from "./contentPages.ts";
import { field } from "./pages.ts";

type Photo = { id: string; caption?: string | undefined; consentFrom: string | null; addedAt: Date; addedBy: string | null };

export type PhotoOwner = { kind: "stories" | "events" | "ministries"; id: string; title: string };

const notices: Record<string, string> = { added: "Photo added.", deleted: "Photo deleted.", cover: "Cover changed." };

const words = {
  stories: { name: "story", hint: "The cover shows in the list and on Home." },
  events: { name: "trip or camp", hint: "The app shows only the cover." },
  ministries: { name: "ministry", hint: "The cover shows first. A Bible study’s card shows two more, and the ministry’s page shows them all. With a school fund, the app shows only the cover." },
};

export const photoTooLargePage = () =>
  page("That photo is too big", `<p>Choose a photo smaller than 20 MB. Go back to try again.</p>`);

export function photosPage({
  owner,
  live,
  photos,
  done = "",
  values = {},
  errors = {},
  newId = crypto.randomUUID(),
}: {
  owner: PhotoOwner;
  live: boolean;
  photos: Photo[];
  done?: string | undefined;
  values?: Values;
  errors?: Errors;
  newId?: string;
}) {
  const path = `/admin/${owner.kind}/${encodeURIComponent(owner.id)}`;
  const { name: what, hint } = words[owner.kind];
  // The app reads captions aloud or shows them, but has no place for a trip's.
  const hasCaptions = owner.kind !== "events";
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  const choice = (value: string, label: string) =>
    `<label class="choice"><input type="radio" name="people" value="${value}" required${values.people === value ? " checked" : ""}${errors.people ? ' aria-describedby="people-error"' : ""}> ${label}</label>`;
  return page(
    "Photos",
    `<p><a href="${path}">${escapeHtml(owner.title)}</a></p>
${notice ? `<p role="status"><strong>${notice}</strong></p>` : ""}
<p class="hint">${live ? `This ${what} is in the app, so a new photo shows there right away.` : `This ${what} is a draft. Its photos show in the app once you publish it.`}</p>
<p class="hint">${hint}</p>
${photos.length ? "" : "<p>No photos yet.</p>"}
<ul class="photos">${photos
      .map((each, at) => {
        const name = each.caption || (hasCaptions ? "Photo without a caption" : `Photo ${at + 1}`);
        const agreed = each.consentFrom ? `Agreed: ${each.consentFrom}` : "Nobody can be recognized in it";
        return `<li><img src="${path}/photos/${each.id}" alt="${escapeHtml(name)}">
<p>${escapeHtml(name)}</p>
${at ? `<form method="post" action="${path}/photos/${each.id}/cover"><button class="quiet">Make this the cover</button></form>` : "<p><strong>Cover</strong></p>"}
<p class="hint">${escapeHtml(`${agreed}. Added ${day.format(each.addedAt)} by ${each.addedBy ?? "a former admin"}.`)}</p>
<details><summary>Delete this photo</summary>
<form method="post" action="${path}/photos/${each.id}/delete">
<p>This can’t be undone. The app stops showing it.</p>
<button class="quiet">Delete for good</button>
</form></details></li>`;
      })
      .join("")}</ul>
<h2>Add a photo</h2>
${Object.keys(errors).length ? `<p class="error">Not added. Fix the fields marked below.</p>` : ""}
<form method="post" action="${path}/photos" enctype="multipart/form-data">
<input type="hidden" name="newId" value="${escapeHtml(newId)}">
${field("photo", "Photo", 'type="file" accept="image/jpeg,image/png" required', { hint: "JPEG or PNG, up to 20 MB. We remove the place and phone details saved inside it.", error: errors.photo })}
${hasCaptions ? field("caption", "Caption (optional)", 'maxlength="200"', { value: values.caption ?? "", error: errors.caption }) : ""}
<fieldset><legend>Who is in it?</legend>
${errors.people ? `<p class="error" id="people-error" role="alert">${errors.people}</p>` : ""}
${choice("agreed", "People, and they agreed to be in the app. For a child, a parent or guardian agreed.")}
${choice("none", "Nobody who can be recognized")}
</fieldset>
${field("consentFrom", "Who agreed", 'maxlength="200"', { hint: "Such as “Mother of the two girls”. Only admins see this. Leave it empty if nobody can be recognized.", value: values.consentFrom ?? "", error: errors.consentFrom })}
<button>Add photo</button>
</form>`,
  );
}
