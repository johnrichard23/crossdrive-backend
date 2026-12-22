import { and, asc, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { photo, story, user } from "../db/schema.ts";
import { isPhoto, maxPhotoBytes, photoSizes } from "../stories/photos.ts";
import { missingPage } from "./contentPages.ts";
import { photosPage } from "./photoPages.ts";

const maxPhotos = 20;

const photoForm = z.object({
  caption: z.string().trim().max(200, "Use 200 characters or fewer.").default(""),
  people: z.enum(["agreed", "none"], "Say who is in the photo."),
  consentFrom: z.string().trim().max(200, "Use 200 characters or fewer.").default(""),
});

/**
 * `/admin/stories/{id}/photos`: add and delete a story's photos. Behind the
 * same guard as the stories. No photo is kept without an answer about consent.
 */
export function photoAdminRoutes(db: Db) {
  const routes = new Hono<{ Variables: { adminId: string } }>();
  // This page shows pictures, our own only.
  const headers = { ...pageHeaders, "Content-Security-Policy": `${pageHeaders["Content-Security-Policy"]}; img-src 'self'` };

  async function show(c: Context, id: string, status: 200 | 400 = 200, more: { values?: Record<string, string>; errors?: Record<string, string>; newId?: string } = {}) {
    const [row] = await db.select().from(story).where(eq(story.id, id));
    if (!row) return c.html(missingPage(), 404, headers);
    const records = await db
      .select({ id: photo.id, consentFrom: photo.consentFrom, addedAt: photo.addedAt, addedBy: user.name })
      .from(photo)
      .leftJoin(user, eq(user.id, photo.addedBy))
      .where(eq(photo.storyId, id))
      .orderBy(asc(photo.addedAt));
    const captions = new Map(row.media.map((item) => [item.id, item.caption]));
    const photos = records.map((record) => ({ ...record, caption: captions.get(record.id) }));
    const live = !!row.publishedAt && row.publishedAt <= new Date();
    return c.html(photosPage({ story: row, live, photos, done: c.req.query("done"), ...more }), status, headers);
  }

  routes.get("/:id/photos", (c) => show(c, c.req.param("id")));

  routes.post("/:id/photos", async (c) => {
    const storyId = c.req.param("id");
    const { photo: file, ...form } = await c.req.parseBody();
    // The page picks the id, so tapping twice adds one photo.
    const id = z.uuid().safeParse(form.newId).data ?? crypto.randomUUID();
    const parsed = photoForm.safeParse(form);
    const errors: Record<string, string> = {};
    for (const issue of parsed.error?.issues ?? []) errors[String(issue.path[0])] ??= issue.message;
    if (form.people === "agreed" && !String(form.consentFrom ?? "").trim()) errors.consentFrom = "Write who agreed.";
    // Dropping the name would lose the record of a family's yes.
    if (form.people === "none" && String(form.consentFrom ?? "").trim()) errors.people = "You said nobody can be recognized, but wrote who agreed. Change one of them.";

    const bytes = file instanceof File ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array();
    if (!bytes.length) errors.photo = "Choose a photo.";
    else if (bytes.length > maxPhotoBytes) errors.photo = "Choose a photo smaller than 20 MB.";
    else if (!isPhoto(bytes)) errors.photo = "Choose a JPEG or PNG photo.";
    const sizes = Object.keys(errors).length ? { problem: "Choose the photo again." } : await photoSizes(bytes);
    if ("problem" in sizes) errors.photo ??= sizes.problem;

    const added =
      parsed.success && !("problem" in sizes) && !Object.keys(errors).length
        ? await db.transaction(async (tx) => {
            // Locked, so two photos sent at the same moment both land in the list.
            const [row] = await tx.select({ media: story.media }).from(story).where(eq(story.id, storyId)).for("update");
            if (!row) return "missing";
            if (row.media.some((item) => item.id === id)) return "added";
            if (row.media.length >= maxPhotos) return "full";
            const { caption, people, consentFrom } = parsed.data;
            await tx.insert(photo).values({ ...sizes, id, storyId, consentFrom: people === "agreed" ? consentFrom : null, addedBy: c.get("adminId"), addedAt: new Date() });
            await tx
              .update(story)
              .set({ media: [...row.media, { id, kind: "photo", url: `photo:${id}`, ...(caption && { caption }), hasConsent: true }] })
              .where(eq(story.id, storyId));
            return "added";
          })
        : undefined;
    if (added === "added") return c.redirect(`/admin/stories/${encodeURIComponent(storyId)}/photos?done=added`, 303);
    if (added === "full") errors.photo = `A story holds ${maxPhotos} photos. Delete one first.`;
    const values = Object.fromEntries(Object.entries(form).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    return show(c, storyId, 400, { values, errors, newId: id });
  });

  routes.get("/:id/photos/:photoId", async (c) => {
    const [row] = await db
      .select({ data: photo.small })
      .from(photo)
      .where(and(eq(photo.id, c.req.param("photoId")), eq(photo.storyId, c.req.param("id"))));
    if (!row) return c.html(missingPage(), 404, headers);
    return c.body(new Uint8Array(row.data), 200, { ...headers, "Content-Type": "image/jpeg" });
  });

  // A family can change its mind: the photo and its record are gone for good.
  routes.post("/:id/photos/:photoId/delete", async (c) => {
    const { id, photoId } = c.req.param();
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ media: story.media }).from(story).where(eq(story.id, id)).for("update");
      const deleted = await tx.delete(photo).where(and(eq(photo.id, photoId), eq(photo.storyId, id))).returning({ id: photo.id });
      if (row && deleted.length) await tx.update(story).set({ media: row.media.filter((item) => item.id !== photoId) }).where(eq(story.id, id));
    });
    return c.redirect(`/admin/stories/${encodeURIComponent(id)}/photos?done=deleted`, 303);
  });

  return routes;
}
