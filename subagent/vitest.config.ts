import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // These tests spawn child Pi processes and git. A file that spawns many of them
    // slows every other file running beside it, and tests that normally settle in two
    // seconds were exceeding the default five.
    testTimeout: 15_000,
    maxWorkers: 4,
  },
});
