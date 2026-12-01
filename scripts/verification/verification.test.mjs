import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildEnvironment,
  directoryFingerprint,
  engineArtifactMatches,
  hashFile,
  repairOwnedEngineExecutable,
  sourceFingerprint,
} from "./build.mjs";
import {
  checkClass,
  expectedTests,
  flagReading,
  IOS_UI_CLASSES,
  IOS_UI_EXCLUSIONS,
} from "./ios-ui.mjs";
import {
  changedFiles,
  ciEvidence,
  desktopProofCommand,
  desktopProofTags,
  postgres,
  readSelfHostNativeProof,
  takeRunnerDatabase,
} from "./verify.mjs";
import { selectedGates } from "./selection.mjs";
import { repoRoot, run } from "./process.mjs";
import { requireE2eEngine } from "../../apps/desktop/scripts/require-e2e-engine.mjs";
import { createPrepareFixture } from "./prepare-fixture.mjs";
import { runEarlyCloseDebugFixture } from "./debug-fixture.mjs";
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

test("desktop proof gets an isolated display only on headless Linux", () => {
  const args = ["--config", "apps/desktop/playwright.config.ts", "--grep", "@verification-smoke"];
  const direct = [process.execPath, ["apps/desktop/scripts/run-playwright.mjs", ...args]];
  assert.deepEqual(desktopProofCommand(args, { platform: "linux", env: {} }), [
    "xvfb-run",
    ["-a", direct[0], ...direct[1]],
  ]);
  for (const platform of ["win32", "darwin"])
    assert.deepEqual(desktopProofCommand(args, { platform, env: {} }), direct);
  assert.deepEqual(
    desktopProofCommand(args, { platform: "linux", env: { DISPLAY: ":99" } }),
    direct,
  );
  assert.deepEqual(
    desktopProofCommand(args, { platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }),
    direct,
  );
});

