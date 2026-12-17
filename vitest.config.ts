import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Every test file starts its own database and hashes real passwords; when
    // they all run at once, 5 seconds isn't enough on a busy machine or CI.
    testTimeout: 20_000,
  },
});
