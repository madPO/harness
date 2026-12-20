import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["*.test.ts", "*.test.tsx", "components/**/*.test.tsx"],
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    testTimeout: 5_000,
  },
});
