import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { requestId, type RequestIdVariables } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { maxReceiptBytes, receiptTooLarge } from "./account/receipts.ts";

const receiptPath = /^\/me\/registrations\/[^/]+\/payment-sent$/;
const photoPath = /^\/admin\/(?:stories|events|ministries)\/[^/]+\/photos$/;

/** A failed query's message lists every value it was saving, so only the database's error code is kept. */
function safeStack(error: Error) {
  if (!(error instanceof DrizzleQueryError)) return error.stack;
  const { code } = (error.cause ?? {}) as { code?: string };
  return error.stack?.replace(error.message, () => `Database error ${code ?? "unknown"}`);
}

type Env = { Variables: RequestIdVariables };

/** Builds the API. Tests call this directly; `server.ts` will serve it. */
export function createApp(): Hono<Env> {
  const app = new Hono<Env>();

  app.use(requestId());
  app.use(secureHeaders());
  const jsonLimit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ message: "That request is too large." }, 413),
  });
  // A receipt upload is a file of up to 10 MB plus a few bytes of form around it.
  const receiptLimit = bodyLimit({
    maxSize: maxReceiptBytes + 64 * 1024,
    onError: (c) => c.json({ message: receiptTooLarge }, 400),
  });
  app.use((c, next) => {
    // A limit can read the whole body first, so photos get theirs after the admin check (admin/access.ts).
    if (photoPath.test(c.req.path)) return next();
    return (receiptPath.test(c.req.path) ? receiptLimit : jsonLimit)(c, next);
  });

  // Render calls this to check the server is up; it must answer fast and touch nothing.
  app.get("/health", (c) => c.json({ ok: true }));

  // Every error leaves in one shape, { message }, which the apps show as-is.
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      // Headers set on the error (like Retry-After) go out with the reply.
      error.res?.headers.forEach((value, name) => c.header(name, value));
      return c.json({ message: error.message || "That didn't work. Try again." }, error.status);
    }
    // shortcut: any SyntaxError counts as a broken request body; route validators replace this per route.
    if (error instanceof SyntaxError) {
      return c.json({ message: "That request isn't valid JSON." }, 400);
    }
    // Log the request id, route and stack only: extra fields (like a database
    // error's detail) can hold personal data and must never reach the logs.
    const where = `[${c.get("requestId")}] ${c.req.method} ${c.req.path}`;
    console.error(where, error instanceof Error ? safeStack(error) : "Non-error value thrown");
    return c.json({ message: "Something went wrong. Try again." }, 500);
  });

  app.notFound((c) => c.json({ message: "Not found." }, 404));

  return app;
}
