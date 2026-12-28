#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { arch, platform, release } from "node:os";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { verifyNativeTarget } from "./native-target.mjs";
import {
  acquireBuildSlot,
  capBuildParallelism,
  freeDiskGb,
  resolveBuildBudget,
} from "./build-slot.mjs";
import { classifyTreeProvenance, formatTreeState, readTreeState } from "./tree-provenance.mjs";
import { SCRATCH_SENTINEL, inspectScratchRun, testScratchParent } from "./scratch-leak-report.mjs";
import { clippy, fmtCheck, nextest } from "./gate-commands.mjs";
import { readGit } from "./git-read.mjs";
import { readerTestNode, stagesReaderNode } from "./reader-test-node.mjs";
import { runDownloading } from "./run-downloading.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");
const preparedRuntime = process.argv.includes("--prepared-runtime");
const policyOnly = process.argv.includes("--policy-only");
const resultIndex = process.argv.indexOf("--result");
const resultPath = resultIndex < 0 ? null : resolve(process.argv[resultIndex + 1]);

const budget = resolveBuildBudget();
if (budget) {
  const free = freeDiskGb(repoRoot);
  if (free === null) {
    // Not fail-closed on purpose: the floor guards a failure cargo reports
    // loudly itself (ENOSPC fails the gate), so an unreadable measurement
    // is worth a warning, not an outage of the canonical gate.
    console.warn(
      `disk preflight skipped: free space on ${repoRoot}'s volume could not be read; the ${budget.diskFloorGb} GB floor is unverified for this run`,
    );
  }
  if (free !== null && free < budget.diskFloorGb) {
    console.error(
      `refusing to run the gate: ${free.toFixed(1)} GB free on the worktree ` +
        `volume is below the ${budget.diskFloorGb} GB floor (a cold workspace ` +
        `build needs ~20 GB). Prune stale ` +
        `target dirs (C:\\w\\_targets, worktree target/) and rerun, or ` +
        `override the floor with DOHC_GATE_DISK_FLOOR_GB.`,
    );
    process.exit(1);
  }
}
const slot = budget ? await acquireBuildSlot(budget) : null;
process.env.CARGO_INCREMENTAL = "0";
if (budget) {
  const capped = capBuildParallelism(process.env, budget.jobs);
  for (const name of ["CARGO_BUILD_JOBS", "RUST_TEST_THREADS", "NEXTEST_TEST_THREADS"])
    process.env[name] = capped[name];
}
// A caller's libtest cap carries to nextest unless the caller split them
// deliberately: the evidence line must never claim a cap the child does
// not actually have.
if (process.env.RUST_TEST_THREADS !== undefined) {
  process.env.NEXTEST_TEST_THREADS ??= process.env.RUST_TEST_THREADS;
}
// One value covers both runners unless the caller split them. A divergent
// nextest cap governs the heavy test steps, so the evidence names both
// values rather than reporting a share nextest is not using.
const libtestThreads = process.env.RUST_TEST_THREADS ?? "default";
const nextestThreads = process.env.NEXTEST_TEST_THREADS ?? libtestThreads;
const capsField = `jobs ${process.env.CARGO_BUILD_JOBS ?? "default"}, test-threads ${
  nextestThreads === libtestThreads
    ? libtestThreads
    : `${nextestThreads} (doctests ${libtestThreads})`
}`;
// Hand the tests the absolute root instead of a name they would re-derive.
// `os.tmpdir()` and Rust's `std::env::temp_dir()` read different variables and
// agree only by luck: under WSL the inherited TEMP/TMP point at /mnt/c, which
// Node returns, while Rust with TMPDIR unset returns /tmp. Deriving it twice
// let this row count an absent tree and call the run clean. The root sits in
// this user's private scratch parent, which no other account can enter.
const scratchRunId = `rust-gate-${process.pid}-${randomBytes(8).toString("hex")}`;
const scratchRunRoot = join(testScratchParent(), scratchRunId);
process.env.DOHC_TEST_SCRATCH_ROOT = scratchRunRoot;
// The sentinel is how the row tells "nothing leaked" from "nothing looked".
// It is written before the tests and required afterwards; if it is missing the
// row never reached the tree the tests used, whatever the entry count says.
mkdirSync(scratchRunRoot, { recursive: true });
writeFileSync(join(scratchRunRoot, SCRATCH_SENTINEL), scratchRunId);
const storeImage = join(scratchRunRoot, "empty.db");
if (!policyOnly) process.env.DOHC_TEST_EMPTY_STORE_IMAGE = storeImage;
// The Markdown reader refuses a Node under a linked or shared-writable
// directory. Desktop-pinned POSIX targets use a private copy of the compiler's Node.
if (stagesReaderNode()) process.env.DOHC_READER_TEST_NODE = readerTestNode();

