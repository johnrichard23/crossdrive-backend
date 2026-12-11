import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  // Migrations use Neon's direct (not pooled) URL. Only commands that touch the
  // database need it; without it drizzle-kit says credentials are missing.
  ...(process.env.DATABASE_URL_DIRECT && { dbCredentials: { url: process.env.DATABASE_URL_DIRECT } }),
});
