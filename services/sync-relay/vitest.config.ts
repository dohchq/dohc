import { configDefaults, defineConfig } from "vitest/config";
import { checkWorkers } from "../../scripts/verification/heavy-check.mjs";
import { configureTestTmpdir } from "../../scripts/verification/test-tmpdir.mjs";
import { sharedRelayTests } from "./vitest.projects.ts";

configureTestTmpdir();

// A full verification run, the nightly included, sets this and gives every
// file a worker of its own, so a test that passes only after another file in
// its shared worker fails there.
const shared =
  process.env.DOHC_RELAY_TEST_ISOLATION === "all" ? [] : sharedRelayTests(import.meta.dirname);

const relay = {
  testTimeout: 30_000,
  maxConcurrency: 2,
  setupFiles: ["./vitest.setup.ts", "./vitest.ownerWrites.ts"],
  // expect.poll's own default is 1 s; a loaded host needs the same 10 s as desktop.
  expect: { poll: { timeout: 10_000 } },
};

export default defineConfig({
  test: {
    // At the root, so one limit covers both projects.
    maxWorkers: await checkWorkers(),
    projects: [
      // Every test file runs here unless vitest.projects.ts lists it, so none can go missing.
      { test: { ...relay, name: "relay", exclude: [...configDefaults.exclude, ...shared] } },
      ...(shared.length
        ? [
            {
              test: {
                ...relay,
                name: "relay-shared",
                include: shared,
                isolate: false,
                setupFiles: [...relay.setupFiles, "./vitest.sharedSetup.ts"],
              },
            },
          ]
        : []),
    ],
  },
});