function run(cmd) {
  // shell:true so `cargo`/`cargo.exe` resolve identically under PowerShell,
  // Git Bash, and a Linux/WSL shell. stdio inherited so output streams live.
  const startedAt = Date.now();
  const res = spawnSync(cmd, { cwd: repoRoot, shell: true, stdio: "inherit" });
  return gateResult(res, startedAt);
}

async function runWithDownload(cmd) {
  // On a developer's machine a slow connection may finish, and stopping it could leave a lock behind.
  if (!process.env.CI) return run(cmd);
  const [command, ...args] = cmd.split(" ");
  const startedAt = Date.now();
  const res = await runDownloading(command, args, { cwd: repoRoot });
  return gateResult(res, startedAt);
}

function gateResult(res, startedAt) {
  const durationMs = Date.now() - startedAt;
  if (res.error) return { ok: false, code: null, error: res.error, durationMs };
  return { ok: res.status === 0, code: res.status, durationMs };
}

const gitReadFailures = [];
// Match the JS gate: invoke git directly in the checkout that ran each step.
// Git must be an executable; a Windows installation with only a .cmd shim is unsupported.
function captureGit(cmd) {
  try {
    return readGit(cmd.split(" ").slice(1), repoRoot);
  } catch (error) {
    gitReadFailures.push(error.message);
    return null;
  }
}

function toolAvailable(probe) {
  const res = spawnSync(probe, { cwd: repoRoot, shell: true, stdio: "ignore" });
  return !res.error && res.status === 0;
}

const required = [
  {
    name: "fixture drift",
    // The public-collection recovery test loads the relay's built runtime.
    cmd: `${preparedRuntime ? "" : "node packages/app-backend-runtime/scripts/build.mjs && "}node tools/rust-engine-program/check-fixture-drift.mjs`,
    skipCode: 2,
    skipReason: "yjs/tsx unavailable; fixture drift not checked",
  },
  { name: "fmt --check", cmd: `cargo ${fmtCheck.join(" ")}` },
  // `--locked` on every step that resolves dependencies: a CI substitute must
  // not rewrite Cargo.lock mid-run. Without it, `cargo build` over a stale
  // lock rewrites the file and the tree-provenance row fails — correctly, but
  // the reader gets a provenance refusal where a lockfile error was the fact.
  { name: "clippy -D warnings", cmd: `cargo ${clippy.join(" ")}` },
  {
    name: "test fixtures",
    cmd: 'cargo nextest run --locked --workspace --run-ignored only --no-tests=fail -E "binary_id(=dohc-engine-testkit::empty_store_image) & test(=prepare_empty_store_image)"',
  },
  // nextest schedules the workspace's ~73 test binaries in parallel where
  // `cargo test` runs them one at a time — measured, that was ~90% of the
  // gate's wall clock. It runs no doctests by design; the `doctests` row
  // below keeps them.
  {
    name: "test --workspace",
    cmd: `${stagesReaderNode() ? "node tools/rust-engine-program/reader-test-node.mjs && " : ""}cargo ${nextest.join(" ")} --no-fail-fast`,
  },
  // The reader regressions are ignored above because they need a real
  // reader. This builds one and runs exactly them, over the same build.
  { name: "reader tests", cmd: "node tools/rust-engine-program/reader-tests.mjs" },
  { name: "doctests", cmd: "node tools/rust-engine-program/doctests.mjs" },
  // Test builds enable fault hooks through testkit. Finish with the shipping
  // daemon so desktop preparation sees the default production features.
  {
    name: "build daemon",
    cmd: "cargo build --locked -p dohc-workspace-engine --bin dohc-workspace-engine",
  },
];

