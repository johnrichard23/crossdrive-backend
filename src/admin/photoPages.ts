import { escapeHtml, page } from "../auth/pages.ts";
import { day, type Errors, type Values } from "./contentPages.ts";
import { field } from "./pages.ts";

type Photo = { id: string; caption?: string | undefined; consentFrom: string | null; addedAt: Date; addedBy: string | null };

const notices: Record<string, string> = { added: "Photo added.", deleted: "Photo deleted." };

export const photoTooLargePage = () =>
  page("That photo is too big", `<p>Choose a photo smaller than 20 MB. Go back to try again.</p>`);

export function photosPage({
  story,
  live,
  photos,
  done = "",
  values = {},
  errors = {},
  newId = crypto.randomUUID(),
}: {
  story: { id: string; title: string };
  live: boolean;
  photos: Photo[];
  done?: string | undefined;
  values?: Values;
  errors?: Errors;
  newId?: string;
}) {
  const path = `/admin/stories/${encodeURIComponent(story.id)}`;
  const notice = Object.hasOwn(notices, done) ? notices[done] : undefined;
  const choice = (value: string, label: string) =>
    `<label class="choice"><input type="radio" name="people" value="${value}" required${values.people === value ? " checked" : ""}${errors.people ? ' aria-describedby="people-error"' : ""}> ${label}</label>`;
  return page(
    "Photos",
    `<p><a href="${path}">${escapeHtml(story.title)}</a></p>
${notice ? `<p role="status"><strong>${notice}</strong></p>` : ""}
<p class="hint">${live ? "This story is in the app, so a new photo shows there right away." : "This story is a draft. Its photos show in the app once you publish it."}</p>
${photos.length ? "" : "<p>No photos yet.</p>"}
<ul class="photos">${photos
      .map((each) => {
        const name = each.caption || "Photo without a caption";
        const agreed = each.consentFrom ? `Agreed: ${each.consentFrom}` : "Nobody can be recognized in it";
        return `<li><img src="${path}/photos/${each.id}" alt="${escapeHtml(name)}">
<p>${escapeHtml(name)}</p>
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
${field("caption", "Caption (optional)", 'maxlength="200"', { value: values.caption ?? "", error: errors.caption })}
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
