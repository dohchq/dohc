import { defineConfig } from "@playwright/test";

// The packaged app against this commit's own server. It needs a machine that tools/release-sync/setup.sh
// prepared, so the default suite leaves it out. A trace would hold sign-in codes, so none is kept.
export default defineConfig({
  testDir: "./e2e/release-sync",
  testMatch: "*.spec.ts",
  // One focused test would leave the others out of a release's check.
  forbidOnly: true,
  workers: 1,
  retries: 0,
  expect: { timeout: 30_000 },
  use: { actionTimeout: 45_000, trace: "off", screenshot: "off" },
  reporter: [["list"]],
  outputDir: "../../test-results/release-sync",
});