test("desktop proofs require each restart proof, smoke, onboarding, the agent sign-in, the owner open, the New page Edit link, the new note format and the two-computer Collection tests everywhere and the pixel baseline on Windows", () => {
  const restart = [
    "@restart-durability-idle-external",
    "@restart-durability-overlapping-typing",
    "@restart-durability-capture-before-reopen",
    "@restart-durability-person-agent",
  ];
  const everywhere = [
    "@verification-smoke",
    ...restart,
    "@self-host-onboarding",
    "@share-link-agent-sign-in",
    "@live-owner-open",
    "@new-page-edit-link",
    "@new-note-format",
    "@two-computer-drag",
    "@two-computer-conflict",
  ];
  assert.deepEqual(desktopProofTags({ platform: "win32" }), {
    selected: [...everywhere, "@states-page"],
    required: [...everywhere, "@states-baselines"],
  });
  for (const platform of ["linux", "darwin"]) {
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

test(
  "Windows setup uses pnpm.cmd and stops after failed or missing installation",
  { skip: process.platform !== "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-setup-windows-"));
    const put = (path, contents) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), contents);
    };
    try {
      put("apps/desktop/package.json", "{}");
      put(
        "tools/rust-engine-program/git-read.mjs",
        readFileSync(new URL("../../tools/rust-engine-program/git-read.mjs", import.meta.url)),
      );
      for (const name of ["setup.mjs", "process.mjs", "windows-command.mjs", "windows-job.ps1"]) {
        mkdirSync(join(root, "scripts/verification"), { recursive: true });
        copyFileSync(
          new URL(`./${name}`, import.meta.url),
          join(root, "scripts/verification", name),
        );
      }
      put(
        "apps/desktop/scripts/ensure-electron-installed.mjs",
        "import {writeFileSync} from 'node:fs';writeFileSync('electron-ran', 'yes');",
      );
      put(
        "scripts/verification/doctor.mjs",
        "import {writeFileSync} from 'node:fs';writeFileSync('doctor-ran', 'yes');",
      );
      put("bin/pnpm.ps1", "throw 'Setup must use the command shim, not the PowerShell shim.'");
      const pwsh = execFileSync("where.exe", ["pwsh.exe"], { encoding: "utf8" })
        .trim()
        .split(/\r?\n/)[0];
      const env = { ...process.env };
      for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
      env.PATH = [
        join(root, "bin"),
        dirname(pwsh),
        join(process.env.SystemRoot, "System32"),
        join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0"),
      ].join(";");
      for (const exitCode of [0, 23, null]) {
        for (const path of ["electron-ran", "doctor-ran", "install-args", "bin/pnpm.cmd"])
          rmSync(join(root, path), { force: true });
        if (exitCode !== null)
          put("bin/pnpm.cmd", `@echo off\r\necho %* > install-args\r\nexit /b ${exitCode}\r\n`);
        const result = spawnSync(process.execPath, ["scripts/verification/setup.mjs"], {
          cwd: root,
          env,
          encoding: "utf8",
          timeout: 30_000,
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, exitCode === 0 ? 0 : 1, result.stdout + result.stderr);
        assert.equal(existsSync(join(root, "electron-ran")), exitCode === 0);
        assert.equal(existsSync(join(root, "doctor-ran")), exitCode === 0);
        if (exitCode !== null)
          assert.equal(
            readFileSync(join(root, "install-args"), "utf8").trim(),
            "install --frozen-lockfile --config.confirm-modules-purge=false",
          );
        if (exitCode === 23) assert.match(result.stderr, /failed \(23\)/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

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

test("engine-only readiness validates the native artifact without requiring a desktop build", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-engine-only-ready-"));
  try {
    createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import {writeFileSync,copyFileSync,mkdirSync,linkSync,rmSync} from 'node:fs';
      import {dirname} from 'node:path';
      import {syncBuiltinESMExports} from 'node:module';
      const exec=cp.execFileSync;
      cp.execFileSync=(command,...args)=>command==='rustc'?Buffer.from('fixture rustc'):exec(command,...args);
      syncBuiltinESMExports();
      const {prepare,assertPrepared,assertIndependentStagedEngine,enginePath,stagedEnginePath}=await import('./scripts/verification/build.mjs');
      delete process.env.DOHC_TEST_ENGINE_BINARY;
      await prepare({engineOnly:true});
      assert.ok(assertPrepared({engineOnly:true}).engine.artifact);
      assert.throws(()=>assertPrepared(),/does not match/);
      mkdirSync(dirname(stagedEnginePath),{recursive:true});
      copyFileSync(enginePath,stagedEnginePath);
      assertIndependentStagedEngine();
      writeFileSync(enginePath,'changed artifact');
      assert.throws(()=>assertPrepared({engineOnly:true}),/does not match/);
      process.env.DOHC_TEST_ENGINE_BINARY=stagedEnginePath;
      assert.ok(assertPrepared({engineOnly:true}).engine.artifact);
      writeFileSync(stagedEnginePath,'corrupt staged artifact');
      assert.throws(()=>assertPrepared({engineOnly:true}),/does not match/);
      rmSync(stagedEnginePath);
      linkSync(enginePath,stagedEnginePath);
      assert.throws(()=>assertIndependentStagedEngine(),/independent staged engine copy/);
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

test("command text decodes UTF-8 across pipe chunks while retaining raw log bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-utf8-pipes-"));
  try {
    const log = join(root, "output.log");
    const result = await run(
      process.execPath,
      ["-e", `process.stdout.write(JSON.stringify({path:'雪/😀'}));process.stderr.write('é診断');`],
      {
        log,
        quietStdout: true,
        timeoutMs: 20_000,
        onSpawn: (child) => {
          for (const stream of [child.stdout, child.stderr]) {
            const emit = stream.emit;
            stream.emit = function (event, ...args) {
              if (event !== "data") return emit.call(this, event, ...args);
              for (const byte of args[0]) emit.call(this, "data", Buffer.from([byte]));
              return true;
            };
          }
        },
      },
    );
    assert.deepEqual(JSON.parse(result.stdout), { path: "雪/😀" });
    assert.equal(result.stderr, "é診断");
    const bytes = readFileSync(log);
    assert.equal(bytes.includes(Buffer.from(result.stdout)), true);
    assert.equal(bytes.includes(Buffer.from(result.stderr)), true);
    assert.equal(bytes.includes(Buffer.from("�")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("command decoders flush incomplete final UTF-8 without altering log bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-utf8-flush-"));
  try {
    const log = join(root, "output.log");
    const result = await run(
      process.execPath,
      [
        "-e",
        "process.stdout.write(Buffer.from([0xe2,0x82]));process.stderr.write(Buffer.from([0xc3]));",
      ],
      {
        log,
        quietStdout: true,
        timeoutMs: 20_000,
      },
    );
    assert.equal(result.stdout, "�");
    assert.equal(result.stderr, "�");
    const bytes = readFileSync(log);
    assert.equal(bytes.length, 3);
    assert.equal(bytes.includes(Buffer.from([0xe2, 0x82])), true);
    assert.equal(bytes.includes(0xc3), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("debug retains evidence when the app or child closes during startup", () => {
  for (const closed of ["app", "child"]) {
    const result = runEarlyCloseDebugFixture(new URL("./debug.mjs", import.meta.url), closed);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Evidence retained at/);
    assert.deepEqual(result.files.sort(), [
      "desktop.jsonl",
      "instance.json",
      "last-screen.png",
      "trace.zip",
    ]);
  }
});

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

test("preparation builds and reuses the share viewer, rebuilding missing or stale assets", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-prepare-viewer-"));
  try {
    const invoke = createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
    mkdirSync(join(root, "apps/desktop/resources/cli-bin"), { recursive: true });
    for (const name of ["dohc", "dohc-mcp"])
      writeFileSync(join(root, "apps/desktop/resources/cli-bin", name), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
    const viewer = join(root, "services/share-web/viewer");
    const calls = () =>
      readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse)
        .filter(({ args }) => args[1] === "@dohc/share-web");
    const prepare = () => {
      const result = invoke();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /"desktopPrepared":true/);
      assert.equal(readFileSync(join(viewer, "dist/index.html"), "utf8"), "viewer");
      assert.equal(readFileSync(join(viewer, "dist/assets/viewer.js"), "utf8"), "viewer script");
    };
    prepare();
    assert.equal(calls().length, 1);
    prepare();
    assert.equal(calls().length, 1, "unchanged viewer is reused");
    rmSync(join(viewer, "dist/index.html"));
    prepare();
    assert.equal(calls().length, 2, "missing entry point is rebuilt");
    writeFileSync(join(viewer, "dist/assets/viewer.js"), "stale script");
    prepare();
    assert.equal(calls().length, 3, "changed assets are rebuilt");
    writeFileSync(join(viewer, "main.ts"), "changed viewer source");
    prepare();
    assert.equal(calls().length, 4, "changed viewer source is rebuilt");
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

test("preparation reuses artifacts across proof edits and rebuilds for production inputs", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-prepare-production-"));
  try {
    createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
    mkdirSync(join(root, "apps/desktop/resources/cli-bin"), { recursive: true });
    for (const name of ["dohc", "dohc-mcp"])
      writeFileSync(join(root, "apps/desktop/resources/cli-bin", name), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import {appendFileSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
      import {dirname} from 'node:path';
      import {syncBuiltinESMExports} from 'node:module';
      const exec=cp.execFileSync;
      cp.execFileSync=(command,...args)=>command==='rustc'?Buffer.from('fixture rustc'):exec(command,...args);
      syncBuiltinESMExports();
      for(const name of ['CARGO_PROFILE_DEV_OPT_LEVEL','VITE_FIXTURE'])delete process.env[name];
      const {prepare,preparedStatus,sourceFingerprint,enginePath,receiptPath}=await import('./scripts/verification/build.mjs');
      const put=(path,text)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,text);};
      const edit=path=>()=>appendFileSync(path,'// changed\\n');
      const git=(...args)=>exec('git',['-c','core.hooksPath=no-hooks','-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'}).trim();
      const receipt=()=>existsSync(receiptPath)?JSON.parse(readFileSync(receiptPath,'utf8')):{};
      const builds=()=>{
        const calls=existsSync('.dohc-dev/calls.jsonl')?readFileSync('.dohc-dev/calls.jsonl','utf8').trim().split(/\\r?\\n/).map(JSON.parse):[];
        return {engine:calls.filter(({command})=>command==='cargo').length,desktop:calls.filter(({args})=>args[1]==='@dohc/desktop').length};
      };
      async function expectBuilds(name,rebuilt){
        const before=builds(),previous=receipt();
        await prepare();
        for(const kind of ['engine','desktop']){
          assert.equal(builds()[kind]-before[kind],rebuilt.includes(kind)?1:0,name+' builds '+kind);
          if(!rebuilt.includes(kind))assert.deepEqual(receipt()[kind],previous[kind],name+' keeps the '+kind+' receipt');
        }
      }
      put('.git/info/exclude','.cargo/\\napps/desktop/.env.production.local\\n');
      for(const path of ['crates/dohc-engine-files/src/floor.rs','crates/dohc-engine-files/src/pathFoldData.json','vendor/yrs-0.27.3/src/lib.rs',
        'Cargo.toml','Cargo.lock','rust-toolchain.toml','packages/ydoc-projection/src/projection.test.ts','apps/desktop/src/renderer/App.tsx',
        'packages/collection-views/src/table/Table.test.tsx','apps/desktop/scripts/stage-app-compiler.mjs','services/share-web/viewer/src/main.tsx',
        'patches/prosemirror-view@1.42.2.patch','pnpm-workspace.yaml','scripts/verification/verification.test.mjs','tools/perf-profiling/run-profiles.mjs',
        'scripts/verification/windows-command.mjs','scripts/verification/windows-job.ps1','tools/rust-engine-program/git-read.mjs'])put(path,'original\\n');
      git('add','.');git('commit','-m','Inputs');
      await expectBuilds('first preparation',['engine','desktop']);
      const origin=receipt(),commit=git('rev-parse','HEAD');
      for(const kind of ['engine','desktop']){
        assert.equal(origin[kind].source,sourceFingerprint(kind));
        assert.match(origin[kind].production,/^[a-f0-9]{64}$/);
        assert.equal(origin[kind].commit,commit);
      }

      for(const [path,provenance] of [['scripts/verification/verification.test.mjs',['engine','desktop']],['tools/perf-profiling/run-profiles.mjs',['desktop']]]){
        const before=Object.fromEntries(['engine','desktop'].map(kind=>[kind,sourceFingerprint(kind)]));
        edit(path)();git('commit','-am','Edit '+path);
        for(const kind of ['engine','desktop'])assert.equal(sourceFingerprint(kind)!==before[kind],provenance.includes(kind),path+' '+kind+' provenance');
        await expectBuilds(path,[]);
      }
      assert.notEqual(git('rev-parse','HEAD'),commit);
      assert.deepEqual(receipt(),origin,'reuse keeps the original source, commit, and build time');

      // A projection test is engine provenance that no build consumes. A root
      // lockfile is a shared production input of every build.
      for(const [path,rebuilt] of [['packages/ydoc-projection/src/projection.test.ts',[]],['pnpm-lock.yaml',['engine','desktop']]]){
        const before=sourceFingerprint('engine');
        edit(path)();
        assert.notEqual(sourceFingerprint('engine'),before,path+' engine provenance');
        await expectBuilds(path,rebuilt);
      }

      for(const [operation,change] of [['creation',path=>put(path,'original\\n')],['edit',path=>edit(path)()],['deletion',path=>rmSync(path)]]){
        let before=sourceFingerprint('engine');
        for(const path of ${JSON.stringify(nativeTestFixtures)}){
          change(path);
          const after=sourceFingerprint('engine');
          assert.notEqual(after,before,path+' '+operation+' changes native proof provenance');
          before=after;
          assert.equal(preparedStatus('engine'),true,path+' '+operation+' keeps the daemon');
          await expectBuilds(path+' '+operation,path==='services/sync-relay/relay-error-codes.json'?['desktop']:[]);
        }
      }

      for(const [name,change,rebuilt] of [
        ['native source',edit('crates/dohc-engine-files/src/floor.rs'),['engine']],
        ['embedded path folding data',edit('crates/dohc-engine-files/src/pathFoldData.json'),['engine']],
        ['vendored source',edit('vendor/yrs-0.27.3/src/lib.rs'),['engine']],
        ['native source creation',()=>put('crates/dohc-engine-files/src/added.rs','// added\\n'),['engine']],
        ['native source deletion',()=>rmSync('crates/dohc-engine-files/src/added.rs'),['engine']],
        // Root files are shared production inputs of every build.
        ...['Cargo.toml','Cargo.lock','rust-toolchain.toml'].map(path=>[path,edit(path),['engine','desktop']]),
        ['ignored Cargo configuration',()=>put('.cargo/config.toml','[build]\\njobs = 1\\n'),['engine']],
        ['Rust environment',()=>{process.env.CARGO_PROFILE_DEV_OPT_LEVEL='1';},['engine']],
        ['Rust environment removal',()=>{delete process.env.CARGO_PROFILE_DEV_OPT_LEVEL;},['engine']],
        ['scanned renderer test creation',()=>put('apps/desktop/src/renderer/Added.test.tsx','<div className="w-[123457px]"/>\\n'),['desktop']],
        ['scanned renderer test deletion',()=>rmSync('apps/desktop/src/renderer/Added.test.tsx'),['desktop']],
        ['renderer source',edit('apps/desktop/src/renderer/App.tsx'),['desktop']],
        // Only a renderer stylesheet's @source scan would retain this test; the fixture has none.
        ['collection view test',edit('packages/collection-views/src/table/Table.test.tsx'),[]],
        ['staging script',edit('apps/desktop/scripts/stage-app-compiler.mjs'),['desktop']],
        ['viewer source',edit('services/share-web/viewer/src/main.tsx'),['desktop']],
        ['ignored production environment',()=>put('apps/desktop/.env.production.local','VITE_FIXTURE=one\\n'),['desktop']],
        ['workspace configuration',edit('pnpm-workspace.yaml'),['engine','desktop']],
        ['Vite environment',()=>{process.env.VITE_FIXTURE='one';},['desktop']],
        ['Vite environment removal',()=>{delete process.env.VITE_FIXTURE;},['desktop']],
      ]){change();await expectBuilds(name,rebuilt);}

      for(const path of ['scripts/verification/process.mjs','scripts/verification/windows-command.mjs','scripts/verification/windows-job.ps1',
        'tools/rust-engine-program/build-slot.mjs','tools/rust-engine-program/git-read.mjs','apps/desktop/scripts/require-e2e-engine.mjs']){
        const before={engine:sourceFingerprint('engine'),desktop:sourceFingerprint('desktop')};
        edit(path)();
        for(const kind of ['engine','desktop'])assert.notEqual(sourceFingerprint(kind),before[kind],path+' changes '+kind+' provenance');
        await expectBuilds('preparation recipe '+path,['engine','desktop']);
        for(const kind of ['engine','desktop'])assert.equal(receipt()[kind].source,sourceFingerprint(kind),path+' records the '+kind+' source');
      }

      const patchSources={engine:sourceFingerprint('engine'),desktop:sourceFingerprint('desktop')};
      edit('patches/prosemirror-view@1.42.2.patch')();
      assert.notEqual(sourceFingerprint('desktop'),patchSources.desktop,'dependency patch changes desktop provenance');
      assert.equal(sourceFingerprint('engine'),patchSources.engine,'dependency patch leaves engine provenance');
      // Patches are shared production inputs, so the engine rebuilds without new provenance.
      await expectBuilds('dependency patch',['engine','desktop']);
      assert.equal(receipt().desktop.source,sourceFingerprint('desktop'),'the rebuilt desktop records the patched source');

      writeFileSync(enginePath,'corrupt engine');
      await expectBuilds('changed engine bytes',['engine']);
      const old=receipt();
      for(const kind of ['engine','desktop'])delete old[kind].production;
      writeFileSync(receiptPath,JSON.stringify(old));
      await expectBuilds('receipt without production identity',['engine','desktop']);
      await expectBuilds('unchanged checkout',[]);
    `,
      ],
      { cwd: root, encoding: "utf8", timeout: 300_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("proof edits during preparation reject full source provenance", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-prepare-provenance-"));
  try {
    const invoke = createPrepareFixture(root, new URL("./build.mjs", import.meta.url), {
      commit: false,
    });
    mkdirSync(join(root, "apps/desktop/resources/cli-bin"), { recursive: true });
    for (const name of ["dohc", "dohc-mcp"])
      writeFileSync(join(root, "apps/desktop/resources/cli-bin", name), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
    const adapter = join(root, "scripts/verification/process.mjs");
    writeFileSync(
      adapter,
      readFileSync(adapter, "utf8").replace(
        "export async function run(",
        "async function fixtureRun(",
      ) +
        `
      import {rmSync} from 'node:fs';
      export async function run(command,args,options) {
        const marker=join(repoRoot,'.dohc-dev/edit-during-cargo');
        if(command==='cargo' && existsSync(marker)) { appendFileSync(join(repoRoot,readFileSync(marker,'utf8')),'// changed\\n'); rmSync(marker); }
        return fixtureRun(command,args,options);
      }
    `,
    );
    for (const path of [
      "scripts/verification/verification.test.mjs",
      "tools/perf-profiling/run-profiles.mjs",
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "original\n");
    }
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "commit.gpgsign=false",
        "-c",
        `core.hooksPath=${join(root, "no-hooks")}`,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Provenance fixture",
      ],
      { cwd: root, stdio: "ignore" },
    );
    const receiptPath = join(root, ".dohc-dev/verification/build.json");
    const receipt = () => JSON.parse(readFileSync(receiptPath, "utf8"));
    const cargoBuilds = () =>
      readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map(JSON.parse)
        .filter(({ command }) => command === "cargo").length;
    const enginePath = join(
      root,
      "target/debug",
      `dohc-workspace-engine${process.platform === "win32" ? ".exe" : ""}`,
    );
    const first = invoke();
    assert.equal(first.status, 0, first.stderr);
    for (const [path, reason] of [
      // The rebuilt engine's own source changes.
      ["scripts/verification/verification.test.mjs", /engine inputs changed during the build/],
      // Only the reused desktop's source changes.
      ["tools/perf-profiling/run-profiles.mjs", /desktop inputs changed during preparation/],
    ]) {
      const previous = receipt(),
        builds = cargoBuilds();
      writeFileSync(enginePath, "corrupt engine");
      writeFileSync(join(root, ".dohc-dev/edit-during-cargo"), path);
      const failed = invoke();
      assert.notEqual(failed.status, 0, path);
      assert.match(failed.stderr, reason);
      assert.equal(cargoBuilds(), builds + 1, path);
      assert.deepEqual(
        receipt().desktop,
        previous.desktop,
        `${path} keeps the reused desktop receipt`,
      );
      if (path.startsWith("scripts/"))
        assert.deepEqual(receipt().engine, previous.engine, `${path} records no engine receipt`);
      const reused = invoke();
      assert.equal(reused.status, 0, reused.stderr);
      assert.match(reused.stdout, /reuse engine[\s\S]*reuse desktop/);
      assert.equal(cargoBuilds(), builds + 1, path);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepared desktop checks staged compiler bytes on Windows x64, Apple silicon macOS, and Linux", () => {
  for (const [platform, arch] of [
    ["win32", "x64"],
    ["win32", "arm64"],
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["linux", "x64"],
    ["linux", "arm64"],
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

test(
  "POSIX prepared desktop rejects CLI execute drift and restages unchanged launcher bytes",
  { skip: process.platform === "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-cli-mode-"));
    try {
      createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
      const directory = join(root, "apps/desktop/resources/cli-bin");
      mkdirSync(directory, { recursive: true });
      for (const name of ["dohc", "dohc-mcp"])
        writeFileSync(join(directory, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      // The adapter models build-cli-bin.mjs's explicit chmod on both generated launchers.
      const adapter = join(root, "scripts/verification/process.mjs");
      const source = readFileSync(adapter, "utf8");
      assert.ok(source.includes("export async function run("));
      writeFileSync(
        adapter,
        source.replace("export async function run(", "async function fixtureRun(") +
          `
      export async function run(command,args,options) {
        const result=await fixtureRun(command,args,options);
        if(command==='pnpm' && args[0]==='--filter')
          for(const name of ['dohc','dohc-mcp']) chmodSync(join(repoRoot,'apps/desktop/resources/cli-bin',name),0o755);
        return result;
      }
    `,
      );
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import {chmodSync,readFileSync} from 'node:fs';
      import {join} from 'node:path';
      import {syncBuiltinESMExports} from 'node:module';
      const exec=cp.execFileSync;
      cp.execFileSync=(command,...args)=>command==='rustc'?Buffer.from('fixture rustc'):exec(command,...args);
      syncBuiltinESMExports();
      const {prepare,preparedStatus,hashFile,receiptPath}=await import('./scripts/verification/build.mjs');
      await prepare();
      assert.equal(preparedStatus('desktop'),true);
      for(const name of ['dohc','dohc-mcp']) {
        const launcher=join(process.cwd(),'apps/desktop/resources/cli-bin',name);
        const bytes=hashFile(launcher);
        const receipt=JSON.parse(readFileSync(receiptPath,'utf8'));
        assert.equal(cp.spawnSync(launcher).status,0);
        chmodSync(launcher,0o644);
        assert.equal(hashFile(launcher),bytes);
        assert.equal(cp.spawnSync(launcher).error?.code,'EACCES');
        assert.equal(preparedStatus('desktop',receipt),false,name+' must not be reusable');
        await prepare();
        assert.equal(cp.spawnSync(launcher).status,0);
        assert.equal(hashFile(launcher),bytes);
        assert.equal(preparedStatus('desktop'),true);
        assert.equal(JSON.parse(readFileSync(receiptPath,'utf8')).desktop.artifact,receipt.desktop.artifact);
      }
    `,
        ],
        { cwd: root, encoding: "utf8", timeout: 20_000 },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("engine source identity includes the real compiler identity and rejects compiler drift", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-toolchain-identity-"));
  try {
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      import {sourceFingerprint} from ${JSON.stringify(new URL("./build.mjs", import.meta.url).href)};
      const root=process.argv[1], original=cp.execFileSync;
      let compiler;
      cp.execFileSync=(command,...args)=>{
        if(command!=='rustc')return original(command,...args);
        assert.deepEqual(args[0],['-vV']);
        compiler=original(command,...args);
        return compiler;
      };
      syncBuiltinESMExports();
      const before=sourceFingerprint('engine',root);
      assert.ok(compiler.length>0,'The real compiler must answer its identity probe');
      cp.execFileSync=(command,...args)=>command==='rustc'?Buffer.concat([compiler,Buffer.from('changed compiler')]):original(command,...args);
      syncBuiltinESMExports();
      assert.notEqual(sourceFingerprint('engine',root),before);
      cp.execFileSync=(command,...args)=>command==='rustc'?compiler:original(command,...args);
      syncBuiltinESMExports();
      assert.equal(sourceFingerprint('engine',root),before);
    `,
        root,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source fingerprints follow the host's environment key casing", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-env-key-"));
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
      const upper='CARGO_PROFILE_DEV_OPT_LEVEL';
      const mixed='Cargo_Profile_Dev_Opt_Level';
      delete process.env[upper]; delete process.env[mixed];
      process.env[mixed]='0';
      const before=sourceFingerprint('engine',root,[]);
      process.env[mixed]='1';
      const after=sourceFingerprint('engine',root,[]);
      if(process.platform==='win32') {
        assert.equal(process.env[upper],'1');
        assert.notEqual(before,after);
        delete process.env[mixed]; process.env[upper]='1';
        assert.equal(sourceFingerprint('engine',root,[]),after);
      } else {
        assert.equal(before,after);
        process.env[upper]='1';
        assert.notEqual(sourceFingerprint('engine',root,[]),after);
      }
    `,
        root,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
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
    [".pnpmfile.cjs", "module.exports = {};\n", "module.exports = { hooks: {} };\n"],
    [".pnpmfile.mjs", "export default {};\n", "export default { hooks: {} };\n"],
    ...[".env", ".env.local", ".env.production", ".env.production.local"].map((name) => [
      `apps/desktop/${name}`,
      "VITE_FIXTURE=one\n",
      "VITE_FIXTURE=two\n",
    ]),
    ...[".env", ".env.local", ".env.production", ".env.production.local"].map((name) => [
      `services/share-web/viewer/${name}`,
      "VITE_FIXTURE=one\n",
      "VITE_FIXTURE=two\n",
    ]),
  ],
  engine: [
    [".cargo/config", "[build]\njobs = 1\n", "[build]\njobs = 2\n"],
    [".cargo/config.toml", "[build]\njobs = 1\n", "[build]\njobs = 2\n"],
  ],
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

test("source identity excludes unused environment files from preparation", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-env-scope-"));
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  const unused = [
    ".env",
    ".env.local",
    ".env.production",
    ".env.production.local",
    ".env.self-host",
    ".env.self-host.example",
    "apps/desktop/.env.self-host",
    "apps/desktop/.env.development",
    "apps/desktop/.env.development.local",
  ];
  try {
    git(["init"]);
    mkdirSync(join(root, "apps/desktop"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), ".env\n.env.*\n");
    git(["add", ".gitignore"]);
    const baseline = Object.fromEntries(
      ["engine", "desktop"].map((kind) => [kind, sourceFingerprint(kind, root)]),
    );
    for (const name of unused) writeFileSync(join(root, name), "VITE_FIXTURE=one\n");
    // The repository's self-host example is tracked; local deployment files are ignored.
    git(["add", "--force", ".env.self-host.example"]);
    for (const kind of ["engine", "desktop"])
      assert.equal(sourceFingerprint(kind, root), baseline[kind], `${kind} unused env creation`);
    for (const name of unused) writeFileSync(join(root, name), "VITE_FIXTURE=two\n");
    for (const kind of ["engine", "desktop"])
      assert.equal(sourceFingerprint(kind, root), baseline[kind], `${kind} unused env edit`);
    for (const name of unused) rmSync(join(root, name));
    for (const kind of ["engine", "desktop"])
      assert.equal(sourceFingerprint(kind, root), baseline[kind], `${kind} unused env removal`);
    for (const name of [".env", ".env.local", ".env.production", ".env.production.local"]) {
      writeFileSync(join(root, "apps/desktop", name), "VITE_FIXTURE=three\n");
    }
    assert.equal(
      sourceFingerprint("engine", root),
      baseline.engine,
      "Cargo does not load desktop env files",
    );
    assert.notEqual(
      sourceFingerprint("desktop", root),
      baseline.desktop,
      "desktop production env remains an input",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine source identity tracks ancestor and Cargo home configuration outside Git", () =>
  withFixedCompilerIdentity(() => {
    const fixture = mkdtempSync(join(tmpdir(), "dohc-cargo-ancestors-"));
    const parent = join(fixture, "parent");
    const root = join(parent, "checkout");
    const cargoHome = join(fixture, "cargo-home");
    const previousCargoHome = process.env.CARGO_HOME;
    try {
      mkdirSync(root, { recursive: true });
      execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
      process.env.CARGO_HOME = cargoHome;
      for (const directory of [join(parent, ".cargo"), join(fixture, ".cargo"), cargoHome]) {
        mkdirSync(directory, { recursive: true });
        for (const name of ["config", "config.toml"]) {
          const path = join(directory, name);
          const fingerprint = () => sourceFingerprint("engine", root);
          const absent = fingerprint();
          writeFileSync(path, '[build]\nrustflags = ["--cfg", "fixture_one"]\n');
          const created = fingerprint();
          assert.match(created, /^[a-f0-9]{64}$/);
          assert.notEqual(created, absent, `${path} creation`);
          writeFileSync(path, '[build]\nrustflags = ["--cfg", "fixture_two"]\n');
          assert.notEqual(fingerprint(), created, `${path} edit`);
          rmSync(path);
          assert.equal(fingerprint(), absent, `${path} removal`);
          assert.equal(
            execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }),
            "",
          );
        }
      }
    } finally {
      if (previousCargoHome === undefined) delete process.env.CARGO_HOME;
      else process.env.CARGO_HOME = previousCargoHome;
      rmSync(fixture, { recursive: true, force: true });
    }
  }));

test("artifact identity includes nested file bytes and names", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-artifact-"));
  try {
    mkdirSync(join(root, "nested"));
    const file = join(root, "nested/bundle.js");
    writeFileSync(file, "one");
    const original = directoryFingerprint(root);
    writeFileSync(file, "two");
    assert.notEqual(directoryFingerprint(root), original);
    writeFileSync(file, "one");
    assert.equal(directoryFingerprint(root), original);
    writeFileSync(join(root, "injected.js"), "extra");
    assert.notEqual(directoryFingerprint(root), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The Rust and JavaScript selection. The Android, editing-together, and Windows package filters have their own tests.
const localGates = (files, workflow) => {
  const { rust, js } = selectedGates(files, workflow);
  return { rust, js };
};

test("gate selection covers root self-host deployment inputs", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of [
    "docker-compose.self-host.yml",
    ".env.self-host.example",
    ".dockerignore",
    "scripts/self-host-health.test.mjs",
    "tools/self-host/health.mjs",
  ]) {
    assert.deepEqual(
      selectedGates([file], workflow),
      { rust: false, js: true, android: false, together: false, windows: false },
      file,
    );
  }
});

test("the Android filter in the workflow selects native module, Expo config, and install inputs", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of [
    "apps/mobile/modules/chat-composer/android/src/main/java/app/dohc/chatcomposer/ChatComposerView.kt",
    "apps/mobile/modules/durable-file/android/build.gradle",
    "apps/mobile/modules/durable-file/expo-module.config.json",
    "apps/mobile/app.json",
    "apps/mobile/plugins/iosCameraWithoutBarcodeCompanion.js",
    "apps/mobile/package.json",
    "packages/brand/package.json",
    "pnpm-lock.yaml",
    "patches/prosemirror-view@1.42.2.patch",
    "scripts/verification/selection.mjs",
    ".github/workflows/pr-checks.yml",
  ]) {
    assert.equal(selectedGates([file], workflow).android, true, file);
  }
  for (const file of [
    "apps/mobile/src/app/index.tsx",
    "apps/mobile/modules/chat-composer/index.ts",
    "apps/mobile/modules/chat-composer/ios/ChatComposerView.swift",
    "apps/desktop/src/main.ts",
    "crates/example/src/lib.rs",
    "scripts/check-brand.mjs",
    "docs/guide.md",
  ]) {
    assert.equal(selectedGates([file], workflow).android, false, file);
  }
  assert.deepEqual(selectedGates(["apps/mobile/app.json"], workflow), {
    rust: false,
    js: true,
    android: true,
    together: false,
    windows: false,
  });
  // The selection reads the filter from the workflow, so a filter change moves it.
  const narrowed = workflow.replace("- 'apps/mobile/app.json'", "- 'apps/mobile/other.json'");
  assert.notEqual(narrowed, workflow);
  assert.equal(selectedGates(["apps/mobile/app.json"], narrowed).android, false);
});

test("a selected Android gate needs CI evidence, because no local run compiles it", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  assert.deepEqual(
    ciEvidence(selectedGates(["apps/mobile/modules/durable-file/android/build.gradle"], workflow)),
    ["Android Kotlin compile"],
  );
  assert.deepEqual(ciEvidence(selectedGates(["docs/guide.md"], workflow)), []);
});

test("a selected editing-together check needs CI evidence, because no local run performs it", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  // The share page and the end-to-end helpers reach this check and not the Windows package.
  for (const file of ["services/share-web/src/server.ts", "apps/desktop/e2e/helpers/syncRelay.ts"])
    assert.deepEqual(
      ciEvidence(selectedGates([file], workflow)),
      ["editing together", "share page"],
      file,
    );
  // The relay and the desktop's source reach both.
  for (const file of ["services/sync-relay/src/server.ts", "apps/desktop/src/main.ts"])
    assert.deepEqual(
      ciEvidence(selectedGates([file], workflow)),
      ["editing together", "share page", "Windows package"],
      file,
    );
  assert.deepEqual(ciEvidence(selectedGates(["pnpm-lock.yaml"], workflow)), [
    "Android Kotlin compile",
    "editing together",
    "share page",
    "Windows package",
  ]);
  // The selection reads the filter from the workflow, so a filter change moves it.
  const narrowed = workflow.replace("- 'apps/desktop/e2e/together/**'", "- 'apps/other/**'");
  assert.notEqual(narrowed, workflow);
  const spec = "apps/desktop/e2e/together/stack.ts";
  assert.equal(selectedGates([spec], workflow).together, true);
  assert.equal(selectedGates([spec], narrowed).together, false);
});

test("a selected Windows package check needs CI evidence, because no local run performs it", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  // The smoke and the packaging configuration reach this check alone.
  for (const file of [
    "tools/perf-profiling/packaged-benchmark.mjs",
    "apps/desktop/electron-builder.yml",
  ])
    assert.deepEqual(ciEvidence(selectedGates([file], workflow)), ["Windows package"], file);
  assert.deepEqual(ciEvidence(selectedGates(["docs/guide.md"], workflow)), []);
  // The selection reads the filter from the workflow, so a filter change moves it.
  const narrowed = workflow.replace("- 'tools/perf-profiling/**'", "- 'tools/other/**'");
  assert.notEqual(narrowed, workflow);
  const smoke = "tools/perf-profiling/packaged-benchmark.mjs";
  assert.equal(selectedGates([smoke], workflow).windows, true);
  assert.equal(selectedGates([smoke], narrowed).windows, false);
});

test("the iOS job's selection skips only the Mac's tests and names each that it skips", () => {
  assert.ok(!IOS_UI_CLASSES.includes("PageAccessibilityTests"), "its only test needs VoiceOver");
  for (const excluded of Object.keys(IOS_UI_EXCLUSIONS))
    assert.ok(IOS_UI_CLASSES.includes(excluded.split("/")[0]), excluded);
  const source =
    "func testOne() {}\nfunc testVoiceOverSpeaksEachRowOnce() async throws {}\nfunc helper() {}";
  assert.deepEqual(expectedTests("NoticesAccessibilityTests", source), {
    expected: ["testOne"],
    problems: [],
  });
  assert.deepEqual(expectedTests("NoticesAccessibilityTests", "func testOne() {}").problems, [
    "NoticesAccessibilityTests/testVoiceOverSpeaksEachRowOnce is excluded but is not a test",
  ]);
  assert.deepEqual(expectedTests("NoticesActionsTests", "").problems, [
    "NoticesActionsTests has no tests",
  ]);
});

test("an iOS class passes only when every expected test reports one ordinary pass", () => {
  const source = "func testA() {}\nfunc testB() {}";
  const results = (...cases) => ({
    testNodes: [
      {
        nodeType: "Test Plan",
        children: [
          {
            nodeType: "Unit test bundle",
            name: "dohcUITests",
            children: [
              {
                nodeType: "Test Suite",
                name: "NoticesActionsTests",
                children: cases.map(([name, result]) => ({
                  nodeType: "Test Case",
                  name: `${name}()`,
                  result,
                  durationInSeconds: 4,
                  children: [{ nodeType: "Failure Message", name: "ignored" }],
                })),
              },
            ],
          },
        ],
      },
    ],
  });
  const check = (data, status = 0) =>
    checkClass({ name: "NoticesActionsTests", source, results: data, status });
  const passed = check(results(["testA", "Passed"], ["testB", "Passed"]));
  assert.deepEqual(passed.problems, []);
  assert.equal(passed.passed, 2);
  assert.deepEqual(passed.rows[0], {
    suite: "NoticesActionsTests",
    name: "testA",
    result: "Passed",
    seconds: 4,
  });
  for (const [data, status, problem] of [
    [results(["testA", "Passed"]), 0, "NoticesActionsTests/testB: no result"],
    [results(["testA", "Passed"], ["testB", "Skipped"]), 0, "NoticesActionsTests/testB: Skipped"],
    [
      results(["testA", "Passed"], ["testB", "Expected Failure"]),
      0,
      "NoticesActionsTests/testB: Expected Failure",
    ],
    [results(["testA", "Passed"], ["testB", "Failed"]), 65, "NoticesActionsTests/testB: Failed"],
    [
      results(["testA", "Passed"], ["testB", "Passed"], ["testB", "Passed"]),
      0,
      "NoticesActionsTests/testB: 2 results",
    ],
    [
      results(["testA", "Passed"], ["testB", "Passed"], ["testC", "Passed"]),
      0,
      "NoticesActionsTests/testC: not selected, reported Passed",
    ],
    [results(["testA", "Passed"], ["testB", "Passed"]), 65, "xcodebuild exited 65"],
    [results(["testA", "Passed"], ["testB", "Passed"]), "", "xcodebuild exited "],
    [null, 0, "NoticesActionsTests/testA: no result"],
  ])
    assert.ok(check(data, status).problems.includes(problem), problem);
});

test("the iOS job reads build flags from the plain JS bundle", () => {
  assert.equal(flagReading('const sampleBuild = "1" === "1";', "sampleBuild").state, "on");
  assert.equal(flagReading("var sampleBuild=!0;", "sampleBuild").state, "on");
  assert.equal(flagReading('const phoneWrites = undefined === "1";', "phoneWrites").state, "off");
  assert.equal(flagReading("var phoneWrites=!1;", "phoneWrites").state, "off");
  // A minified module whose last statement sets the flag ends at the module wrapper, not a semicolon.
  assert.equal(flagReading("e.sampleBuild=!0},123,[]);", "sampleBuild").state, "on");
  assert.equal(flagReading("e.phoneWrites=!1},123,[]);", "phoneWrites").state, "off");
  assert.equal(flagReading('a.phoneWrites=void 0==="1",b=2;', "phoneWrites").state, "off");
  assert.equal(
    flagReading('var phoneWrites=!1;var phoneWrites="1"==="1";', "phoneWrites").state,
    "undetermined",
  );
  assert.equal(flagReading("phoneWrites === 1", "phoneWrites").state, "undetermined");
});

test("gate selection follows workflow inputs, including shared and gate implementation files", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  assert.deepEqual(selectedGates(["docs/guide.md"], workflow), {
    rust: false,
    js: false,
    android: false,
    together: false,
    windows: false,
  });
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

test("gate selection covers provenance inputs without selecting Rust for ordinary scripts", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of [
    "vendor/yrs-0.27.3/src/lib.rs",
    "vendor/file-guard/src/lib.rs",
    "tools/rust-engine-program/run-rust-checks.mjs",
  ]) {
    assert.deepEqual(localGates([file], workflow), { rust: true, js: true }, file);
  }
  assert.deepEqual(localGates(["scripts/check-brand.mjs"], workflow), { rust: false, js: true });
});

test("shared native test fixtures select the Rust gate", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of nativeTestFixtures)
    assert.equal(selectedGates([file], workflow).rust, true, file);
});

test("path folding data and fixtures select Rust and their TypeScript drift checks", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  for (const file of [
    "crates/dohc-engine-files/src/pathFoldData.json",
    "crates/dohc-engine-files/src/pathFoldFixtures.json",
    "crates/dohc-engine-files/src/pathCollisionFixtures.json",
    "packages/workspace-contracts/src/pathFoldData.json",
  ]) {
    assert.deepEqual(localGates([file], workflow), { rust: true, js: true }, file);
  }
});

test("gate selection includes the old path of committed, staged, and unstaged renames", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-gate-rename-"));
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
    git(["init"]);
    mkdirSync(join(root, "crates"));
    mkdirSync(join(root, "docs"));
    const oldPath = "crates/renamed fixture.rs";
    const newPath =
      process.platform === "win32" ? "docs/renamed fixture.rs" : "docs/renamed\nfixture.rs";
    writeFileSync(join(root, oldPath), "fn main() {}\n");
    git(["add", "."]);
    git(["commit", "-m", "Fixture base"]);
    const base = git(["rev-parse", "HEAD"]);
    const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
    const assertRenameGates = (files) => {
      assert.deepEqual(new Set(files), new Set([oldPath, newPath]));
      assert.deepEqual(localGates(files, workflow), { rust: true, js: true });
    };
    renameSync(join(root, oldPath), join(root, newPath));
    assert.deepEqual(changedFiles(base, false, root), []);
    assertRenameGates(changedFiles(base, true, root));
    git(["add", "-A"]);
    assertRenameGates(changedFiles(base, true, root));
    git(["commit", "-m", "Move fixture outside code filters"]);
    assertRenameGates(changedFiles(base, false, root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

    for (const target of ["log-path", "rev-parse", "status", "rev-list", "reflog", "diff"]) {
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

test("a runner's own Postgres is taken from the environment and used without Docker", async () => {
  const url = "postgres://dohc:dohc@127.0.0.1:5432/dohc";
  const env = { DOHC_VERIFY_POSTGRES_URL: url, PATH: "kept" };
  const runnerDatabase = takeRunnerDatabase(env);
  assert.deepEqual(env, { PATH: "kept" });
  assert.equal(takeRunnerDatabase({}), null);
  const database = await postgres(
    "unused-output",
    async (executable) => {
      throw new Error(`${executable} must not run`);
    },
    undefined,
    undefined,
    runnerDatabase,
  );
  assert.equal(database.url, url);
  await database.stop();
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
    assert.equal(calls[1].options.timeoutMs, 30_000);
    assert.match(calls[1].options.log, /postgres-stop\.log$/);
    assert.equal(containers.has(ownedName), cleanupFails);
  }
});

test(
  "POSIX engine permission loss rejects unchanged bytes and repairs only owned artifacts",
  { skip: process.platform === "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-engine-permission-"));
    try {
      const source = join(root, "dohc-workspace-engine");
      const stagedDirectory = join(root, "staged");
      mkdirSync(stagedDirectory);
      const staged = join(stagedDirectory, "dohc-workspace-engine");
      writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      copyFileSync(source, staged);
      const expectedHash = hashFile(source);
      assert.equal(engineArtifactMatches(source, expectedHash), true);
      assert.equal(engineArtifactMatches(staged, expectedHash), true);

      chmodSync(source, 0o644);
      assert.equal(hashFile(source), expectedHash);
      assert.equal(engineArtifactMatches(source, expectedHash), false);
      repairOwnedEngineExecutable(source);
      assert.equal(engineArtifactMatches(source, expectedHash), true);

      chmodSync(staged, 0o644);
      assert.equal(hashFile(staged), expectedHash);
      assert.equal(engineArtifactMatches(staged, expectedHash), false);
      requireE2eEngine({ override: source, desktopTargetDir: stagedDirectory, platform: "linux" });
      assert.equal(engineArtifactMatches(staged, expectedHash), true);

      const external = join(root, "external-engine");
      const link = join(root, "linked-engine");
      writeFileSync(external, "foreign artifact", { mode: 0o644 });
      symlinkSync(external, link);
      assert.throws(() => repairOwnedEngineExecutable(link), /unowned engine artifact/);
      assert.equal(statSync(external).mode & 0o777, 0o644);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("build children use owned output paths and cannot expand the compiler budget", () => {
  for (const requested of ["-1", "0", "default", "invalid", "1", "999"]) {
    const source = {
      CARGO_BUILD_JOBS: requested,
      Cargo_Target_Dir: "foreign",
      CARGO_BUILD_BUILD_DIR: "foreign",
      CARGO_BUILD_TARGET: "other-host",
      PATH: "retained",
    };
    const env = buildEnvironment(8, source);
    assert.equal(env.CARGO_BUILD_JOBS, requested === "1" ? "1" : "8");
    for (const key of ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR", "CARGO_BUILD_BUILD_DIR"])
      assert.equal(env[key], join(repoRoot, "target"));
    assert.equal(env.Cargo_Target_Dir, undefined);
    assert.equal(env.CARGO_BUILD_TARGET, undefined);
    assert.equal(env.PATH, "retained");
    assert.equal(source.Cargo_Target_Dir, "foreign");
  }
});

test("failed commands retain their output and reject instead of reporting success", async () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-command-"));
  const log = join(root, "failure.log");
  try {
    await assert.rejects(
      run(process.execPath, ["-e", "console.error('failure-evidence');process.exit(7)"], { log }),
      /failed \(7\)/,
    );
    assert.match(readFileSync(log, "utf8"), /failure-evidence/);
  } finally {
    rmSync(root, { recursive: true, force: true });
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
