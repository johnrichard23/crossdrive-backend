import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

// Stops here with a clear message if any setting is missing or weak.
const config = loadConfig(process.env);
const app = createApp();

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`CrossDrive API listening on port ${info.port}`);
});

// Render sends SIGTERM before replacing the server: finish open requests, then exit.
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  // If a request is stuck, give up after 10 seconds rather than wait to be killed.
  setTimeout(() => process.exit(1), 10_000).unref();
});
