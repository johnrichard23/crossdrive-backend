import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import sharp from "sharp";
import { receiptType } from "../account/receipts.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { type ConsentedPhoto, event, ministry, photo, story } from "../db/schema.ts";
import { published as ministryPublished } from "../ministries/routes.ts";
import { published as eventPublished, readLimit } from "../events/routes.ts";
import { storyPublished } from "./routes.ts";

export const maxPhotoBytes = 20 * 1024 * 1024;
/** Photos from 48, 50 and 64-megapixel phones fit. A small file can unpack into far more and fill the server's memory. */
const maxPixels = 65_000_000;

export type PhotoSize = "large" | "small";

/** The two sizes the app gets, or what to tell the admin when we can't make them. */
export async function photoSizes(bytes: Uint8Array) {
  try {
    // Saving a new picture leaves the hidden data (place, phone, time) behind; `autoOrient` first uses its "this way up" tag.
    // "error", not the stricter default: some Samsung phones write a header that only earns a warning.
    const large = await sharp(bytes, { limitInputPixels: maxPixels, autoOrient: true, failOn: "error" })
      .resize(1200, 1200, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "white" })
      .jpeg()
      .toBuffer();
    const small = await sharp(large).resize(400, 400, { fit: "inside", withoutEnlargement: true }).jpeg().toBuffer();
    return { large, small };
  } catch (error) {
    const tooBig = error instanceof Error && error.message.includes("pixel limit");
    return { problem: tooBig ? "Choose a photo of 65 megapixels or fewer." : "We couldn’t read that photo. Try another one." };
  }
}

/** By its first bytes, never by its name: the picture reader also opens SVG and other formats we don't want. */
export const isPhoto = (bytes: Uint8Array) => receiptType(bytes)?.startsWith("image/") === true;

const windowSeconds = 6 * 60 * 60;

/**
 * Links that open one photo in one size and stop working 6 to 12 hours later.
 * They stay the same for 6 hours, so a phone can reuse a photo it already has.
 */
export function photoLinks({ appOrigin, authSecret }: Pick<Config, "appOrigin" | "authSecret">) {
  const signature = (id: string, size: string, until: string) =>
    createHmac("sha256", authSecret).update(`story-photo|${id}|${size}|${until}`).digest("base64url");
  const to = (id: string, size: PhotoSize, now = new Date()) => {
    const until = String((Math.floor(now.getTime() / 1000 / windowSeconds) + 2) * windowSeconds);
    return `${appOrigin}/photos/${id}/${size}?until=${until}&signature=${signature(id, size, until)}`;
  };
  const isOurs = (item: ConsentedPhoto) => item.url.startsWith("photo:");
  // Ours first, so the cover an admin picks comes before any old web links.
  const agreed = (photos: ConsentedPhoto[]) => photos.filter((item) => item.hasConsent).sort((a, b) => Number(isOurs(b)) - Number(isOurs(a)));
  const open = (item: ConsentedPhoto, size: PhotoSize) => (isOurs(item) ? to(item.url.slice("photo:".length), size) : item.url);
  return {
    to,
    /** An event's or ministry's photos that people agreed to show, each with a link that opens. */
    shown: (photos: ConsentedPhoto[]) => agreed(photos).map((item) => ({ ...item, url: open(item, "large"), smallUrl: open(item, "small") })),
    /** The first photo an admin added here. */
    cover(photos: ConsentedPhoto[]) {
      const [first] = agreed(photos);
      return first && isOurs(first) ? open(first, "large") : undefined;
    },
    isValid(id: string, size: string, until = "", given = "") {
      const expected = Buffer.from(signature(id, size, until));
      const actual = Buffer.from(given);
      return actual.length === expected.length && timingSafeEqual(actual, expected) && Number(until) * 1000 > Date.now();
    },
  };
}
export type PhotoLinks = ReturnType<typeof photoLinks>;

/** `GET photos/{id}/{size}`: the picture itself, only with a link we signed and only while what it belongs to is in the app. */
export function photoRoutes(db: Db, links: PhotoLinks) {
  const routes = new Hono<{ Variables: { size: PhotoSize } }>();
  const missing = () => new HTTPException(404, { message: "We couldn't find that photo." });

  // Before the limit, which writes to the database: a made-up link costs nothing.
  routes.use("/:id/:size", async (c, next) => {
    const { id, size } = c.req.param();
    if (!links.isValid(id, size, c.req.query("until"), c.req.query("signature"))) throw missing();
    c.set("size", size as PhotoSize);
    await next();
  });
  // High, because everyone on one Wi-Fi shares an address.
  routes.get("/:id/:size", readLimit(db, "photo-reads", 3000), async (c) => {
    const now = new Date();
    // shortcut: every view reads the photo from Neon, 5 GB a month on the free plan; move to R2 before launch.
    const [row] = await db
      .select({ data: photo[c.get("size")] })
      .from(photo)
      .leftJoin(story, eq(story.id, photo.storyId))
      .leftJoin(event, eq(event.id, photo.eventId))
      .leftJoin(ministry, eq(ministry.id, photo.ministryId))
      .where(and(eq(photo.id, c.req.param("id")), or(storyPublished(now), eventPublished(now), ministryPublished(now))));
    if (!row) throw missing();
    return c.body(new Uint8Array(row.data), 200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" });
  });

  return routes;
}
