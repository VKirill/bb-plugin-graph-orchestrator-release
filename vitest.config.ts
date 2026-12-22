import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL(".", import.meta.url)),
    },
  },
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    exclude: ["node_modules/**", "dist/**", "reference/**"],
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    // A delivery test starts git some eighty times: 0.8 s on macOS, 5.7 s on an idle Windows with 4 cores, and over
    // 15 s there beside the rest of the suite. A test that hangs still fails.
    testTimeout: process.platform === "win32" ? 45_000 : 15_000,
    silent: "passed-only",
  },
});