// Cost of the native-target probe: a check-build of dohc-engine-protocol and
// its dependencies. It is not free and not fully shared — the probe compiles
// the crate's default features while the clippy step below passes
// `--all-features`, so tokio and its dependencies are checked once for each
// feature set. Measured, the guard's own cost is one extra tokio check-build,
// seconds on a warm target dir. It runs first and unconditionally: a guard
// behind a flag no call site passes is not a guard.

// Optional supply-chain checks: run only when the tool is installed. Both download the advisory database.
const optional = [
  { name: "cargo-deny", probe: "cargo deny --version", cmd: "cargo deny check" },
  { name: "cargo-audit", probe: "cargo audit --version", cmd: "cargo audit" },
];

const results = [];
let failed = false;

// One reading per step boundary, not one before and one after the run. A tree
// that changes and changes back reads identical at the two ends, so endpoints
// alone certify an interval nothing observed.
//
// Each reading calls Git directly for HEAD, the worktree status including
// untracked files, and two bounded reads of this checkout's HEAD reflog.

// Where this checkout keeps its HEAD log. `--git-path` names the log of the
// worktree the run is in, not the main one, and answers relatively there and
// absolutely in a linked worktree — so it is resolved against the root the
// commands ran in. The path cannot move under a run, so it is asked once; its
// EXISTENCE is read at every reading, because a log removed mid-run is a run
// that stopped being able to see a HEAD that moved and came back.
const headLogPath = captureGit("git rev-parse --git-path logs/HEAD");
const hasHeadLog = () =>
  headLogPath === null ? null : existsSync(resolve(repoRoot, headLogPath.trim()));
const readTree = () => readTreeState(captureGit, hasHeadLog);

const readings = [{ step: "start", state: readTree() }];
const readTreeAfter = (step) => readings.push({ step, state: readTree() });

console.log(`\n== dohc Rust engine local checks ==`);
console.log(`host: ${platform()} ${arch()} (${release()})`);
console.log(`repo: ${repoRoot}`);
console.log(
  `budget: ${slot ? `${slot.name} of ${budget.slots}` : "uncapped (no slot root; single-tenant host)"}, ` +
    `${capsField}, incremental off`,
);
console.log(`tree at start: ${formatTreeState(readings[0].state)}\n`);

console.log(`\n--- native target ---`);
const nativeStartedAt = Date.now();
const native = verifyNativeTarget();
const nativeMs = Date.now() - nativeStartedAt;
if (native.ok) {
  console.log(`  rust cfg ${native.cfg} — matches the host.`);
} else {
  // cargo's full output first: its primary error sits above the tail.
  if (native.output) console.error(native.output);
  console.error(`  native target — FAILED: ${native.reason}`);
  failed = true;
}
results.push({
  name: "native target",
  status: native.ok ? "PASS" : "FAIL",
  reason: native.ok ? undefined : native.reason,
  durationMs: nativeMs,
});
readTreeAfter("native target");

// An unverified host makes every later result unattributable, so nothing else
// runs — and the expensive steps are the ones worth skipping.
const distributedSteps = new Set([
  "test fixtures",
  "test --workspace",
  "reader tests",
  "build daemon",
]);
for (const step of native.ok
  ? required.filter((step) => !policyOnly || !distributedSteps.has(step.name))
  : []) {
  console.log(`\n--- ${step.name} ---`);
  const r = run(step.cmd);
  // Read as soon as the command returns, before anything else can touch the
  // tree, so the interval this reading closes is the step's own.
  readTreeAfter(step.name);
  if (r.code === step.skipCode) {
    // A skipped required step is a FAIL: stamping PASS with a row missing is
    // exactly the blind spot this gate exists to prevent.
    console.error(
      `  ${step.name} — SKIPPED (${step.skipReason}) — required steps may not skip; install the missing dependency (\`pnpm install --frozen-lockfile\`) and rerun.`,
    );
    failed = true;
    results.push({
      name: step.name,
      status: "SKIP",
      reason: `${step.skipReason}; required step skipped → verdict FAIL`,
      durationMs: r.durationMs,
    });
    continue;
  }
  if (!r.ok) failed = true;
  results.push({
    name: step.name,
    status: r.ok ? "PASS" : "FAIL",
    durationMs: r.durationMs,
  });
  if (r.error) console.error(`  (spawn error: ${r.error.message})`);
}

