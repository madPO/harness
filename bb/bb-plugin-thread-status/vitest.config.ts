import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["app.test.tsx", "attention.test.ts", "server.test.ts"],
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
  },
});
