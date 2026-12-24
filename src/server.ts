import { adminPages } from "./admin/access.ts";
import { deviceRoutes } from "./push/devices.ts";
import { createPush } from "./push/push.ts";
import { runReminderJob } from "./push/reminders.ts";
import { runNationJob } from "./nations/job.ts";
import { prayerRoutes } from "./prayer/routes.ts";
import { photoLinks, photoRoutes } from "./stories/photos.ts";
import { storyRoutes } from "./stories/routes.ts";
import { remindToCheckGiving } from "./giving/checkReminder.ts";
import { givingRoutes, pledgeRoutes } from "./giving/routes.ts";
import { ministryRoutes } from "./ministries/routes.ts";
import { homeRoutes } from "./home/routes.ts";
import { tripRoutes } from "./trips/routes.ts";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createAuth } from "./auth/auth.ts";
import { deleteFinishedTripReceipts } from "./account/receipts.ts";
import { accountRoutes } from "./account/routes.ts";
import { authRoutes } from "./auth/routes.ts";
import { eventRoutes } from "./events/routes.ts";
import { loadConfig } from "./config.ts";
import { createDb } from "./db/client.ts";
import { resendSender } from "./email.ts";

// Stops here with a clear message if any setting is missing or weak.
const config = loadConfig(process.env);
const db = createDb(config.databaseUrl);
const sendEmail = resendSender(config.resendApiKey, config.emailFrom);
const auth = createAuth(config, db, sendEmail);
const push = createPush(config);
const app = createApp();
const links = photoLinks(config);
app.route("/auth", authRoutes(auth, db, config.adminEmails));
app.route("/me", accountRoutes(auth, db));
app.route("/me", tripRoutes(auth, db, links));
app.route("/me", deviceRoutes(auth, db));
app.route("/events", eventRoutes(auth, db, links));
app.route("/home", homeRoutes(auth, db, links));
app.route("/ministries", ministryRoutes(auth, db, links));
app.route("/pledges", pledgeRoutes(auth, db));
app.route("/giving", givingRoutes(db));
app.route("/stories", storyRoutes(db, links));
app.route("/photos", photoRoutes(db, links));
const prayer = prayerRoutes(auth, db);
app.route("/prayer", prayer.feed);
app.route("/prayers", prayer.prayers);
app.route("/admin", adminPages(auth, db, config, sendEmail, push));

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`CrossDrive API listening on port ${info.port}`);
});

// Receipts go once their trip is over: at start-up, then once a day.
const deleteOldReceipts = () =>
  deleteFinishedTripReceipts(db).catch((error) => console.error("Receipt clean-up failed:", error instanceof Error ? error.name : "unknown"));
void deleteOldReceipts();
setInterval(deleteOldReceipts, 24 * 60 * 60 * 1000).unref();

// Today's people group from Joshua Project: at start-up, then every hour until
// today's is in (it asks them only while today has none). Off without the key.
const fetchNation = () => runNationJob(db, { key: config.joshuaProjectKey });
void fetchNation();
setInterval(fetchNation, 60 * 60 * 1000).unref();

// Emails admins before a giving account's 90-day check runs out: at start-up,
// then every hour. Each admin gets one a day.
const remindAdmins = () => void remindToCheckGiving(db, { ...config, sendEmail });
remindAdmins();
setInterval(remindAdmins, 60 * 60 * 1000).unref();

// Trip reminders: at start-up, then just after every hour. It sends from 6 pm
// Manila; the later evening runs catch what failed. Off without push keys.
const remind = () => void runReminderJob(db, push);
const hourMs = 60 * 60 * 1000;
const afterNextHour = () =>
  setTimeout(() => {
    remind();
    afterNextHour();
  }, hourMs - (Date.now() % hourMs) + 1000).unref();
remind();
afterNextHour();

// Render sends SIGTERM before replacing the server: finish open requests, then exit.
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  // If a request is stuck, give up after 10 seconds rather than wait to be killed.
  setTimeout(() => process.exit(1), 10_000).unref();
});
