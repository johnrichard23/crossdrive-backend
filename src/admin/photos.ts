import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { type ConsentedPhoto, event, ministry, photo, story, type StoryMedia, user } from "../db/schema.ts";
import { isPhoto, maxPhotoBytes, photoSizes } from "../stories/photos.ts";
import { missingPage } from "./contentPages.ts";
import { photosPage, type PhotoOwner } from "./photoPages.ts";

const maxPhotos = 20;

const photoForm = z.object({
  caption: z.string().trim().max(200, "Use 200 characters or fewer.").default(""),
  people: z.enum(["agreed", "none"], "Say who is in the photo."),
  consentFrom: z.string().trim().max(200, "Use 200 characters or fewer.").default(""),
});

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Where each kind keeps its photos, in the order the app shows them. */
const owners = {
  stories: {
    column: "storyId",
    find: (from: Db | Tx, id: string) => from.select({ title: story.title, at: story.publishedAt, photos: story.media }).from(story).where(eq(story.id, id)),
    save: (tx: Tx, id: string, photos: ConsentedPhoto[]) => tx.update(story).set({ media: photos as StoryMedia[] }).where(eq(story.id, id)),
  },
  events: {
    column: "eventId",
    find: (from: Db | Tx, id: string) => from.select({ title: event.title, at: event.publishedAt, photos: event.photos }).from(event).where(eq(event.id, id)),
    save: (tx: Tx, id: string, photos: ConsentedPhoto[]) => tx.update(event).set({ photos }).where(eq(event.id, id)),
  },
  ministries: {
    column: "ministryId",
    find: (from: Db | Tx, id: string) => from.select({ title: ministry.name, at: ministry.publishedAt, photos: ministry.photos }).from(ministry).where(eq(ministry.id, id)),
    save: (tx: Tx, id: string, photos: ConsentedPhoto[]) => tx.update(ministry).set({ photos }).where(eq(ministry.id, id)),
  },
} as const;

const urlOf = (photoId: string) => `photo:${photoId}`;

/**
 * `/admin/{stories|events|ministries}/{id}/photos`: add and delete photos and
 * pick the cover. Behind the same guard as the rest of that kind. No photo is
 * kept without an answer about consent.
 */
export function photoAdminRoutes(db: Db, kind: PhotoOwner["kind"]) {
  const { column, find, save } = owners[kind];
  const thisPhoto = (ownerId: string, id: string) => and(eq(photo.id, id), eq(photo[column], ownerId));
  const pagePath = (id: string, done: string) => `/admin/${kind}/${encodeURIComponent(id)}/photos?done=${done}`;
  const routes = new Hono<{ Variables: { adminId: string } }>();
  // This page shows pictures, our own only.
  const headers = { ...pageHeaders, "Content-Security-Policy": `${pageHeaders["Content-Security-Policy"]}; img-src 'self'` };

  async function show(c: Context, id: string, status: 200 | 400 = 200, more: { values?: Record<string, string>; errors?: Record<string, string>; newId?: string } = {}) {
    const [row] = await find(db, id);
    if (!row) return c.html(missingPage(), 404, headers);
    const records = await db
      .select({ id: photo.id, consentFrom: photo.consentFrom, addedAt: photo.addedAt, addedBy: user.name })
      .from(photo)
      .leftJoin(user, eq(user.id, photo.addedBy))
      .where(eq(photo[column], id));
    const byUrl = new Map(records.map((record) => [urlOf(record.id), record]));
    // In the app's order, so the first one here is the cover.
    const photos = row.photos.flatMap((item) => {
      const record = byUrl.get(item.url);
      return record ? [{ ...record, caption: item.caption }] : [];
    });
    const live = !!row.at && row.at <= new Date();
    return c.html(photosPage({ owner: { kind, id, title: row.title }, live, photos, done: c.req.query("done"), ...more }), status, headers);
  }

  routes.get("/:id/photos", (c) => show(c, c.req.param("id")));

  routes.post("/:id/photos", async (c) => {
    const ownerId = c.req.param("id");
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
            const [row] = await find(tx, ownerId).for("update");
            if (!row) return "missing";
            if (row.photos.some((item) => item.url === urlOf(id))) return "added";
            if (row.photos.length >= maxPhotos) return "full";
            const { caption, people, consentFrom } = parsed.data;
            await tx.insert(photo).values({ ...sizes, id, [column]: ownerId, consentFrom: people === "agreed" ? consentFrom : null, addedBy: c.get("adminId"), addedAt: new Date() });
            const item = { ...(kind === "stories" && { id, kind: "photo" }), url: urlOf(id), ...(caption && { caption }), hasConsent: true };
            await save(tx, ownerId, [...row.photos, item]);
            return "added";
          })
        : undefined;
    if (added === "added") return c.redirect(pagePath(ownerId, "added"), 303);
    if (added === "full") errors.photo = `This page holds ${maxPhotos} photos. Delete one first.`;
    const values = Object.fromEntries(Object.entries(form).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    return show(c, ownerId, 400, { values, errors, newId: id });
  });

  routes.get("/:id/photos/:photoId", async (c) => {
    const [row] = await db
      .select({ data: photo.small })
      .from(photo)
      .where(thisPhoto(c.req.param("id"), c.req.param("photoId")));
    if (!row) return c.html(missingPage(), 404, headers);
    return c.body(new Uint8Array(row.data), 200, { ...headers, "Content-Type": "image/jpeg" });
  });

  // The first photo is the cover.
  routes.post("/:id/photos/:photoId/cover", async (c) => {
    const { id, photoId } = c.req.param();
    await db.transaction(async (tx) => {
      const [row] = await find(tx, id).for("update");
      const cover = row?.photos.find((item) => item.url === urlOf(photoId));
      if (row && cover) await save(tx, id, [cover, ...row.photos.filter((item) => item !== cover)]);
    });
    return c.redirect(pagePath(id, "cover"), 303);
  });

  // A family can change its mind: the photo and its record are gone for good.
  routes.post("/:id/photos/:photoId/delete", async (c) => {
    const { id, photoId } = c.req.param();
    await db.transaction(async (tx) => {
      const [row] = await find(tx, id).for("update");
      const deleted = await tx.delete(photo).where(thisPhoto(id, photoId)).returning({ id: photo.id });
      if (row && deleted.length) await save(tx, id, row.photos.filter((item) => item.url !== urlOf(photoId)));
    });
    return c.redirect(pagePath(id, "deleted"), 303);
  });

  return routes;
}
