import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  chmodSync,
  cpSync,
  mkdirSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { arch, platform } from "node:os";
import { RUST_ARCH, RUST_OS } from "../tools/rust-engine-program/native-target.mjs";

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceHeadLog = () =>
  execFileSync("git", ["rev-list", "--walk-reflogs", "--count", "HEAD"], {
    cwd: sourceRoot,
    encoding: "utf8",
  });
const originalHeadLog = sourceHeadLog();
const repoRoot = mkdtempSync(join(tmpdir(), "dohc-gate-repo-"));
try {
  cpSync(
    join(sourceRoot, "tools/rust-engine-program"),
    join(repoRoot, "tools/rust-engine-program"),
    { recursive: true },
  );
  cpSync(join(sourceRoot, ".gitignore"), join(repoRoot, ".gitignore"));
  // The gate names the macOS reader test Node from the shared Node pin table.
  mkdirSync(join(repoRoot, "apps/desktop/scripts"), { recursive: true });
  cpSync(
    join(sourceRoot, "apps/desktop/scripts/pinned-node.mjs"),
    join(repoRoot, "apps/desktop/scripts/pinned-node.mjs"),
  );
  mkdirSync(join(repoRoot, ".hooks"));
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "core.logAllRefUpdates", "true");
  git("config", "core.hooksPath", join(repoRoot, ".hooks"));
  git("config", "commit.gpgsign", "false");
  git("config", "user.name", "Gate fixture");
  git("config", "user.email", "gate-fixture@example.invalid");
  git("add", "--force", "tools", "apps", ".gitignore");
  git("commit", "-m", "Gate fixture");
  git("commit", "--allow-empty", "-m", "Second commit for the HEAD-move probe");
} catch (error) {
  rmSync(repoRoot, { recursive: true, force: true });
  throw error;
}
after(() => {
  try {
    assert.equal(
      sourceHeadLog(),
      originalHeadLog,
      "gate tests must not move the source checkout's HEAD",
    );
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
const gate = "tools/rust-engine-program/run-rust-checks.mjs";

// What the native-target probe must see to agree with this host, so the run
// gets past its first step and exercises every later boundary.
const cfgBlock = [
  "debug_assertions",
  `target_arch="${RUST_ARCH[arch()]}"`,
  'target_endian="little"',
  'target_env="gnu"',
  `target_os="${RUST_OS[platform()]}"`,
  'target_pointer_width="64"',
].join("\n");

/**
 * A PATH whose `cargo` and `node` return at once.
 *
 * `writes` is a path the stub creates the first time it runs — a tree change
 * made by something other than the gate, while the gate is between two
 * readings. `movesHead` moves HEAD one commit back and returns it, which
 * leaves what a `git checkout` away and back leaves and nothing else: two HEAD
 * reflog entries, with the commit, the worktree, and the index as they were.
 *
 * Both run through a helper script driven by `process.execPath` and an
 * absolute path, because `node` on PATH is one of the stubs.
 */
function stubToolchain({ writes, movesHead } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dohc-gate-stub-"));
  const cfgPath = join(dir, "cfg.txt");
  writeFileSync(cfgPath, `${cfgBlock}\n`);

  const probePath = join(dir, "move-head.mjs");
  if (movesHead) writeFileSync(probePath, headProbe);
  const probe = movesHead
    ? `"${process.execPath}" "${probePath}" "${join(dir, "moved.marker")}" "${repoRoot}"`
    : "";

  // Every stub invocation dumps its environment: the caps are a claim about
  // what the CHILD saw, and asserting only the strings the gate prints about
  // itself is how a replaced-not-merged child env shipped a vacuous
  // scratch-leak row once.
  const envDump = join(dir, "envdump.txt");
  const argsDump = join(dir, "commands.txt");
  const touch = writes ? writes.replaceAll("\\", "/") : "";
  const sh = [
    "#!/bin/sh",
    `env > "${envDump.replaceAll("\\", "/")}"`,
    `printf '%s\\n' "$*" >> "${argsDump.replaceAll("\\", "/")}"`,
    touch ? `[ -f "${touch}" ] || echo gate-stub > "${touch}"` : "",
    probe.replaceAll("\\", "/"),
    `cat "${cfgPath.replaceAll("\\", "/")}"`,
    "exit 0",
    "",
  ].join("\n");
  const cmd = [
    "@echo off",
    `set > "${envDump}"`,
    `echo %*>> "${argsDump}"`,
    touch ? `if not exist "${writes}" echo gate-stub > "${writes}"` : "",
    probe,
    `type "${cfgPath}"`,
    "exit /b 0",
    "",
  ].join("\r\n");

  for (const name of ["cargo", "node"]) {
    writeFileSync(join(dir, name), sh);
    chmodSync(join(dir, name), 0o755);
    writeFileSync(join(dir, `${name}.cmd`), cmd);
  }
  return dir;
}

// Runs once per stub, from inside a gate step: HEAD moves back one commit and
// returns. That writes two HEAD reflog entries and changes nothing else, so
// the readings on both sides of the step agree about the commit and the
// worktree, exactly as they would around a checkout that was undone.
//
// It moves rather than rewriting HEAD with the value it already holds, because
// that is a no-op on a DETACHED HEAD — `update-ref` writes an entry there only
// when the value changes. A gate run in a detached checkout (a bisect, a CI
// checkout of a sha) would have left this probe doing nothing and the test
// asserting against a run that never had a defect.
//
// Both entries belong to the disposable fixture repository. The developer's
// checkout and HEAD log are never changed by this probe.
const headProbe = `import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const [marker, repoRoot] = process.argv.slice(2);
if (existsSync(marker)) process.exit(0);
writeFileSync(marker, "moved\\n");
const git = (...args) =>
  spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
const head = git("rev-parse", "HEAD").stdout.trim();
const message = "rust-gate-artifact test probe";
try {
  git("update-ref", "-m", message, "HEAD", head + "~1");
} finally {
  git("update-ref", "-m", message, "HEAD", head);
}
`;

/**
 * Where the stub writes, to make the tree change this test is about. It has to
 * be inside the repo, because git has to see it — so it is named for the run
 * that makes it. A fixed name is shared state between two `pnpm test`
 * processes in one checkout: either can delete the other's probe before the
 * gate reads it, which fails the regression test that proves the gate works.
 */
const probePath = () =>
  join(repoRoot, `.dohc-gate-wiring-probe-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);

function claim(path) {
  if (existsSync(path)) {
    throw new Error(
      `refusing to use ${path} as the wiring probe: it already exists, and this test removes only what it created`,
    );
  }
  return path;
}

const withPath = (dir) => ({
  ...process.env,
  PATH: dir ? `${dir}${platform() === "win32" ? ";" : ":"}${process.env.PATH}` : process.env.PATH,
});

function runGate(stubDir, extraEnv = {}, args = []) {
  // The gate takes a build slot before its first step (build-slot.mjs). A
  // private root keeps a suite run from holding a real lane's slot, and a
  // zero disk floor keeps the suite runnable on a low-disk machine.
  const slotRoot = mkdtempSync(join(tmpdir(), "dohc-gate-slots-"));
  try {
    const res = spawnSync(process.execPath, [gate, ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...withPath(stubDir),
        DOHC_BUILD_SLOT_ROOT: slotRoot,
        DOHC_GATE_DISK_FLOOR_GB: "0",
        ...extraEnv,
      },
    });
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    return {
      code: res.status,
      summary: out.slice(out.indexOf("== summary ==")),
      evidence: (out.match(/^- .*\| run-rust-checks(?:\/policy)? \|.*$/m) ?? [""])[0],
    };
  } finally {
    rmSync(slotRoot, { recursive: true, force: true });
  }
}

test("the caps and the scratch root reach every cargo child", () => {
  const stub = stubToolchain();
  try {
    // Inherited thread caps that differ change the evidence line; the split
    // case has its own test below.
    const run = runGate(stub, { RUST_TEST_THREADS: undefined, NEXTEST_TEST_THREADS: undefined });

    // What the child actually received, not what the gate printed about
    // itself. DOHC_TEST_SCRATCH_ROOT is the one the scratch-leak row depends
    // on: without it the tests write elsewhere and the row inspects an empty
    // tree.
    const child = readFileSync(join(stub, "envdump.txt"), "utf8");
    assert.match(child, /CARGO_INCREMENTAL=0/);
    assert.match(child, /CARGO_BUILD_JOBS=\d+/);
    assert.match(child, /RUST_TEST_THREADS=\d+/);
    assert.match(child, /NEXTEST_TEST_THREADS=\d+/);
    assert.match(child, /DOHC_TEST_SCRATCH_ROOT=./);

    assert.match(run.evidence, /, jobs \d+, test-threads \d+, head /);
  } finally {
    rmSync(stub, { recursive: true, force: true });
  }
});

test("the gate refuses to start under the disk floor, naming it", () => {
  const stub = stubToolchain();
  const slotRoot = mkdtempSync(join(tmpdir(), "dohc-gate-slots-"));
  try {
    const res = spawnSync(process.execPath, [gate], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...withPath(stub),
        DOHC_BUILD_SLOT_ROOT: slotRoot,
        // No volume has this much free space; the refusal must name the
        // floor, per "Show agents the limits they hit".
        DOHC_GATE_DISK_FLOOR_GB: "9999999",
      },
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /below the 9999999 GB floor/);
    assert.match(res.stderr, /DOHC_GATE_DISK_FLOOR_GB/);
  } finally {
    rmSync(stub, { recursive: true, force: true });
    rmSync(slotRoot, { recursive: true, force: true });
  }
});

test("a tree changed under the gate is refused, and never stamped", () => {
  // The stub writes into the worktree the first time it runs — another
  // process editing the checkout while the gate's first step runs. Nothing
  // here waits or sleeps: the change is made by the step itself, so it is
  // always between the opening reading and the next one.
  const probe = claim(probePath());
  const stub = stubToolchain({ writes: probe });
  try {
    const run = runGate(stub);
    assert.equal(existsSync(probe), true, "the stub must have changed the tree");

    assert.match(run.summary, /FAIL tree provenance/);
    assert.match(run.summary, /changed during `native target`/);
    assert.match(run.summary, /dohc-gate-wiring-probe/);

    assert.match(run.summary, /^== summary ==\r?\n {2}tree UNATTRIBUTABLE\r?\n/);
    assert.doesNotMatch(run.summary.split("\n")[1], /clean|dirty/);
    assert.match(run.evidence, / head UNATTRIBUTABLE\)/);

    assert.match(run.evidence, /\| FAIL \|/);
    assert.notEqual(run.code, 0);
  } finally {
    rmSync(probe, { force: true });
    rmSync(stub, { recursive: true, force: true });
  }
});

test("a HEAD moved and returned inside one step is refused", () => {
  // The case a boundary reading cannot reach on its own: HEAD moves and comes
  // back while the step runs, and reads the same commit on both sides of it.
  // `git status` is identical too, so the only witness is the HEAD reflog the
  // gate now reads. This holds on a detached HEAD as well as an attached one,
  // which is why the probe moves HEAD instead of rewriting it in place.
  const stub = stubToolchain({ movesHead: true });
  try {
    const run = runGate(stub);

    assert.match(run.summary, /FAIL tree provenance/);
    // Git can expose one or both ref updates in HEAD's worktree reflog. The
    // contract is that any recorded update makes the run unattributable, not
    // that every Git host records the same count.
    assert.match(run.summary, /HEAD was updated [1-9]\d* time(?:s)? during `native target`/);

    assert.match(run.summary, /^== summary ==\r?\n {2}tree UNATTRIBUTABLE\r?\n/);
    assert.match(run.evidence, / head UNATTRIBUTABLE\)/);
    assert.match(run.evidence, /\| FAIL \|/);
    assert.notEqual(run.code, 0);
  } finally {
    rmSync(stub, { recursive: true, force: true });
  }
});

test("policy-only skips build daemon while keeping doctests and policy checks", () => {
  const stub = stubToolchain();
  try {
    const policy = runGate(stub, {}, ["--prepared-runtime", "--policy-only"]);
    assert.equal(policy.code, 0, policy.summary);
    assert.match(policy.evidence, /doctests=PASS/);
    assert.doesNotMatch(policy.evidence, /build daemon=/);
    const commands = readFileSync(join(stub, "commands.txt"), "utf8").trim().split(/\r?\n/);
    assert.equal(
      commands.some((cmd) => cmd.includes("test --locked --workspace --doc")),
      true,
    );
    assert.equal(
      commands.some((cmd) => cmd.includes("build --locked -p dohc-workspace-engine")),
      false,
    );
  } finally {
    rmSync(stub, { recursive: true, force: true });
  }
});
