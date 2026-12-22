import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { ministry, ministryPrayed, ministryPrayer, ministryUpdate } from "../db/schema.ts";
import { errorsOf, isId, isLive, text, typed } from "./content.ts";
import { missingPage } from "./contentPages.ts";
import { type PostKind, postListPage, postPage } from "./ministryPages.ts";

const postForm = z.object({ body: text(1000).pipe(z.string().min(1, "Write something first.")) });

/**
 * `/admin/ministries/{id}/news` and `/prayers`: post, correct and delete.
 * `adminPages` puts its guard in front of every route here.
 */
export function ministryPostRoutes(db: Db) {
  const routes = new Hono();
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, pageHeaders);

  async function findMinistry(id: string) {
    const [row] = await db.select().from(ministry).where(eq(ministry.id, id));
    return row && { id, name: row.name, isLive: isLive(row.publishedAt), showsFund: row.kind === "school" && !!row.fund };
  }

  for (const kind of ["news", "prayers"] satisfies PostKind[]) {
    const table = kind === "news" ? ministryUpdate : ministryPrayer;
    const body = kind === "news" ? ministryUpdate.text : ministryPrayer.body;
    const version = sql<string>`md5(${table}::text)`;
    const listPath = (id: string, done: string) => `/admin/ministries/${encodeURIComponent(id)}/${kind}?done=${done}`;
    const thisPost = (ministryId: string, id: string) => and(eq(table.ministryId, ministryId), eq(table.id, id));
    const findPost = async (ministryId: string, id: string) =>
      (await db.select({ id: table.id, body, version }).from(table).where(thisPost(ministryId, id)))[0];

    routes.get(`/:id/${kind}`, async (c) => {
      const found = await findMinistry(c.req.param("id"));
      if (!found) return html(c, missingPage(), 404);
      const posts = await db
        .select({ id: table.id, body, postedAt: table.postedAt })
        .from(table)
        .where(eq(table.ministryId, found.id))
        .orderBy(desc(table.postedAt), asc(table.id));
      if (kind === "news") return html(c, postListPage({ ministry: found, kind, posts, done: c.req.query("done") }));
      const counts = await db
        .select({ id: ministryPrayed.prayerId, times: count() })
        .from(ministryPrayed)
        .where(eq(ministryPrayed.ministryId, found.id))
        .groupBy(ministryPrayed.prayerId);
      const prayed = new Map(counts.map((each) => [each.id, each.times]));
      return html(c, postListPage({ ministry: found, kind, posts: posts.map((post) => ({ ...post, prayed: prayed.get(post.id) ?? 0 })), done: c.req.query("done") }));
    });

    routes.get(`/:id/${kind}/:postId`, async (c) => {
      const { id, postId } = c.req.param();
      const found = await findMinistry(id);
      if (found && postId === "new") return html(c, postPage({ ministry: found, kind }));
      const post = await findPost(id, postId);
      if (!found || !post) return html(c, missingPage(), 404);
      return html(c, postPage({ ministry: found, kind, id: post.id, version: post.version, values: { body: post.body } }));
    });

    routes.post(`/:id/${kind}/:postId`, async (c) => {
      const { id: ministryId, postId } = c.req.param();
      const form = await c.req.parseBody();
      const isNew = postId === "new";
      // The page picks a new post's id, so tapping twice posts it once.
      const id = isNew ? (isId(form.newId) ? form.newId : crypto.randomUUID()) : postId;
      const found = await findMinistry(ministryId);
      const post = await findPost(ministryId, id);
      if (!found || (!isNew && !post)) return html(c, missingPage(), 404);
      const values = typed(form);
      const parsed = postForm.safeParse(form);
      if (!parsed.success) {
        return html(c, postPage({ ministry: found, kind, id: post?.id, newId: id, version: values.version, values, errors: errorsOf(parsed.error) }), 400);
      }

      const words = parsed.data.body;
      const unchanged = and(thisPost(ministryId, id), eq(version, values.version ?? ""));
      const added = { ministryId, id, postedAt: new Date() };
      const saved =
        kind === "news"
          ? post
            ? await db.update(ministryUpdate).set({ text: words }).where(unchanged).returning({ id: table.id })
            : await db.insert(ministryUpdate).values({ ...added, text: words }).onConflictDoNothing().returning({ id: table.id })
          : post
            ? await db.update(ministryPrayer).set({ body: words }).where(unchanged).returning({ id: table.id })
            : await db.insert(ministryPrayer).values({ ...added, body: words }).onConflictDoNothing().returning({ id: table.id });
      if (!saved.length) {
        const now = await findPost(ministryId, id);
        if (!now) return html(c, missingPage(), 404);
        if (now.body !== words) return html(c, postPage({ ministry: found, kind, id, version: now.version, values, changed: true }), 409);
      }
      return c.redirect(listPath(ministryId, "saved"), 303);
    });

    routes.post(`/:id/${kind}/:postId/delete`, async (c) => {
      const { id, postId } = c.req.param();
      await db.delete(table).where(thisPost(id, postId));
      return c.redirect(listPath(id, "deleted"), 303);
    });
  }

  return routes;
}
