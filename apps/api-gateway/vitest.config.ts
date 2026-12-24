import { defineConfig } from "vitest/config";
import { LANES } from "./tests/global-setup.js";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: "./tests/global-setup.ts",
    maxWorkers: LANES,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
