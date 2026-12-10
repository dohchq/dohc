import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  affectedPackages,
  gateInputMessage,
  isGateReader,
  packageReferences,
  readWorkspacePackages,
  selectsRepositoryTests,
  uncoveredGateInputs,
} from "./selection.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("workspace discovery follows declared globs, exclusions, and nested packages", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "dohc-selection-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  writeFileSync(
    join(fixture, "pnpm-workspace.yaml"),
    'packages:\n  - "apps/*"\n  - "!apps/excluded"\n  - "crates/interop/scripts"\n',
  );
  for (const [path, name] of [
    ["apps/included", "included"],
    ["apps/excluded", "excluded"],
    ["crates/interop/scripts", "nested"],
    ["elsewhere/ignored", "ignored"],
  ]) {
    mkdirSync(join(fixture, path), { recursive: true });
    writeFileSync(join(fixture, path, "package.json"), JSON.stringify({ name }));
  }
  assert.deepEqual(
    readWorkspacePackages(fixture).map(({ name, path }) => ({ name, path })),
    [
      { name: "included", path: "apps/included" },
      { name: "nested", path: "crates/interop/scripts" },
    ],
  );
  assert.ok(
    readWorkspacePackages(root).some(
      (pkg) =>
        pkg.name === "@dohc/yrs-interop-scripts" && pkg.path === "crates/yrs-interop/scripts",
    ),
  );
});

// This test reads every package's source, so it runs here, where every JavaScript change runs it.
test("the real tree's undeclared test imports select their importers", () => {
  const packages = readWorkspacePackages(root);
  const references = packageReferences(root, packages);
  assert.ok(
    affectedPackages(["apps/desktop/src/ipc/stopAndRestoreIpc.ts"], packages, references).includes(
      "@dohc/sync-relay",
    ),
  );
  assert.ok(
    affectedPackages(["services/sync-relay/src/liveTickets.ts"], packages, references).includes(
      "@dohc/ydoc-projection",
    ),
  );
  for (const outside of [
    "pnpm-lock.yaml",
    "crates/engine/src/lib.rs",
    "scripts/verification/close-electron.mjs",
  ]) {
    assert.equal(
      affectedPackages(["apps/site/src/index.ts", outside], packages),
      null,
      `${outside} can affect any package`,
    );
  }
});

