import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sourceFingerprint } from "./build.mjs";
import { desktopProofTags, postgres, readSelfHostNativeProof } from "./verify.mjs";
import { selectedGates } from "./selection.mjs";
import { repoRoot, run } from "./process.mjs";
import { createPrepareFixture } from "./prepare-fixture.mjs";
import { copyFlakyFixture } from "./flaky-fixture.mjs";

// Native tests include these files from outside crates; the daemon never does.
const nativeTestFixtures = [
  "packages/excalidraw-scene/fixtures/canonical-json.json",
  "packages/live-session-contract/src/liveObjectBinding.vectors.json",
  "packages/live-session-contract/vectors/live-update-admission-vectors.json",
  "packages/security-contract/vectors/share-grant-vectors.json",
  "packages/workspace-contracts/src/relayValues.ts",
  "packages/workspace-fs/text-media-cases.json",
  "services/sync-relay/relay-error-codes.json",
  "tools/rust-engine-program/capture-fixtures.json",
  "tools/rust-engine-program/capture-goldens.json",
  "tools/rust-engine-program/ydoc-replay-fixtures.json",
  "tools/rust-engine-program/ydoc-replay-goldens.json",
];

function withFixedCompilerIdentity(action) {
  const original = childProcess.execFileSync;
  childProcess.execFileSync = (command, ...args) =>
    command === "rustc" ? Buffer.from("fixture rustc") : original(command, ...args);
  syncBuiltinESMExports();
  try {
    return action();
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
}

test("desktop proofs require each restart proof, smoke, onboarding, the agent sign-in, the owner open, the New page Edit link, the new note format and the two-computer conflict test on every platform", () => {
  const restart = [
    "@restart-durability-idle-external",
    "@restart-durability-overlapping-typing",
    "@restart-durability-capture-before-reopen",
    "@restart-durability-person-agent",
  ];
  const everywhere = [
    "@verification-smoke",
    "@canvas-cutover-home",
    "@canvas-cutover-shares",
    ...restart,
    "@self-host-onboarding",
    "@share-link-agent-sign-in",
    "@live-owner-open",
    "@new-page-edit-link",
    "@new-note-format",
    "@two-computer-drag",
    "@two-computer-conflict",
  ];
  for (const platform of ["win32", "linux", "darwin"]) {
    assert.deepEqual(desktopProofTags({ platform }), {
      selected: everywhere,
      required: everywhere,
    });
  }
});

test("native proof evidence rejects skips, wrong binaries, and incomplete delivery", () => {
  const output = mkdtempSync(join(tmpdir(), "dohc-native-proof-verdict-"));
  const executable = join(output, "engine"),
    sha256 = "a".repeat(64),
    path = join(output, "self-host-live-fixture");
  mkdirSync(path);
  const tests = {
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
  };
  const proof = {
    verdict: "PASS",
    executable,
    sha256,
    results: {
      ownerDelivery: {
        restartPreservedDraft: true,
        concurrentOwnerAndNamedEditsMerged: true,
        idleOwnerPulledRecipientEdit: true,
      },
      settledAndPublished: { ordinaryOwnerReadMatched: true },
    },
  };
  const write = (report = tests, evidence = proof) => {
    writeFileSync(join(output, "vitest.json"), JSON.stringify(report));
    writeFileSync(join(path, "result.json"), JSON.stringify(evidence));
  };
  try {
    write();
    assert.equal(readSelfHostNativeProof(output, executable, sha256).sha256, sha256);
    write({ ...tests, numTotalTests: 5, numPassedTests: 5 });
    assert.equal(readSelfHostNativeProof(output, executable, sha256).tests.passed, 5);
    // Missing or non-integer counters compare equal or slip past `< 1`, so they must fail too.
    for (const delta of [
      { numPendingTests: 1 },
      { numTotalTests: 0, numPassedTests: 0 },
      { success: false },
      { numTodoTests: 1 },
      { numTotalTests: 5, numPassedTests: 4 },
      { numTotalTests: undefined, numPassedTests: undefined },
      { numTotalTests: "5", numPassedTests: "5" },
      { numTotalTests: 1.5, numPassedTests: 1.5 },
    ]) {
      write({ ...tests, ...delta });
      assert.throws(() => readSelfHostNativeProof(output, executable, sha256), /mandatory test/);
    }
    for (const delta of [
      { sha256: "b".repeat(64) },
      { executable: join(output, "different") },
      { results: {} },
      { acceptance: "diagnostic only" },
    ]) {
      write(tests, { ...proof, ...delta });
      assert.throws(() => readSelfHostNativeProof(output, executable, sha256), /prepared engine/);
    }
    write();
    rmSync(join(path, "result.json"));
    assert.throws(() => readSelfHostNativeProof(output, executable, sha256), /ENOENT/);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("doctor requires a disk measurement only when a build budget is configured", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-doctor-disk-"));
  const put = (path, contents) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };
  try {
    put("package.json", '{"type":"module","engines":{"pnpm":"11.20.0"}}');
    put("apps/desktop/package.json", "{}");
    put("scripts/verification/build.mjs", "export const preparedStatus=()=>true;");
    put(
      "scripts/verification/process.mjs",
      "import {resolve} from 'node:path';export const repoRoot=resolve(import.meta.dirname,'../..');export const git=args=>args[0]==='rev-parse'?'fixture-commit':'';",
    );
    put("node_modules/pnpm/index.js", "exports.version='11.20.0';");
    for (const name of ["electron", "playwright"])
      put(`node_modules/${name}/package.json`, '{"version":"fixture"}');
    put("node_modules/electron/path.txt", "fixture-runtime");
    put("node_modules/electron/dist/fixture-runtime", "fixture");
    copyFileSync(
      new URL("./doctor.mjs", import.meta.url),
      join(root, "scripts/verification/doctor.mjs"),
    );
    mkdirSync(join(root, "tools/rust-engine-program"), { recursive: true });
    copyFileSync(
      new URL("../../tools/rust-engine-program/build-slot.mjs", import.meta.url),
      join(root, "tools/rust-engine-program/build-slot.mjs"),
    );
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      let measurement;
      fs.statfsSync=()=>{
        if(measurement===null)throw new Error('fixture disk probe unavailable');
        return {bsize:1024**3,bavail:measurement};
      };
      cp.execFileSync=(command)=>{
        assert.ok(['pwsh.exe','rustc','cargo'].includes(command),'unexpected external probe: '+command);
        return command==='pwsh.exe'?'7.6.5':'fixture-toolchain';
      };
      syncBuiltinESMExports();
      const {doctor}=await import('./scripts/verification/doctor.mjs');
      process.env.CI='true';
      for(const [floor,free,expected] of [[null,null,'PENDING'],[40,null,'FAIL'],[0,null,'FAIL'],[40,39,'FAIL'],[40,41,'PASS']]) {
        if(floor===null) {delete process.env.DOHC_BUILD_SLOT_ROOT;delete process.env.DOHC_GATE_DISK_FLOOR_GB;}
        else {process.env.DOHC_BUILD_SLOT_ROOT='fixture-slots';process.env.DOHC_GATE_DISK_FLOOR_GB=String(floor);}
        measurement=free;
        const result=doctor();
        assert.equal(result.checks.find(check=>check.name==='disk').state,expected,JSON.stringify({floor,free}));
        assert.ok(result.checks.filter(check=>check.name!=='disk').every(check=>check.state==='PASS'));
      }
      cp.execFileSync=command=>{assert.equal(command,'pwsh.exe','unrelated native tool probe');return '7.6.5';};
      syncBuiltinESMExports();
      measurement=1;
      fs.rmSync('node_modules/electron',{recursive:true,force:true});
      fs.rmSync('node_modules/playwright',{recursive:true,force:true});
      const selective=doctor({engine:false,desktop:false,browser:false});
      assert.ok(selective.checks.every(check=>check.state!=='FAIL'));
      assert.ok(!selective.checks.some(check=>['rustc','cargo','electron','playwright','engine build','desktop build'].includes(check.name)));
    `,
      ],
      { cwd: root, encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [signal, status] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  test(`queued preparation ${signal} removes its lock without touching occupied slots`, () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-prepare-queue-"));
    try {
      createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
      copyFileSync(
        new URL("../../tools/rust-engine-program/build-slot.mjs", import.meta.url),
        join(root, "tools/rust-engine-program/build-slot.mjs"),
      );
      const slots = join(root, ".dohc-dev/slots");
      const owner = JSON.stringify({ pid: process.pid, start: new Date().toISOString() });
      for (let index = 1; index <= 4; index++) {
        const slot = join(slots, `build-slot-${index}`);
        mkdirSync(slot, { recursive: true });
        writeFileSync(join(slot, "owner.json"), owner);
      }
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import cp from 'node:child_process';
        import {syncBuiltinESMExports} from 'node:module';
        const exec=cp.execFileSync;
        cp.execFileSync=(command,...args)=>command==='rustc'?Buffer.from('fixture rustc'):exec(command,...args);
        syncBuiltinESMExports();
        const log=console.log;
        console.log=(...args)=>{
          log(...args);
          if (String(args[0]).includes('waiting for a build slot:')) {
            queueMicrotask(()=>{
              if (process.platform === 'win32') {
                // Node cannot deliver a native catchable signal to itself on Windows.
                // Emit the event, and emulate default termination only when unhandled.
                if (!process.emit('${signal}')) process.exit(${status});
              } else process.kill(process.pid, '${signal}');
            });
          }
        };
        try { await (await import('./scripts/verification/build.mjs')).prepare(); }
        catch (error) { console.error(error.message); }
      `,
        ],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 20_000,
          env: { ...process.env, DOHC_BUILD_SLOT_ROOT: slots, DOHC_GATE_DISK_FLOOR_GB: "0" },
        },
      );
      assert.equal(result.error, undefined);
      assert.match(result.stdout, /waiting for a build slot:/);
      assert.equal(
        existsSync(join(root, ".dohc-dev/verification/build.json.lock")),
        false,
        result.stderr,
      );
      assert.equal(result.status, status, result.stderr);
      const calls = readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map(JSON.parse);
      assert.deepEqual(
        calls.map(({ command }) => command),
        ["pnpm"],
      );
      for (let index = 1; index <= 4; index++) {
        assert.equal(readFileSync(join(slots, `build-slot-${index}`, "owner.json"), "utf8"), owner);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("standalone preparation installs frozen dependencies before building, sealing, or reuse", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-prepare-install-"));
  try {
    const invoke = createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
    mkdirSync(join(root, "apps/desktop/resources/cli-bin"), { recursive: true });
    for (const name of ["dohc", "dohc-mcp"])
      writeFileSync(join(root, "apps/desktop/resources/cli-bin", name), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
    const output = join(root, ".dohc-dev/verification");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "install.log"), "verifier install output");
    const first = invoke();
    assert.equal(first.error, undefined);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(join(output, "install.log"), "utf8"), "verifier install output");
    assert.equal(
      readFileSync(join(output, "prepare-install.log"), "utf8"),
      "preparation install output",
    );
    assert.match(first.stdout, /"desktopPrepared":true/);
    assert.equal(readFileSync(join(root, "apps/desktop/dist/built.txt"), "utf8"), "new-lock");
    const calls = () =>
      readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(calls()[0], {
      command: "pnpm",
      args: ["install", "--frozen-lockfile", "--config.confirm-modules-purge=false"],
    });
    const initialCalls = calls().length;
    writeFileSync(join(root, "node_modules/installed.txt"), "stale-again");
    const reused = invoke();
    assert.equal(reused.status, 0, reused.stderr);
    assert.match(reused.stdout, /reuse desktop/);
    assert.equal(readFileSync(join(root, "node_modules/installed.txt"), "utf8"), "new-lock");
    assert.equal(calls().length, initialCalls + 1);
    assert.deepEqual(calls().at(-1), {
      command: "pnpm",
      args: ["install", "--frozen-lockfile", "--config.confirm-modules-purge=false"],
    });
    const installed = invoke({ install: false });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /reuse desktop/);
    assert.equal(
      calls().length,
      initialCalls + 1,
      "the canonical verifier can reuse its completed frozen install",
    );
    rmSync(join(root, ".dohc-dev/verification/build.json"));
    const failed = invoke({ failInstall: true });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /frozen install rejected/);
    assert.equal(calls().length, initialCalls + 2);
    assert.equal(existsSync(join(root, ".dohc-dev/verification/build.json")), false);
    assert.equal(existsSync(join(root, ".dohc-dev/verification/build.json.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vendored native edits invalidate preparation and rebuild the engine", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-prepare-vendor-"));
  try {
    const invoke = createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
    mkdirSync(join(root, "vendor/yrs/src"), { recursive: true });
    const vendor = join(root, "vendor/yrs/src/lib.rs");
    writeFileSync(vendor, "original native source");
    execFileSync("git", ["add", "vendor"], { cwd: root });
    const run = (options) => {
      const result = invoke(options);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    };
    const options = { platform: "win32" };
    assert.equal(run(options).enginePrepared, true);
    const original = JSON.parse(
      readFileSync(join(root, ".dohc-dev/verification/build.json"), "utf8"),
    ).engine.source;
    writeFileSync(vendor, "changed native source");
    assert.equal(run({ ...options, statusOnly: true }).enginePrepared, false);
    assert.equal(run(options).enginePrepared, true);
    const updated = JSON.parse(
      readFileSync(join(root, ".dohc-dev/verification/build.json"), "utf8"),
    ).engine.source;
    assert.notEqual(updated, original);
    const calls = readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(calls.filter(({ command }) => command === "cargo").length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepared desktop checks staged compiler bytes on Windows x64, Apple silicon macOS, and Linux", () => {
  for (const [platform, arch] of [
    ["win32", "x64"],
    ["darwin", "arm64"],
    ["linux", "arm"],
  ]) {
    const supported =
      platform === "win32"
        ? arch === "x64"
        : platform === "darwin"
          ? arch === "arm64"
          : arch !== "arm";
    const root = mkdtempSync(join(tmpdir(), "dohc-prepare-compiler-"));
    try {
      const invoke = createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
      mkdirSync(join(root, "apps/desktop/resources/cli-bin"), { recursive: true });
      for (const name of ["dohc", "dohc-mcp"])
        writeFileSync(join(root, "apps/desktop/resources/cli-bin", name), "launcher", {
          mode: 0o755,
        });
      const run = (options) => {
        const result = invoke({ platform, arch, ...options });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
      };
      assert.equal(run().desktopPrepared, true);
      const compiler = join(root, "apps/desktop/resources/app-compiler");
      mkdirSync(compiler, { recursive: true });
      writeFileSync(join(compiler, "built.txt"), "changed compiler");
      assert.equal(
        run({ statusOnly: true }).desktopPrepared,
        !supported,
        `${platform}/${arch} changed compiler`,
      );
      rmSync(compiler, { recursive: true });
      assert.equal(
        run({ statusOnly: true }).desktopPrepared,
        !supported,
        `${platform}/${arch} missing compiler`,
      );
      assert.equal(run().desktopPrepared, true);
      const calls = readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.equal(
        calls.filter(
          ({ command, args }) =>
            command === "pnpm" && args[0] === "--filter" && args[1] === "@dohc/desktop",
        ).length,
        supported ? 2 : 1,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

for (const kind of ["engine", "desktop"])
  test(`${kind} source identity scopes environment settings to its build and ignores build parallelism`, () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-env-kind-"));
    try {
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      const exec=cp.execFileSync;
      cp.execFileSync=(command,...args)=>command==='rustc'?Buffer.from('fixture rustc'):exec(command,...args);
      syncBuiltinESMExports();
      import {sourceFingerprint} from ${JSON.stringify(new URL("./build.mjs", import.meta.url).href)};
      const root=process.argv[1];
      const kind=process.argv[2];
      const settings={
        engine:['RUSTFLAGS','CARGO_ENCODED_RUSTFLAGS','CARGO_BUILD_RUSTFLAGS','CARGO_PROFILE_DEV_DEBUG',
          'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS','CARGO_INCREMENTAL','RUSTC_WRAPPER','RUSTDOCFLAGS',
          'CC','CXX','AR','CFLAGS','CXXFLAGS'],
        desktop:['VITE_FIXTURE','NODE_ENV','ESBUILD_BINARY_PATH','DOHC_POSTHOG_KEY','DOHC_POSTHOG_HOST','DOHC_DESKTOP_DIST'],
        // Build parallelism changes neither build's output.
        neither:['CARGO_BUILD_JOBS'],
      };
      for(const [owner,names] of Object.entries(settings)) for(const name of names) {
        delete process.env[name];
        const absent=sourceFingerprint(kind,root,[]);
        process.env[name]='fixture-one';
        const created=sourceFingerprint(kind,root,[]);
        assert.equal(created!==absent,kind===owner,name+' creation for '+kind);
        process.env[name]='fixture-two';
        const edited=sourceFingerprint(kind,root,[]);
        assert.equal(edited!==created,kind===owner,name+' edit for '+kind);
        delete process.env[name];
        assert.equal(sourceFingerprint(kind,root,[]),absent,name+' removal for '+kind);
        if(process.platform==='win32' && ['RUSTFLAGS','CARGO_ENCODED_RUSTFLAGS','ESBUILD_BINARY_PATH'].includes(name)) {
          const mixed=name.toLowerCase();
          process.env[mixed]='fixture-one';
          assert.equal(sourceFingerprint(kind,root,[]),created,mixed+' normalized casing');
          delete process.env[mixed];
        }
      }
    `,
          root,
          kind,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test("source identity changes for dirty, untracked, deleted, and ignored build configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-provenance-"));
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  try {
    git(["init"]);
    mkdirSync(join(root, "apps/desktop"), { recursive: true });
    const source = join(root, "apps/desktop/main.ts");
    writeFileSync(join(root, ".gitignore"), ".env.local\n");
    writeFileSync(source, "original");
    git(["add", "."]);
    const original = sourceFingerprint("desktop", root);
    writeFileSync(source, "changed");
    assert.notEqual(sourceFingerprint("desktop", root), original);
    writeFileSync(source, "original");
    assert.equal(sourceFingerprint("desktop", root), original);
    const added = join(root, "apps/desktop/extra.ts");
    writeFileSync(added, "new import");
    assert.notEqual(sourceFingerprint("desktop", root), original);
    rmSync(added);
    rmSync(source);
    assert.notEqual(sourceFingerprint("desktop", root), original);
    writeFileSync(source, "original");
    writeFileSync(join(root, "apps/desktop/.env.local"), "VITE_FIXTURE=one");
    git(["check-ignore", "apps/desktop/.env.local"]);
    const configured = sourceFingerprint("desktop", root);
    writeFileSync(join(root, "apps/desktop/.env.local"), "VITE_FIXTURE=two");
    assert.notEqual(sourceFingerprint("desktop", root), configured);
    const previousDebug = process.env.VITE_FIXTURE_DEBUG;
    try {
      process.env.VITE_FIXTURE_DEBUG = "0";
      const withoutDebug = sourceFingerprint("desktop", root);
      process.env.VITE_FIXTURE_DEBUG = "2";
      assert.notEqual(sourceFingerprint("desktop", root), withoutDebug);
    } finally {
      if (previousDebug === undefined) delete process.env.VITE_FIXTURE_DEBUG;
      else process.env.VITE_FIXTURE_DEBUG = previousDebug;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [kind, configurations] of Object.entries({
  desktop: [
    [".npmrc", "shared-workspace-lockfile=true\n", "shared-workspace-lockfile=false\n"],
    ["apps/desktop/.env.local", "VITE_FIXTURE=one\n", "VITE_FIXTURE=two\n"],
  ],
  engine: [[".cargo/config.toml", "[build]\njobs = 1\n", "[build]\njobs = 2\n"]],
}))
  test(`${kind} source identity tracks tool configuration regardless of Git state`, () =>
    withFixedCompilerIdentity(() => {
      for (const ignored of [false, true]) {
        const root = mkdtempSync(join(tmpdir(), "dohc-build-config-"));
        const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
        try {
          git(["init"]);
          mkdirSync(join(root, ".cargo"));
          mkdirSync(join(root, "apps/desktop"), { recursive: true });
          const excludes = join(root, ".git/info/exclude");
          writeFileSync(
            excludes,
            ignored ? configurations.map(([name]) => name).join("\n") + "\n" : "",
          );
          git(["config", "core.excludesFile", excludes]);
          for (const [name, first, second] of configurations) {
            const path = join(root, name);
            mkdirSync(dirname(path), { recursive: true });
            const fingerprint = () => sourceFingerprint(kind, root);
            const absent = fingerprint();
            writeFileSync(path, first);
            if (ignored) git(["check-ignore", name]);
            else
              assert.equal(git(["ls-files", "--others", "--exclude-standard", "--", name]), name);
            const created = fingerprint();
            assert.notEqual(created, absent, `${name} creation (ignored=${ignored})`);
            writeFileSync(path, second);
            const edited = fingerprint();
            assert.notEqual(edited, created, `${name} edit (ignored=${ignored})`);
            rmSync(path);
            assert.equal(fingerprint(), absent, `${name} disappearance (ignored=${ignored})`);

            writeFileSync(path, first);
            git(["add", "--force", "--", name]);
            assert.equal(fingerprint(), created, `${name} staged creation (ignored=${ignored})`);
            writeFileSync(path, second);
            assert.equal(fingerprint(), edited, `${name} unstaged edit (ignored=${ignored})`);
            git(["add", "--force", "--", name]);
            assert.equal(fingerprint(), edited, `${name} staged edit (ignored=${ignored})`);
            rmSync(path);
            assert.equal(fingerprint(), absent, `${name} unstaged deletion (ignored=${ignored})`);
            git(["add", "--update", "--", name]);
            assert.equal(fingerprint(), absent, `${name} staged deletion (ignored=${ignored})`);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }));

// The Rust and JavaScript selection. The Android, editing-together, and Windows package filters have their own tests.
const localGates = (files, workflow) => {
  const { rust, js } = selectedGates(files, workflow);
  return { rust, js };
};

test("gate selection follows workflow inputs, including shared and gate implementation files", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  assert.deepEqual(selectedGates(["docs/guide.md"], workflow), {
    rust: false,
    js: false,
    android: false,
    together: false,
    windows: false,
  });
  for (const image of ["library", "mailbox", "day", "night", "folder"]) {
    assert.equal(
      selectedGates(["apps/site/public/" + image + ".png"], workflow).windows,
      true,
      image,
    );
  }
  assert.deepEqual(localGates(["apps/desktop/src/main.ts"], workflow), {
    rust: false,
    js: true,
  });
  assert.deepEqual(localGates(["patches/prosemirror-view@1.42.2.patch"], workflow), {
    rust: true,
    js: true,
  });
  assert.deepEqual(localGates([".config/nextest.toml"], workflow), { rust: true, js: false });
  assert.deepEqual(
    localGates(["packages/excalidraw-scene/fixtures/canonical-json.json"], workflow),
    { rust: true, js: true },
  );
  for (const file of [
    "examples/fundraiser/backend.ts",
    "examples/stock-orders/schema.sql",
    "examples/accounting/books.tsx",
    "examples/lightbox/studio.tsx",
    "examples/tournament/index.tsx",
    "examples/hex-tactics/index.tsx",
    "examples/quant-workbench/workbench.tsx",
    "examples/team-roadmap/roadmap/operations.js",
  ]) {
    assert.deepEqual(localGates([file], workflow), { rust: false, js: true }, file);
  }
  for (const file of [
    "crates/example/src/lib.rs",
    "pnpm-lock.yaml",
    ".github/workflows/pr-checks.yml",
    ".gitignore",
    "tools/rust-engine-program/build-slot.mjs",
    "scripts/verification/verify.mjs",
    "scripts/verification/verification-matrix.test.mjs",
    "scripts/verification/ordered-delivery-fixture.test.mjs",
    ".cargo/config.toml",
    "package.json",
    "pnpm-workspace.yaml",
    ".npmrc",
    "packages/security-contract/src/effectivePolicy.ts",
    "packages/workspace-contracts/src/collections.ts",
    "packages/workspace-core/src/paths.ts",
    "packages/workspace-auth/src/session.ts",
    "packages/service-http/src/runtime.ts",
    "packages/app-backend-runtime/src/child.ts",
    "examples/fundraiser/package.json",
    "examples/stock-orders/tsconfig.json",
    "apps/desktop/package.json",
    "tsconfig.base.json",
  ]) {
    assert.deepEqual(localGates([file], workflow), { rust: true, js: true }, file);
  }
});

test("shared native test fixtures select the Rust gate", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of nativeTestFixtures)
    assert.equal(selectedGates([file], workflow).rust, true, file);
});

test("a docs-only PR records clean provenance without code tools, while dirty heads and forced gates still fail", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-no-code-gate-"));
  const git = (args) =>
    execFileSync(
      "git",
      [
        "-c",
        `core.hooksPath=${join(root, "no-hooks")}`,
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Verification Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();
  try {
    copyFlakyFixture(root);
    for (const file of [
      "scripts/verification/verify.mjs",
      "scripts/verification/ticket-evidence.mjs",
      "scripts/verification/queue.mjs",
      "scripts/verification/queue-supervisor.mjs",
      "scripts/verification/timing.mjs",
      "scripts/verification/build.mjs",
      "scripts/verification/process.mjs",
      "scripts/verification/doctor.mjs",
      "scripts/verification/cancellation.mjs",
      "scripts/verification/js-tests.mjs",
      "scripts/verification/selection.mjs",
      "scripts/verification/admission.mjs",
      "scripts/verification/rust-reuse.mjs",
      "scripts/verification/linux.mjs",
      "tools/rust-engine-program/build-slot.mjs",
      "tools/rust-engine-program/tree-provenance.mjs",
      "tools/rust-engine-program/git-read.mjs",
      "tools/rust-engine-program/gate-commands.mjs",
      "tools/rust-engine-program/require-ci-pass-verdict.mjs",
      "apps/desktop/scripts/require-e2e-engine.mjs",
      ".github/workflows/pr-checks.yml",
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      copyFileSync(join(repoRoot, file), join(root, file));
    }
    writeFileSync(join(root, ".gitignore"), ".agent-artifacts/\n.dohc-dev/\n");
    writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
    writeFileSync(join(root, "apps/desktop/package.json"), "{}\n");
    git(["init"]);
    git(["config", "core.logAllRefUpdates", "true"]);
    git(["add", "."]);
    git(["commit", "-m", "Fixture base"]);
    const base = git(["rev-parse", "HEAD"]);
    mkdirSync(join(root, "docs"));
    const document = join(root, "docs/guide.md");
    writeFileSync(document, "Documentation only.\n");
    git(["add", "."]);
    git(["commit", "-m", "Document the fixture"]);
    const head = git(["rev-parse", "HEAD"]);
    const require = createRequire(join(repoRoot, "apps/desktop/package.json"));
    const childScript = `
      import assert from "node:assert/strict";
      import childProcess from "node:child_process";
      import { rmSync, readdirSync, readFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const exec = childProcess.execFileSync;
      const spawn = childProcess.spawnSync;
      const fault = process.env.FIXTURE_PROVENANCE_FAULT;
      const target = fault.split(":")[1];
      let changed = false;
      let failures = 0;
      childProcess.execFileSync = (command, ...args) => {
        if (command !== "git") throw new Error("Unavailable code tool: " + command);
        return exec(command, ...args);
      };
      childProcess.spawnSync = (command, ...args) => {
        if (command !== "git") throw new Error("Unavailable code tool: " + command);
        const matches = target === "log-path" ? args[0].includes("--git-path")
          : args[0][0] === target && (target !== "rev-parse" || args[0][1] === "HEAD");
        if (matches && (fault.startsWith("persistent:") || fault.startsWith("transient:") && failures === 0)) {
          failures += 1;
          return {status:128,stderr:"Permission denied: fixture config failure " + failures};
        }
        if (fault === "path-recovery" && failures < 4 && args[0].includes("--git-path")) {
          failures += 1;
          return {status:128,stderr:"Fixture cannot resolve the HEAD log path"};
        }
        const result = spawn(command, ...args);
        if (!changed && args[0][0] === "reflog") {
          changed = true;
          if (fault === "removed-log") rmSync(".git/logs/HEAD");
          if (fault === "returned-head") {
            const config = ["-c", "core.hooksPath=no-hooks", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
            exec("git", [...config, "update-ref", "-m", "fixture away", "HEAD", ${JSON.stringify(base)}]);
            exec("git", [...config, "update-ref", "-m", "fixture back", "HEAD", ${JSON.stringify(head)}]);
          }
        }
        return result;
      };
      childProcess.spawn = command => { throw new Error("Unavailable code tool: " + command); };
      syncBuiltinESMExports();
      const { verify } = await import("./scripts/verification/verify.mjs");
      if (fault === "path-recovery") await assert.rejects(verify(process.argv.slice(1)), /Fixture cannot resolve the HEAD log path/);
      if (fault.startsWith("persistent:")) {
        await assert.rejects(verify(process.argv.slice(1)), /Permission denied: fixture config failure 4/);
        const directory = readdirSync(".agent-artifacts/verification").sort().at(-1);
        const report = JSON.parse(readFileSync(".agent-artifacts/verification/" + directory + "/result.json"));
        assert.equal(report.verdict, "FAIL");
        assert.match(report.error, /Permission denied: fixture config failure 4/);
        if (target === "rev-list" || target === "reflog") {
          assert.equal(report.provenance.status, "FAIL");
          assert.equal(report.provenance.stamp, "UNATTRIBUTABLE");
        }
        assert.ok(report.timings.some(row => row.verdict === "FAIL" && /Permission denied/.test(row.error)));
        console.log(JSON.stringify(report));
        process.exit(0);
      }
      const report = await verify(process.argv.slice(1));
      console.log(JSON.stringify(report));
    `;
    const invoke = (extra = [], fault = "") =>
      spawnSync(
        process.execPath,
        ["--input-type=module", "-e", childScript, "pr", "--base", base, ...extra],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 120_000,
          env: {
            ...process.env,
            NODE_PATH: dirname(dirname(require.resolve("js-yaml/package.json"))),
            DOHC_BUILD_SLOT_ROOT: join(root, "slots"),
            FIXTURE_PROVENANCE_FAULT: fault,
          },
        },
      );
    const clean = invoke();
    assert.equal(clean.error, undefined);
    assert.equal(clean.status, 0, clean.stderr);
    const report = JSON.parse(clean.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(report.verdict, "PASS");
    assert.equal(report.commit, head);
    assert.equal(report.provenance.status, "PASS");
    assert.equal(report.dirty, false);
    assert.deepEqual(report.gates, {
      rust: false,
      js: false,
      android: false,
      together: false,
      windows: false,
    });
    assert.deepEqual(report.ciEvidence, []);
    assert.deepEqual(report.steps, []);
    assert.ok(report.seconds >= 0 && report.startedAt && report.finishedAt);
    assert.deepEqual(
      report.timings.map((phase) => phase.name),
      ["selection", "checkout", "source-check:finish"],
    );
    assert.equal(report.doctor, undefined);
    assert.equal(report.build, undefined);
    assert.match(report.reason, /No code gate applies/);

    for (const target of ["status", "reflog"]) {
      for (const behavior of ["transient", "persistent"]) {
        const result = invoke([], behavior + ":" + target);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)).verdict,
          behavior === "transient" ? "PASS" : "FAIL",
        );
      }
    }

    const headLog = join(root, ".git/logs/HEAD");
    const originalLog = readFileSync(headLog);
    for (const [fault, reason] of [
      ["removed-log", /keeps no HEAD reflog/],
      ["returned-head", /HEAD was updated 2 times/],
    ]) {
      try {
        const refused = invoke([], fault);
        assert.equal(refused.error, undefined);
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr, reason);
      } finally {
        writeFileSync(headLog, originalLog);
      }
    }
    const recovered = invoke([], "path-recovery");
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout.trim().split(/\r?\n/).at(-1)).verdict, "PASS");

    writeFileSync(document, "Dirty documentation.\n");
    const dirty = invoke();
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /Commit the worktree/);
    writeFileSync(document, "Documentation only.\n");
    const forced = invoke(["--job", "rust"]);
    assert.notEqual(forced.status, 0);
    assert.match(
      forced.stderr,
      process.platform === "win32"
        ? /Unavailable code tool: pwsh\.exe/
        : /Unavailable code tool: rustc/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Postgres retries a throttled image pull once and propagates the last failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [stderr, attempts] of [
    ["docker: toomanyrequests: Rate exceeded", 2],
    ["docker: access denied", 1],
  ]) {
    const failures = [];
    const command = async (_docker, args) => {
      if (args[0] === "rm") return;
      assert.equal(args[0], "run");
      const error = Object.assign(new Error(stderr), {
        commandExitFailure: true,
        exitCode: 125,
        stderr,
      });
      failures.push(error);
      throw error;
    };
    const rejected = assert.rejects(
      postgres("unused-output", command),
      (error) => error === failures.at(-1),
    );
    await new Promise(setImmediate);
    t.mock.timers.runAll();
    await rejected;
    assert.equal(failures.length, attempts);
  }
});

test("Postgres startup rejection cleans its created container and preserves startup and cleanup failures", async () => {
  for (const cleanupFails of [false, true]) {
    const startupError = new Error("docker run timed out after creating its container");
    const calls = [];
    const containers = new Set();
    let ownedName;
    const command = async (executable, args, options) => {
      assert.equal(executable, "docker");
      calls.push({ args, options });
      if (args[0] === "run") {
        assert.equal(
          args[args.indexOf("--health-cmd") + 1],
          "pg_isready -h 127.0.0.1 -U dohc -d dohc",
        );
        assert.equal(args[args.indexOf("--health-start-period") + 1], "90s");
        assert.equal(args[args.indexOf("--health-start-interval") + 1], "1s");
        ownedName = args[args.indexOf("--name") + 1];
        containers.add(ownedName);
        throw startupError;
      }
      assert.deepEqual(args, ["rm", "--force", "--volumes", ownedName]);
      if (cleanupFails) throw new Error("Docker cleanup is unavailable");
      containers.delete(ownedName);
      return { stdout: ownedName };
    };
    await assert.rejects(postgres("unused-output", command), (error) => {
      assert.equal(error, startupError);
      if (cleanupFails)
        assert.match(
          error.cleanupError,
          /Could not remove verification Postgres.*Docker cleanup is unavailable/,
        );
      else assert.equal(error.cleanupError, undefined);
      return true;
    });
    assert.match(ownedName, /^dohc-verify-[a-f0-9-]+$/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.at(-1), "public.ecr.aws/docker/library/postgres:17-alpine");
    assert.equal(calls[1].options.timeoutMs, 30_000);
    assert.match(calls[1].options.log, /postgres-stop\.log$/);
    assert.equal(containers.has(ownedName), cleanupFails);
  }
});

test(
  "a stalled command times out, stops its process, and retains its output",
  { timeout: 30_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "dohc-command-timeout-"));
    const log = join(root, "timeout.log");
    let child;
    const timeoutMs = 1000;
    // The mocked deadline expires only once the command has printed, so a loaded
    // host cannot time it out before the output the test checks for exists.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => {
      if (child?.exitCode === null && child.signalCode === null) child.kill();
    });
    try {
      await assert.rejects(
        run(
          process.execPath,
          ["-e", "console.log('waiting-for-service');setInterval(() => {}, 1000)"],
          {
            log,
            timeoutMs,
            onSpawn: (spawned) => {
              child = spawned;
              let stdout = "";
              spawned.stdout.on("data", function ready(chunk) {
                stdout += chunk;
                if (!stdout.includes("waiting-for-service")) return;
                spawned.stdout.off("data", ready);
                t.mock.timers.tick(timeoutMs);
              });
            },
          },
        ),
        new RegExp(`timed out after ${timeoutMs}ms`),
      );
      assert.ok(
        child.exitCode !== null || child.signalCode !== null,
        "the timed-out process must have exited",
      );
      assert.match(readFileSync(log, "utf8"), /waiting-for-service/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
