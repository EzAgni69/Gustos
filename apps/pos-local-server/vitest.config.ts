import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    globals: true,
    // tests/ start the real server as its own process
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
