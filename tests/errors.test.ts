import { inspect } from "node:util";
import { HTTPException } from "hono/http-exception";
import { describe, expect, test, vi } from "vitest";
import { createApp } from "../src/app.ts";

describe("errors", () => {
  test("an unknown path is a JSON 404", async () => {
    const res = await createApp().request("/nope");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "Not found." });
  });

  test("an expected error keeps its status and message", async () => {
    const app = createApp();
    app.get("/full", () => {
      throw new HTTPException(409, { message: "This trip is full." });
    });

    const res = await app.request("/full");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: "This trip is full." });
  });

  test("an unexpected error is a plain 500 that leaks no detail", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = createApp();
    app.get("/boom", () => {
      throw new Error("db password is hunter2");
    });

    const res = await app.request("/boom");
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ message: "Something went wrong. Try again." });
    expect(text).not.toContain("hunter2");
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  test("the error log never includes extra fields such as a database detail", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = createApp();
    app.get("/dup", () => {
      throw Object.assign(new Error("duplicate key value violates unique constraint"), {
        detail: "Key (email)=(ana@example.com) already exists.",
      });
    });

    await app.request("/dup");

    // inspect() shows what the console would actually print, extra fields included.
    const logged = log.mock.calls.flat().map((part) => inspect(part)).join(" ");
    expect(logged).toContain("duplicate key value");
    expect(logged).not.toContain("ana@example.com");
    log.mockRestore();
  });

  test("broken JSON is a 400, not a server error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = createApp();
    app.post("/echo", async (c) => c.json(await c.req.json()));

    const res = await app.request("/echo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "That request isn't valid JSON." });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("a body over 1 MB is refused with 413", async () => {
    const app = createApp();
    app.post("/echo", async (c) => c.json(await c.req.json()));

    const res = await app.request("/echo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "a".repeat(1024 * 1024) }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ message: "That request is too large." });
  });
});

describe("headers", () => {
  test("every response carries security headers and a request id", async () => {
    const res = await createApp().request("/health");

    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Strict-Transport-Security")).toContain("max-age=");
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
  });
});
