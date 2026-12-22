import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { escapeHtml, page, pageHeaders } from "../auth/pages.ts";
import type { Db } from "../db/client.ts";
import { nationOfDay } from "../db/schema.ts";
import { type Fetcher, manilaDay, runNationJob } from "../nations/job.ts";
import type { Push } from "../push/push.ts";
import { runReminderJob } from "../push/reminders.ts";

const people = (count: number) => (count === 1 ? "1 person" : `${count} people`);

/**
 * `/admin/jobs`: run a job now that the server otherwise runs by itself. Both
 * are safe to run again, so a double tap or a reload does no harm.
 * `adminPages` puts its guard in front.
 */
export function jobAdminRoutes(db: Db, { key, push, fetcher }: { key: string | undefined; push: Push; fetcher?: Fetcher | undefined }) {
  const routes = new Hono();

  async function show(c: Context, status: 200 | 500 | 502 | 503 = 200, message = "") {
    const [today] = await db.select({ name: nationOfDay.name, country: nationOfDay.country }).from(nationOfDay).where(eq(nationOfDay.day, manilaDay(new Date())));
    const group = today
      ? `<p>Today’s is ${escapeHtml(today.name)}, ${escapeHtml(today.country)}.</p>`
      : key
        ? `<p>Today has none yet. The server tries again every hour.</p>
<form method="post" action="/admin/jobs/people-group"><button>Get today’s people group</button></form>`
        : "<p>Off: this server has no Joshua Project key.</p>";
    const reminders =
      push.ios || push.android
        ? `<p>The server sends these from 6 pm to 10 pm, the evening before a trip. This sends them now to everyone with reminders on who hasn’t had theirs. Nobody gets it twice.</p>
<form method="post" action="/admin/jobs/trip-reminders"><button>Send tomorrow’s reminders now</button></form>`
        : "<p>Off: this server has no push keys.</p>";
    const body = `<p><a href="/admin">Admin home</a></p>
${message && (status === 200 ? `<p role="status"><strong>${message}</strong></p>` : `<p class="error" role="alert">${message}</p>`)}
<h2>People group of the day</h2>
${group}
<h2>Trip reminders</h2>
${reminders}`;
    return c.html(page("Run a job now", body), status, pageHeaders);
  }

  routes.get("/", (c) => show(c));

  routes.post("/people-group", async (c) => {
    const result = await runNationJob(db, { key, ...(fetcher && { fetcher }) });
    if (result === "off") return show(c, 503);
    if (result === "failed") return show(c, 502, "Joshua Project couldn’t be reached. Try again later.");
    return show(c, 200, result === "added" ? "Done. It’s in the Pray tab now." : "Today’s was already there.");
  });

  routes.post("/trip-reminders", async (c) => {
    const result = await runReminderJob(db, push, { anyHour: true });
    if (result === "off") return show(c, 503);
    if (typeof result === "string") return show(c, 500, "The reminders didn’t finish. Try again.");
    const { sent, failed } = result;
    const parts = [sent && `Reminders sent to ${people(sent)}.`, failed && `${people(failed)} couldn’t be reached. Try again in a few minutes.`];
    return show(c, 200, parts.filter(Boolean).join(" ") || "No reminders to send right now.");
  });

  return routes;
}
