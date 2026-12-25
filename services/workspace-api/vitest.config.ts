import { defineConfig } from "vitest/config";
import { checkWorkers } from "../../scripts/verification/heavy-check.mjs";

// Playwright owns the browser acceptance specs in e2e/; vitest runs the unit
// tests that sit beside the source they cover.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Postgres-backed tests run beside every other package in the gate. 30 s matches sync-relay.
    testTimeout: 30_000,
    maxWorkers: await checkWorkers(),
  },
});
