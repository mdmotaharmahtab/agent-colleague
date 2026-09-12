import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Browser tooling uses node:test separately; product tests use Vitest.
    include: ["tests/**/*.test.js"],
    exclude: ["tests/browser/**"],
  },
});
