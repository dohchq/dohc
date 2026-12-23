import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Only on the drive/release-candidate branch. A trace would hold sign-in codes, so none is kept.
const out = process.env.RC_OUT ?? "../../test-results/rc";
export default defineConfig({
  testDir: "./e2e",
  testMatch: "rc-packaged.spec.ts",
  workers: 1,
  expect: { timeout: 30_000 },
  use: { actionTimeout: 45_000 },
  reporter: [["list"], ["json", { outputFile: join(out, `report-${process.env.RC_PART ?? "all"}.json`) }]],
  outputDir: join(out, "playwright"),
});
