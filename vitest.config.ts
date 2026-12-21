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
    testTimeout: 15000,
    silent: "passed-only",
  },
});
