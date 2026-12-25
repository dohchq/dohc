import { configDefaults, defineConfig } from "vitest/config";
import { checkWorkers } from "../../scripts/verification/heavy-check.mjs";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "e2e/**"],
    // Bound concurrent browser fixtures and child-service startups on shared hosts.
    maxWorkers: await checkWorkers(4),
    // Child services start slowly on a loaded gate host. 30 s matches sync-relay.
    testTimeout: 30_000,
    // expect.poll's own default is 1 s; a loaded host needs the same 10 s as desktop.
    expect: { poll: { timeout: 10_000 } },
  },
});
