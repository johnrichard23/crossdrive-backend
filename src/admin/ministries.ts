import { and, asc, eq, getTableColumns, max, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { ministry } from "../db/schema.ts";
import { errorsOf, holds, isId, isLive, optional, text, typed } from "./content.ts";
import { contentListPage, type Errors, missingPage, type Values } from "./contentPages.ts";
import { whole } from "./events.ts";
import { ministryKinds, ministryPage } from "./ministryPages.ts";

const pesos = (min: number) => whole(min, 10_000_000, `Enter a number from ${min} to 10,000,000, without centavos.`);
const kids = (min: number) => whole(min, 10_000, `Enter a number from ${min} to 10,000.`);
const orderError = "Enter a number from 0 to 999.";

const ministryForm = z.object({
  kind: z.enum(["bibleStudy", "school", "skill"], "Pick a kind."),
  name: text(60).pipe(z.string().min(1, "Enter a name.")),
  schedule: optional(60),
  place: optional(100),
  partner: optional(60),
  summary: text(500),
  position: whole(0, 999, orderError).pipe(z.number(orderError)),
  kidsPaid: kids(0),
  kidsGoal: kids(1),
  raised: pesos(0),
  goal: pesos(1),
  /** One on each line: "School fees: 450". The colon keeps "Grade 7" from meaning 7 pesos. */
  costs: text(1000).transform((value, ctx) =>
    value
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        const [, title = "", digits = ""] = /^(.*\S)\s*:\s*₱?\s*(\d[\d,]*)$/.exec(line.trim()) ?? [];
        const amount = Number(digits.replaceAll(",", ""));
        if (!title || amount < 1 || amount > 10_000_000) ctx.addIssue("Put the amount at the end of each line after a colon, such as School fees: 450.");
        return { title, amountMinor: amount * 100 };
      }),
  ),
  needTitle: optional(100),
  needRaised: pesos(0),
  needGoal: pesos(1),
});
type MinistryForm = z.output<typeof ministryForm>;

/** What is wrong between fields that are fine on their own. */
function clashes(form: MinistryForm) {
  const errors: Errors = {};
  const { kidsPaid, kidsGoal, raised, goal } = form;
  const hasFund = [kidsPaid, kidsGoal, raised, goal].some((value) => value !== null) || form.costs.length > 0;
  if (hasFund) {
    if (kidsPaid === null) errors.kidsPaid = "Enter how many kids are paid for too, or 0.";
    if (kidsGoal === null) errors.kidsGoal = "Enter how many kids you aim for too.";
    if (raised === null) errors.raised = "Enter how much was given too, or 0.";
    if (goal === null) errors.goal = "Enter the goal in pesos too.";
    if (kidsPaid !== null && kidsGoal !== null && kidsPaid > kidsGoal) errors.kidsPaid = "This is more than the goal. Raise the goal, or check the number.";
    if (form.kind !== "school") errors.kind = "Only “Send a kid to school” shows a fund. Pick it, or clear the fund.";
  }
  if (form.needTitle || form.needRaised !== null || form.needGoal !== null) {
    if (!form.needTitle) errors.needTitle = "Say what is needed, or clear the amounts.";
    if (form.needRaised === null) errors.needRaised = "Enter how much was given too, or 0.";
    if (form.needGoal === null) errors.needGoal = "Enter the goal too.";
    if (form.kind === "school" && hasFund) errors.needTitle = "The app doesn’t show a need beside a fund. Clear one of them.";
  }
  return errors;
}

const minor = (amount: number | null) => (amount ?? 0) * 100;

function columnsOf({ kidsPaid, kidsGoal, raised, goal, costs, needTitle, needRaised, needGoal, ...form }: MinistryForm) {
  return {
    ...form,
    fund: kidsGoal ? { kidsPaid: kidsPaid ?? 0, kidsGoal, raisedMinor: minor(raised), goalMinor: minor(goal), costs } : null,
    need: needTitle ? { title: needTitle, raisedMinor: minor(needRaised), goalMinor: minor(needGoal) } : null,
  };
}

