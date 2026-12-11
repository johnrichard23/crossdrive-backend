import { describe, expect, test } from "vitest";
import { createApp } from "../src/app.ts";

describe("GET /health", () => {
  test("returns ok so the host knows the server is up", async () => {
    const app = createApp();

    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