test("a change to a file that the repository tests read selects all of them, and other code changes select the tree set", () => {
  const workflow = readFileSync(join(root, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of [
    "scripts/verification/verify.mjs",
    "tools/perf-profiling/run-profiles.mjs",
    ".github/workflows/desktop-release.yml",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".gitignore",
    ".env.self-host.example",
    "README.md",
    "apps/desktop/package.json",
    "services/sync-relay/package.json",
    "crates/yrs-interop/scripts/package.json",
    // The files outside scripts/, tools/, .github/, and the root that a repository test reads.
    "apps/desktop/scripts/require-e2e-engine.mjs",
    "apps/desktop/scripts/build-workspace-engine.mjs",
    "apps/desktop/scripts/dev.mjs",
    "apps/desktop/electron-builder.yml",
    "apps/desktop/src/shutdownBudgets.ts",
    "apps/desktop/src/renderer/styles.css",
    "packages/app-backend-runtime/scripts/build.mjs",
    "apps/desktop/.gitignore",
    "crates/yrs-interop/scripts/rustPeer.ts",
    "crates/dohc-engine-storage/src/migration.rs",
    "apps/desktop/src/renderer/workbench/quick-open-rank.ts",
    "apps/desktop/src/renderer/path.ts",
    "packages/security-contract/src/visibilityPolicy.ts",
    "packages/workspace-contracts/src/kinds.ts",
    "apps/desktop/tsconfig.json",
    "packages/security-contract/tsconfig.json",
    "packages/workspace-contracts/tsconfig.json",
    "apps/desktop/e2e/helpers/systemClipboardLock.mjs",
    "apps/desktop/e2e/helpers/systemClipboard.ts",
  ]) {
    assert.equal(selectsRepositoryTests([file], workflow), true, file);
  }
  for (const file of [
    "apps/desktop/src/main.ts",
    "apps/desktop/scripts/stage-app-compiler.mjs",
    "apps/site/src/index.ts",
    "packages/app-backend-runtime/src/child.ts",
    "packages/workspace-core/src/paths.ts",
    "services/sync-relay/src/liveTickets.ts",
    "crates/dohc-engine-storage/src/lib.rs",
    "crates/yrs-interop/src/lib.rs",
    "examples/fundraiser/backend.ts",
    "docs/guide.md",
  ]) {
    assert.equal(selectsRepositoryTests([file], workflow), false, file);
  }
  assert.equal(
    selectsRepositoryTests(["apps/desktop/src/main.ts", "scripts/check-brand.mjs"], workflow),
    true,
    "one tooling input selects them all",
  );
});

test("canonical repository checks include every script contract except the Docker proofs", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const tree = manifest.scripts["test:repo:tree"];
  for (const script of ["test:repo", "test:repo:tree"])
    assert.ok(
      manifest.scripts[script].startsWith("pnpm test:repo:source && "),
      `${script} runs the source checks first`,
    );
  for (const [path] of tree.matchAll(/[^\s]+\.test\.mjs/gu))
    assert.ok(
      manifest.scripts["test:repo"].split(/\s+/u).includes(path),
      `test:repo omits ${path}`,
    );
  const listed = new Set(
    [
      ...manifest.scripts["test:repo"].matchAll(/[^\s]+\.test\.mjs/gu),
      ...manifest.scripts["test:repo:source"].matchAll(/[^\s]+\.test\.mjs/gu),
    ].map(([path]) => path),
  );
  const optIn = new Set([
    "scripts/self-host/recovery.docker.test.mjs",
    "scripts/self-host/drill.docker.test.mjs",
    "scripts/self-host/snapshot.docker.test.mjs",
  ]);
  const tracked = execFileSync(
    "git",
    ["ls-files", "-z", "--", ":(glob)scripts/**/*.test.mjs", ":(glob)tools/**/*.test.mjs"],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
  assert.ok(tracked.includes("scripts/build-slot.test.mjs"));
  assert.ok(tracked.includes("scripts/verification/selection.test.mjs"));
  for (const path of tracked) {
    assert.ok(
      listed.has(path) || optIn.has(path),
      `Missing canonical repository contract: ${path}`,
    );
  }
});

const gateWorkflow = `jobs:
  changes:
    steps:
      - with:
          filters: |
            rust:
              - 'crates/**'
              - 'scripts/rust-input.mjs'
            js:
              - 'scripts/**'
`;
const gateFinding = (reader, input, gate) => ({
  reader,
  input,
  gate,
  filterLine: `- '${input.replaceAll("'", "''")}'`,
});
const gateFixture = (reader, source, input) =>
  uncoveredGateInputs([{ path: reader, source }], [reader, input], gateWorkflow);

test("gate input guard rejects a relative fixture outside the reader's gate", () => {
  const reader = "crates/engine/src/fixture.rs";
  const input = "packages/scenes/fixtures/canonical.json";
  assert.deepEqual(
    gateFixture(reader, 'include_str!("../../../packages/scenes/fixtures/canonical.json")', input),
    [gateFinding(reader, input, "rust")],
  );
});

test("gate input guard rejects a bare direct read outside the reader's gate", () => {
  const reader = "scripts/compose.test.mjs";
  const input = "docker-compose.self-host.yml";
  assert.deepEqual(
    gateFixture(reader, 'readFileSync("docker-compose.self-host.yml", "utf8")', input),
    [gateFinding(reader, input, "js")],
  );
  assert.deepEqual(gateFixture(reader, 'readFile("LICENSE")', "LICENSE"), [
    gateFinding(reader, "LICENSE", "js"),
  ]);
});

test("gate input guard accepts covered inputs and ignores bare path-builder arguments", () => {
  const reader = "scripts/compose.test.mjs";
  assert.deepEqual(gateFixture(reader, 'readFileSync("./covered.mjs")', "scripts/covered.mjs"), []);
  for (const source of [
    'join(temp, "docker-compose.self-host.yml")',
    'new URL("docker-compose.self-host.yml", import.meta.url)',
    'readFileSync(variable, "docker-compose.self-host.yml")',
  ]) {
    assert.deepEqual(gateFixture(reader, source, "docker-compose.self-host.yml"), []);
  }
});

test("current workspace literal gate inputs are covered", () => {
  const paths = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const files = paths
    .filter(isGateReader)
    .map((path) => ({ path, source: readFileSync(resolve(root, path), "utf8") }));
  const workflow = readFileSync(join(root, ".github/workflows/pr-checks.yml"), "utf8");
  const findings = uncoveredGateInputs(files, paths, workflow);
  assert.deepEqual(findings, [], findings.map(gateInputMessage).join("\n"));
});