/** A stored ministry as the form shows it. */
function valuesOf(row: typeof ministry.$inferSelect): Values {
  const { fund, need } = row;
  return {
    ...typed(row),
    position: String(row.position),
    ...(fund && {
      kidsPaid: String(fund.kidsPaid),
      kidsGoal: String(fund.kidsGoal),
      raised: String(fund.raisedMinor / 100),
      goal: String(fund.goalMinor / 100),
      costs: fund.costs.map((cost) => `${cost.title}: ${cost.amountMinor / 100}`).join("\n"),
    }),
    ...(need && { needTitle: need.title, needRaised: String(need.raisedMinor / 100), needGoal: String(need.goalMinor / 100) }),
  };
}

// Photos have their own page, so adding one doesn't clash with details open in another tab.
const version = sql<string>`md5((to_jsonb(${ministry}) - 'photos')::text)`;

/** `/admin/ministries`: ministries with their fund or need. `adminPages` puts its guard in front of every route here. */
export function ministryAdminRoutes(db: Db) {
  const routes = new Hono();
  const html = (c: Context, body: string, status: 200 | 400 | 404 | 409 = 200) => c.html(body, status, pageHeaders);
  const find = async (id: string) => (await db.select({ ...getTableColumns(ministry), version }).from(ministry).where(eq(ministry.id, id)))[0];

  routes.get("/", async (c) => {
    const rows = await db
      .select({ id: ministry.id, title: ministry.name, at: ministry.publishedAt, kind: ministry.kind })
      .from(ministry)
      .orderBy(asc(ministry.position), asc(ministry.id));
    return html(c, contentListPage("ministries", rows.map((row) => ({ ...row, note: ministryKinds.find((kind) => kind.id === row.kind)?.title ?? "" }))));
  });

  routes.get("/new", async (c) => {
    const [last] = await db.select({ position: max(ministry.position) }).from(ministry);
    return html(c, ministryPage({ values: { position: String((last?.position ?? 0) + 1) } }));
  });

  routes.get("/:id", async (c) => {
    const row = await find(c.req.param("id"));
    if (!row) return html(c, missingPage(), 404);
    return html(c, ministryPage({ id: row.id, version: row.version, at: row.publishedAt, values: valuesOf(row), done: c.req.query("done") }));
  });

  routes.post("/:id", async (c) => {
    const form = await c.req.parseBody();
    const isNew = c.req.param("id") === "new";
    // The page picks a new ministry's id, so tapping twice saves it once.
    const id = isNew ? (isId(form.newId) ? form.newId : crypto.randomUUID()) : c.req.param("id");
    const row = await find(id);
    if (!isNew && !row) return html(c, missingPage(), 404);
    const done = (what: string) => c.redirect(`/admin/ministries/${encodeURIComponent(id)}?done=${what}`, 303);
    // Before any check: taking something down must always work.
    if (row && form.action === "take-down") {
      await db.update(ministry).set({ publishedAt: null }).where(eq(ministry.id, id));
      return done("taken-down");
    }

    const values = typed(form);
    const parsed = ministryForm.safeParse(form);
    const errors = parsed.success ? clashes(parsed.data) : errorsOf(parsed.error);
    if (!parsed.success || Object.keys(errors).length) {
      return html(c, ministryPage({ id: row?.id, version: values.version, newId: id, at: row?.publishedAt, values, errors }), 400);
    }

    const columns = columnsOf(parsed.data);
    const publish = form.action === "publish";
    const saved = row
      ? await db
          .update(ministry)
          // `least` skips an empty date, so a live ministry keeps the day it came out.
          .set({ ...columns, ...(publish && { publishedAt: sql`least(${ministry.publishedAt}, ${new Date().toISOString()}::timestamptz)` }) })
          .where(and(eq(ministry.id, id), eq(version, values.version ?? "")))
          .returning({ id: ministry.id })
      : await db
          .insert(ministry)
          .values({ ...columns, id, publishedAt: publish ? new Date() : null })
          .onConflictDoNothing({ target: ministry.id })
          .returning({ id: ministry.id });
    if (!saved.length) {
      const now = await find(id);
      if (!now) return html(c, missingPage(), 404);
      // Compared as the form shows them: Postgres keeps the keys of `fund` and `need` in its own order.
      // Both ways, because an empty field is in only one of them.
      const [stored, sent] = [valuesOf(now), valuesOf({ ...now, ...columns })];
      if (!holds(stored, sent) || !holds(sent, stored) || (publish && !isLive(now.publishedAt))) {
        return html(c, ministryPage({ id, version: now.version, at: now.publishedAt, values, changed: true }), 409);
      }
    }
    return done(publish ? "published" : "saved");
  });

  return routes;
}
