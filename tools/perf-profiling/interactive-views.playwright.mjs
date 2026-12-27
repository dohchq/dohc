import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "interactive-views.spec.mjs",
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  outputDir: "../../.agent-artifacts/interactive-views/" + Date.now(),
  reporter: "list",
});
