import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
import { checkWorkers } from "../../scripts/verification/heavy-check.mjs";
import { sharedRelayTests } from "./vitest.projects.ts";

// macOS $TMPDIR is a link into /private. Tests that make folders under
// os.tmpdir() must hold the path that code resolving links sees.
if (process.platform === "darwin") process.env.TMPDIR = privateShortTmpdir();
else if (process.platform !== "win32") process.env.TMPDIR = realpathSync(tmpdir());

// macOS $TMPDIR is a long /var/folders path, and a test socket must fit
// in the 104-byte sun_path. Use this user's own folder in the shared /tmp instead.
function privateShortTmpdir(): string {
  const uid = process.getuid!();
  const dir = join(realpathSync("/tmp"), `dohc-${uid}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stats = lstatSync(dir);
  if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0) {
    throw new Error(
      `${dir} must be a directory that only user ${uid} can enter. Remove it as its owner, then run the tests again.`,
    );
  }
  return dir;
}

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
