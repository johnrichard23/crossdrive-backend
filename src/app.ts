import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { requestId, type RequestIdVariables } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";

type Env = { Variables: RequestIdVariables };

/** Builds the API. Tests call this directly; `server.ts` will serve it. */
export function createApp(): Hono<Env> {
  const app = new Hono<Env>();

  app.use(requestId());
  app.use(secureHeaders());
  app.use(
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ message: "That request is too large." }, 413),
    }),
  );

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
    console.error(where, error instanceof Error ? error.stack : "Non-error value thrown");
    return c.json({ message: "Something went wrong. Try again." }, 500);
  });

  app.notFound((c) => c.json({ message: "Not found." }, 404));

  return app;
}
