import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const flakyFixtureFiles = [
  "scripts/verification/flaky.mjs",
  "tools/rust-engine-program/reader-tests.mjs",
  "tools/rust-engine-program/reader-test-node.mjs",
  "tools/rust-engine-program/gate-commands.mjs",
  "tools/rust-engine-program/scratch-leak-report.mjs",
  "apps/desktop/scripts/pinned-node.mjs",
];

export function copyFlakyFixture(root) {
  for (const file of flakyFixtureFiles) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL(`../../${file}`, import.meta.url), target);
  }
}
