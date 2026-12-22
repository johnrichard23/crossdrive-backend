import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { clientIp, tooManyTries } from "../auth/routes.ts";
import { countEvent, hashedKey, secondsToWait } from "../auth/throttle.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { runNationJob, type Fetcher } from "./job.ts";

/** Tries an address gets in ten minutes, right or wrong. */
const triesPer10Minutes = 20;

/** Same length whatever was sent, so the comparison takes the same time. */
const same = (given: string, expected: string) =>
  timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());

/**
 * `POST admin/jobs/joshua-project`: fetch today's people group now. Locked by
 * a secret token from the server's settings until real admin sign-in (story
 * 15). Without the right token it answers 404, as if it didn't exist.
 */
export function adminRoutes(db: Db, config: Pick<Config, "joshuaProjectKey" | "adminRunToken">, fetcher?: Fetcher) {
  const routes = new Hono();

  routes.post("/jobs/joshua-project", async (c) => {
    const tries = hashedKey("admin-run", clientIp(c.req.header("X-Forwarded-For")) ?? "unknown");
    if ((await countEvent(db, tries, 10 * 60)) > triesPer10Minutes) {
      throw tooManyTries(await secondsToWait(db, tries, triesPer10Minutes, 10 * 60));
    }
    const given = c.req.header("X-Admin-Token") ?? "";
    if (!config.adminRunToken || !same(given, config.adminRunToken)) {
      throw new HTTPException(404, { message: "Not found." });
    }
    const result = await runNationJob(db, { key: config.joshuaProjectKey, ...(fetcher && { fetcher }) });
    if (result === "off") throw new HTTPException(503, { message: "The Joshua Project key isn't set on this server." });
    if (result === "failed") throw new HTTPException(502, { message: "Joshua Project could not be reached." });
    return c.json({ result });
  });

  return routes;
}