for (const step of native.ok ? optional : []) {
  console.log(`\n--- ${step.name} ---`);
  if (!toolAvailable(step.probe)) {
    console.warn(
      `  ${step.name} not installed — SKIPPED (install with \`cargo install ${step.name} --locked\`).`,
    );
    // Nothing ran, so there is no interval to attribute to this step and no
    // reading to take: a boundary names the step that consumed the time
    // before it.
    results.push({ name: step.name, status: "SKIP" });
    continue;
  }
  const r = await runWithDownload(step.cmd);
  readTreeAfter(step.name);
  if (!r.ok) failed = true;
  results.push({
    name: step.name,
    status: r.ok ? "PASS" : "FAIL",
    durationMs: r.durationMs,
  });
  if (r.error) console.error(`  (spawn error: ${r.error.message})`);
}

console.log(`\n--- scratch leak ---`);
rmSync(storeImage, { force: true });
try {
  const scratch = await inspectScratchRun(scratchRunRoot);
  if (scratch.status === "FAIL") failed = true;
  // Printed on every run, so the count and the bytes stay visible long before
  // they trip a limit. It rides the row only on FAIL, because a passing
  // verdict's evidence line is `name=STATUS` rows and nothing else — a
  // free-form reason has no end a reader can find (require-ci-pass-verdict.mjs).
  console.log(`  ${scratch.status} — ${scratch.reason}`);
  results.push({
    name: "scratch leak",
    status: scratch.status,
    reason: scratch.status === "FAIL" ? scratch.reason : undefined,
  });
} catch (error) {
  failed = true;
  results.push({
    name: "scratch leak",
    status: "FAIL",
    reason: `scratch leak measurement failed: ${error instanceof Error ? error.message : String(error)}`,
  });
}

// Provenance closes the run: the series of readings is judged, and a step
// that straddled a change makes its own row and the rows after it
// unattributable — those checks read two trees, so the verdict describes
// neither.
const provenance = classifyTreeProvenance(readings);
if (provenance.status === "FAIL") failed = true;
// First row: it frames every row under it.
results.unshift({
  name: "tree provenance",
  status: provenance.status,
  reason: [provenance.reason, ...gitReadFailures].filter(Boolean).join("\n") || undefined,
});

// The stamp comes from the judgement, not from the opening reading: a run the
// classifier refused must not print a commit it cannot stand behind.
//
// The commit rides the platform field rather than a sixth `|` column: the
// evidence line's five fields are a parsed contract
// (`require-ci-pass-verdict.mjs`), and a FAIL row's free-form reason can
// already carry a `|`, so a trailing field could not be read back reliably.
const treeStamp = provenance.stamp;

const stamp = new Date().toISOString();
const summary = results
  .map((r) => `${r.name}=${r.status}${r.reason ? `[${r.reason}]` : ""}`)
  .join(" ");

// Per-step wall clock, in the human summary only: the evidence line's step
// rows are a parsed contract (`require-ci-pass-verdict.mjs`) that a PASS row
// may not decorate. The judgement rows (tree provenance, scratch leak) carry
// no duration because nothing timed ran for them.
const stepSeconds = (ms) => (ms === undefined ? "" : ` (${(ms / 1000).toFixed(1)}s)`);

console.log(`\n== summary ==`);
console.log(`  tree ${treeStamp}`);
for (const r of results) {
  console.log(
    `  ${r.status.padEnd(4)} ${r.name}${stepSeconds(r.durationMs)}${r.reason ? ` — ${r.reason}` : ""}`,
  );
}

const verdict = failed ? "FAIL" : "PASS";
if (resultPath) {
  mkdirSync(dirname(resultPath), { recursive: true });
  writeFileSync(
    resultPath,
    JSON.stringify(
      {
        version: 1,
        scope: "rust",
        part: policyOnly ? "policy" : "gate",
        commit: readings[0].state.head,
        verdict,
        steps: results,
        provenance,
      },
      null,
      2,
    ) + "\n",
  );
}
console.log(`\nEVIDENCE (paste into the pull request):`);
console.log(
  `- ${stamp} | ${policyOnly ? "run-rust-checks/policy" : "run-rust-checks"} | ${platform()}/${arch()} (rust cfg ${native.ok ? native.cfg : "UNVERIFIED"}, ${capsField}, head ${treeStamp}) | ${verdict} | ${summary}`,
);

process.exit(failed ? 1 : 0);
