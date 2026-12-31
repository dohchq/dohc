import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { load } from "js-yaml";
import { isNativeInput, nativeInputs, nativeKey, planSwap } from "./android-app.mjs";
import { sourceFingerprint } from "./build.mjs";
import { desktopProofTags, postgres, readSelfHostNativeProof } from "./verify.mjs";
import {
  POSTGRES_IMAGE_ARCHIVE,
  POSTGRES_PULL_WAITS_SECONDS,
  packPostgresImage,
  receivePostgresImage,
} from "./postgres-image.mjs";
import { checkRun, IOS_UI_CLASSES, xcodebuildArguments } from "./ios-ui.mjs";
import { KEPT_CACHES, pruneCaches, supersededCaches } from "./prune-caches.mjs";
import { selectedGates, selectsRepositoryTests } from "./selection.mjs";
import { repoRoot } from "./process.mjs";
import { createPrepareFixture } from "./prepare-fixture.mjs";
import { copyFlakyFixture } from "./flaky-fixture.mjs";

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
  // One list for every platform: the proof tags take no platform.
  assert.deepEqual(desktopProofTags(), {
    selected: everywhere,
    required: everywhere,
  });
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

for (const [signal, status] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  test(`queued preparation ${signal} removes its lock without touching occupied slots`, () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-prepare-queue-"));
    try {
      createPrepareFixture(root);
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
    const invoke = createPrepareFixture(root);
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

test("source identity changes for dirty, untracked, and deleted files", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-provenance-"));
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  try {
    git(["init"]);
    mkdirSync(join(root, "apps/desktop"), { recursive: true });
    const source = join(root, "apps/desktop/main.ts");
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
  // A test compares its paths with the script's list.
  assert.deepEqual(localGates([".github/workflows/warm-android-app.yml"], workflow), {
    rust: false,
    js: true,
  });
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
    "examples/little-shop/catalogue/app.publish.json",
    "examples/my-corner/README.md",
    "examples/family-supper/guest/app.publish.json",
    "examples/trip/canvas.json",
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

test("verification scripts select the Rust gate unless no Rust job reads them, and never the Android job", () => {
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  const unread = ["shard-times.json", "ios-ui.mjs", "android-ui.mjs", "android-app.mjs"].map(
    (name) => `scripts/verification/${name}`,
  );
  const scripts = execFileSync("git", ["ls-files", "-z", "--", "scripts/verification"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  for (const file of [
    ...unread,
    "scripts/verification/build.mjs",
    "scripts/verification/rust-test-times.json",
    "scripts/verification/queue-monitor/app.js",
  ])
    assert.ok(scripts.includes(file), file);
  for (const file of scripts) {
    const { rust, js, android } = selectedGates([file], workflow);
    assert.deepEqual(
      { rust, js, android },
      { rust: !unread.includes(file), js: true, android: false },
      file,
    );
  }
});

test("the Android sample check reuses main's app only while every native input is the same", () => {
  const native = [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    ".npmrc",
    ".pnpmfile.cjs",
    ".node-version",
    "patches/react-native@1.0.0.patch",
    "packages/brand/src/DohcLogo.tsx",
    "packages/interface-words/android/build.gradle",
    "packages/interface-words/expo-module.config.json",
    "apps/mobile/app.json",
    "apps/mobile/package.json",
    "apps/mobile/assets/icon.png",
    "apps/mobile/plugins/androidLaunchTheme.js",
    "apps/mobile/modules/durable-file/android/build.gradle",
    "apps/mobile/modules/durable-file/android/src/main/java/app/dohc/DurableFileModule.kt",
    "apps/mobile/modules/durable-file/expo-module.config.json",
    // Files nobody has classified, a dotfile among them.
    "apps/mobile/app.config.ts",
    "apps/mobile/.unknown",
    "apps/mobile/modules/durable-file/cpp/new.cpp",
    ".github/workflows/android-ui.yml",
    ".github/workflows/warm-android-app.yml",
    "scripts/verification/android-app.mjs",
  ];
  const script = [
    "apps/mobile/app/index.tsx",
    "apps/mobile/src/pages/Page.tsx",
    "apps/mobile/src/server/client.test.ts",
    "apps/mobile/editor/page.ts",
    "apps/mobile/sketch/canvas.tsx",
    "apps/mobile/scripts/build-editor.mjs",
    "apps/mobile/index.js",
    "apps/mobile/metro.config.js",
    "apps/mobile/AGENTS.md",
    "apps/mobile/uitests/CaptureTests.swift",
    "apps/mobile/modules/durable-file/index.ts",
    "apps/mobile/modules/durable-file/ios/DurableFileModule.swift",
    "packages/interface-words/src/index.ts",
    "packages/interface-words/package.json",
    "crates/engine/src/lib.rs",
  ];
  const files = Object.fromEntries([...native, ...script].map((file) => [file, "before"]));
  // As `git ls-files -s -z` lists them.
  const key = (contents) =>
    nativeKey(
      Object.entries(contents)
        .map(([file, blob]) => `100644 ${blob} 0\t${file}\0`)
        .join(""),
    );
  const saved = key(files);
  assert.match(saved, /^android-sample-app-v1-[0-9a-f]{64}$/u);
  for (const file of script)
    assert.equal(key({ ...files, [file]: "after" }), saved, `${file} keeps main's app`);
  for (const file of native) {
    assert.notEqual(key({ ...files, [file]: "after" }), saved, `${file} changed`);
    const { [file]: blob, ...without } = files;
    assert.notEqual(key(without), saved, `${file} deleted`);
    assert.notEqual(key({ ...without, [file.replace(/[^/]+$/u, "renamed-$&")]: blob }), saved);
  }
  assert.notEqual(
    key({ ...files, "apps/mobile/modules/new/android/build.gradle": "added" }),
    saved,
  );
});

test("main saves its Android app for each native input, and whatever the native build reads by path is one", () => {
  const workflow = (name) =>
    readFileSync(join(repoRoot, ".github/workflows", name), "utf8").replaceAll("\r\n", "\n");
  const paths = workflow("warm-android-app.yml").match(/\n {4}paths:\n((?: {6}- '[^']+'\n)+)/u)[1];
  assert.deepEqual(
    [...paths.matchAll(/'([^']+)'/gu)].map(([, path]) => path),
    nativeInputs,
  );
  // A prefix match would put this checkout's JavaScript into an app built from other native inputs.
  const restore = workflow("android-ui.yml").match(/- id: saved-app\n(?: {8}.*\n)+/u)[0];
  assert.match(restore, /key: \$\{\{ steps\.native\.outputs\.key \}\}/u);
  assert.doesNotMatch(restore, /restore-keys/u);
  const tracked = execFileSync(
    "git",
    [
      ...["ls-files", "-z", "--", ":(glob)apps/mobile/plugins/**"],
      ":(glob)apps/mobile/modules/*/android/**/*.gradle",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  assert.ok(tracked.includes("apps/mobile/plugins/androidLaunchTheme.js"));
  const checks = workflow("pr-checks.yml");
  for (const file of tracked) {
    // Otherwise a pull request that changes only this file would skip this test, and main would fail it.
    assert.ok(selectsRepositoryTests([file], checks), `${file} runs every repository test`);
    for (const [, path] of readFileSync(join(repoRoot, file), "utf8").matchAll(
      /["'](\.\.\/[^"'\n]+)["']/gu,
    ))
      assert.ok(isNativeInput(posix.join(posix.dirname(file), path)), `${file} reads ${path}`);
  }
});

test("a reused Android app gets every changed asset, or is built whole", () => {
  const saved = {
    assets: { "raw/page.html": "a", "raw/font.woff2": "b", "drawable-mdpi/back.png": "c" },
    entries: { "raw/page.html": "res/xY.html", "raw/font.woff2": "res/0a.woff2" },
  };
  assert.deepEqual(planSwap(saved, saved.assets), { replace: [] });
  assert.deepEqual(planSwap(saved, { ...saved.assets, "raw/page.html": "new" }), {
    replace: [["raw/page.html", "res/xY.html"]],
  });
  // Gradle crunched this image, so the app doesn't hold it as Metro wrote it.
  assert.match(
    planSwap(saved, { ...saved.assets, "drawable-mdpi/back.png": "new" }).rebuild,
    /drawable-mdpi\/back\.png in another form/u,
  );
  assert.match(
    planSwap(saved, { ...saved.assets, "raw/new.html": "d" }).rebuild,
    /added \(raw\/new\.html\)/u,
  );
  const { "raw/font.woff2": _, ...fewer } = saved.assets;
  assert.match(planSwap(saved, fewer).rebuild, /removed \(raw\/font\.woff2\)/u);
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
      "scripts/verification/postgres-image.mjs",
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

// Runs postgres() against a docker whose image pulls fail `limited` times, advancing mocked
// timers so the retry waits pass at once. Returns the run calls, warnings and outcome.
async function rateLimitedPostgres(
  t,
  limited,
  stderr = "docker: toomanyrequests: Rate exceeded\n",
) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 1);
  const warn = t.mock.method(console, "warn", () => {});
  const runs = [];
  const command = async (_executable, args, options) => {
    if (args[0] === "run") {
      runs.push({ log: options.log, at: Date.now() });
      if (runs.length <= limited)
        throw Object.assign(new Error("docker failed (125)."), {
          commandExitFailure: true,
          exitCode: 125,
          stderr,
        });
      return { stdout: "a".repeat(64) };
    }
    if (args[0] === "inspect") return { stdout: "healthy\n" };
    if (args[0] === "port") return { stdout: "127.0.0.1:55432\n" };
    return { stdout: "" };
  };
  let outcome;
  const started = Date.now();
  postgres("out", command).then(
    (database) => (outcome = { database }),
    (error) => (outcome = { error }),
  );
  while (!outcome) {
    await new Promise((done) => setImmediate(done));
    t.mock.timers.tick(500);
  }
  return {
    ...outcome,
    runs,
    waited: (Date.now() - started) / 1000,
    warnings: warn.mock.calls.map((call) => call.arguments[0]),
  };
}

test("a rate-limited Postgres image pull retries with growing waits and logs each one", async (t) => {
  const tries = POSTGRES_PULL_WAITS_SECONDS.length + 1;
  const { database, runs, warnings } = await rateLimitedPostgres(t, tries - 1);
  assert.equal(database.url, "postgres://dohc:dohc@127.0.0.1:55432/dohc");
  assert.deepEqual(
    runs.map(({ log }) => log.split(/[\\/]/u).at(-1)),
    [
      "postgres-start.log",
      ...POSTGRES_PULL_WAITS_SECONDS.map((_, retry) => `postgres-retry-${retry + 1}.log`),
    ],
  );
  assert.deepEqual(
    runs.slice(1).map((run, i) => (run.at - runs[i].at) / 1000),
    [5, 10, 15, 30],
  );
  assert.equal(warnings.length, tries - 1);
  assert.match(
    warnings[0],
    new RegExp(
      `^Postgres image pull rate limited: the registry allows 1 unauthenticated pull a second\\. Try 1 of ${tries} failed; trying again in ${POSTGRES_PULL_WAITS_SECONDS[0]}\\.0 s\\.$`,
      "u",
    ),
  );
});

test("a Postgres image pull still rate limited after the last try fails with the registry's message", async (t) => {
  const tries = POSTGRES_PULL_WAITS_SECONDS.length + 1;
  const { error, runs, waited, warnings } = await rateLimitedPostgres(t, tries);
  assert.match(error.stderr, /toomanyrequests: Rate exceeded/u);
  assert.equal(runs.length, tries);
  assert.ok(waited <= 61, `waited ${waited} s`);
  assert.match(
    warnings.at(-1),
    new RegExp(`^Postgres image pull still rate limited after ${tries} tries over 60 s\\.$`, "u"),
  );
});

test("a runner past the registry's monthly data limit fails its Postgres pull at once", async (t) => {
  const { error, runs } = await rateLimitedPostgres(
    t,
    1,
    "docker: Error response from daemon: toomanyrequests: Data limit exceeded\n",
  );
  assert.match(error.stderr, /Data limit exceeded/u);
  assert.equal(runs.length, 1);
});

// A docker, zstd and unzip that record their calls. unzip unpacks `artifact` into its target.
function imageTools(t, { pull = [], artifact } = {}) {
  t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const calls = [];
  const command = async (executable, args) => {
    calls.push([executable, args[0] === "image" ? args[1] : args[0]]);
    if (executable === "docker" && args[0] === "pull" && pull.length) throw pull.shift();
    if (executable === "docker" && args[0] === "image")
      return { stdout: `sha256:${"b".repeat(64)}\n` };
    if (executable === "docker" && args[0] === "save") writeFileSync(args[2], "image");
    if (executable === "zstd") {
      writeFileSync(args.at(-1), "packed");
      rmSync(args.at(-3), { force: true });
    }
    if (executable === "unzip")
      for (const [name, content] of Object.entries(artifact))
        writeFileSync(join(args.at(-1), name), content);
    return { stdout: "" };
  };
  return { calls, command, warnings: () => warn.mock.calls.map((call) => call.arguments[0]) };
}

const IMAGE_ID = "b".repeat(64);

test("shared preparation keeps the engine builder's receipt and rejects stale inputs and bytes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-engine-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const invoke = createPrepareFixture(root);
  const first = invoke();
  assert.equal(first.status, 0, first.stderr);
  const receipt = join(root, ".dohc-dev/verification/build.json");
  const { engine } = JSON.parse(readFileSync(receipt, "utf8"));
  const restored = { engine: { ...engine, commit: "previous-build" } };
  rmSync(receipt);
  const received = invoke({ restored });
  assert.equal(received.status, 0, received.stderr);
  assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")).engine, restored.engine);
  for (const key of ["production", "artifact"]) {
    rmSync(receipt, { force: true });
    const invalid = invoke({ restored: { engine: { ...engine, [key]: "stale" } } });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /downloaded engine does not match/u);
  }
});

test("shared preparation hands on a cached Postgres image and the ID its key names, without pulling", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-postgres-image-"));
  try {
    writeFileSync(join(directory, POSTGRES_IMAGE_ARCHIVE), "cached");
    const { calls, command } = imageTools(t);
    const cacheKey = `postgres-image-17-alpine-2026-W51-${IMAGE_ID}`;
    assert.equal(await packPostgresImage(directory, { command, cacheKey }), "cache");
    assert.deepEqual(calls, []);
    assert.equal(readFileSync(join(directory, "source.txt"), "utf8"), "cache\n");
    assert.equal(readFileSync(join(directory, "id.txt"), "utf8"), `${IMAGE_ID}\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shared preparation pulls rather than hand on a cached Postgres image whose key names no ID", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-postgres-image-"));
  try {
    writeFileSync(join(directory, POSTGRES_IMAGE_ARCHIVE), "cached");
    const { calls, command } = imageTools(t);
    const cacheKey = "postgres-image-17-alpine-2026-W51-unknown";
    assert.equal(await packPostgresImage(directory, { command, cacheKey }), "registry");
    assert.deepEqual(calls[0], ["docker", "pull"]);
    assert.equal(readFileSync(join(directory, POSTGRES_IMAGE_ARCHIVE), "utf8"), "packed");
    assert.equal(readFileSync(join(directory, "id.txt"), "utf8"), `${IMAGE_ID}\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("with no cached Postgres image, shared preparation pulls once, retrying the registry's rate limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0);
  const directory = mkdtempSync(join(tmpdir(), "dohc-postgres-image-"));
  try {
    const limited = Object.assign(new Error("docker failed (1)."), {
      commandExitFailure: true,
      exitCode: 1,
      stderr: "Error response from daemon: toomanyrequests: Rate exceeded\n",
    });
    const { calls, command } = imageTools(t, { pull: [limited] });
    const packing = packPostgresImage(directory, { command });
    while (calls.filter(([, verb]) => verb === "pull").length < 2) {
      await new Promise((done) => setImmediate(done));
      t.mock.timers.tick(1000);
    }
    assert.equal(await packing, "registry");
    assert.deepEqual(calls, [
      ["docker", "pull"],
      ["docker", "pull"],
      ["docker", "inspect"],
      ["docker", "save"],
      ["zstd", "-T0"],
    ]);
    assert.equal(readFileSync(join(directory, POSTGRES_IMAGE_ARCHIVE), "utf8"), "packed");
    assert.equal(readFileSync(join(directory, "source.txt"), "utf8"), "registry\n");
    assert.equal(readFileSync(join(directory, "id.txt"), "utf8"), `${IMAGE_ID}\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shared preparation that cannot pull the Postgres image says so and leaves each worker to pull", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dohc-postgres-image-"));
  try {
    const exhausted = Object.assign(new Error("docker failed (1)."), {
      commandExitFailure: true,
      exitCode: 1,
      stderr: "Error response from daemon: toomanyrequests: Data limit exceeded\n",
    });
    const { calls, command, warnings } = imageTools(t, { pull: [exhausted] });
    assert.match(await packPostgresImage(directory, { command }), /^unavailable: docker failed/u);
    assert.deepEqual(calls, [["docker", "pull"]]);
    assert.equal(existsSync(join(directory, POSTGRES_IMAGE_ARCHIVE)), false);
    assert.match(warnings()[0], /^Could not get the Postgres image, so each worker pulls it/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a worker loads the Postgres image shared preparation handed on", async (t) => {
  const { calls, command } = imageTools(t, {
    artifact: {
      "source.txt": "cache\n",
      "id.txt": `${IMAGE_ID}\n`,
      [POSTGRES_IMAGE_ARCHIVE]: "packed",
    },
  });
  let waited;
  const source = await receivePostgresImage("out", {
    command,
    wait: async (scope, options) => {
      waited = { scope, artifact: options.artifact, minutes: options.minutes };
    },
  });
  assert.equal(source, "cache");
  assert.deepEqual(waited, { scope: "js", artifact: "postgres-image", minutes: 3 });
  assert.deepEqual(calls, [
    ["unzip", "-o"],
    ["bash", "-o"],
    ["docker", "inspect"],
  ]);
});

test("a worker removes a loaded Postgres image that is not the one it was handed, then pulls", async (t) => {
  const { calls, command, warnings } = imageTools(t, {
    artifact: {
      "source.txt": "cache\n",
      "id.txt": `${"c".repeat(64)}\n`,
      [POSTGRES_IMAGE_ARCHIVE]: "packed",
    },
  });
  assert.equal(await receivePostgresImage("out", { command, wait: async () => {} }), "worker pull");
  assert.deepEqual(calls.slice(-2), [
    ["docker", "inspect"],
    ["docker", "rm"],
  ]);
  assert.match(
    warnings()[0],
    new RegExp(`it loaded image ${IMAGE_ID}, not the c{64} it was handed`, "u"),
  );
});

for (const [name, wait, artifact] of [
  [
    "shared preparation had no image",
    async () => {},
    { "source.txt": "unavailable: docker failed (1).\n" },
  ],
  [
    "the image never arrived",
    async () => {
      throw new Error("Shared js preparation exceeded its 3-minute wait cap.");
    },
    {},
  ],
]) {
  test(`a worker pulls the Postgres image itself when ${name}`, async (t) => {
    const { calls, command, warnings } = imageTools(t, { artifact });
    assert.equal(await receivePostgresImage("out", { command, wait }), "worker pull");
    assert.ok(!calls.some(([executable]) => executable === "bash"));
    assert.match(
      warnings()[0],
      /^No Postgres image from shared preparation after [\d.]+ s, so this worker pulls it: /u,
    );
  });
}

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

/** One xcodebuild run of the phone's UI tests: two classes of two tests, with the log and results a Mac gives. */
function iosRun({ log = [], results = {}, status = 65 }) {
  const sources = Object.fromEntries(
    ["AlphaTests", "BetaTests"].map((name) => [name, "func testOne() {}\nfunc testTwo() {}"]),
  );
  const testNodes = Object.entries(results).map(([suite, tests]) => ({
    nodeType: "Test Suite",
    name: suite,
    children: Object.entries(tests).map(([name, result]) => ({
      nodeType: "Test Case",
      name: `${name}()`,
      result,
      durationInSeconds: 1,
    })),
  }));
  const { classes, problems } = checkRun({
    names: Object.keys(sources),
    sources,
    results: { testNodes },
    log: log.join("\n"),
    status,
  });
  const failed = classes.filter((one) => one.problems.length).map((one) => one.name);
  const lost = classes.filter((one) => one.lost).map((one) => one.name);
  return { failed, lost, problems };
}
const passedTwice = { testOne: "Passed", testTwo: "Passed" };
const suite = (name, state) => `Test Suite '${name}' ${state} at 2026-12-24 09:12:06.550.`;
const iosError = (name, words) => `<unknown>:0: error: -[dohcUITests.${name} testOne] : ${words}`;

test("one iOS run judges each class by its own results", () => {
  const all = { AlphaTests: passedTwice, BetaTests: passedTwice };
  assert.deepEqual(iosRun({ results: all, status: 0 }), { failed: [], lost: [], problems: [] });
  assert.deepEqual(iosRun({ results: { ...all, AlphaTests: { testOne: "Passed" } } }).failed, [
    "AlphaTests",
  ]);
  assert.deepEqual(
    iosRun({ results: { ...all, BetaTests: { testOne: "Failed", testTwo: "Passed" } } }).failed,
    ["BetaTests"],
  );
  assert.deepEqual(iosRun({ results: {}, status: 0 }).failed, ["AlphaTests", "BetaTests"]);
});

test("an iOS run fails for an exit no class explains and for a result nobody selected", () => {
  const all = { AlphaTests: passedTwice, BetaTests: passedTwice };
  assert.match(iosRun({ results: all }).problems.join(), /exited 65, though every class passed/u);
  const stray = iosRun({ results: { ...all, GammaTests: { testOne: "Passed" } }, status: 0 });
  assert.match(stray.problems.join(), /GammaTests\/testOne: not selected/u);
  const runner = { "System Failures": { "dohcUITests-Runner encountered an error": "Failed" } };
  assert.match(iosRun({ results: { ...all, ...runner } }).problems.join(), /System Failures/u);
});

test("only the iOS classes the simulator failed run again", () => {
  const terminated =
    "Failed to terminate app.dohc.mobile:22234: Failed to terminate app.dohc.mobile:0";
  const results = {
    AlphaTests: { testOne: "Failed", testTwo: "Passed" },
    BetaTests: { testOne: "Failed", testTwo: "Passed" },
  };
  const log = (alpha, beta) => [
    suite("AlphaTests", "started"),
    ...alpha.map((words) => iosError("AlphaTests", words)),
    suite("AlphaTests", "failed"),
    suite("BetaTests", "started"),
    ...beta.map((words) => iosError("BetaTests", words)),
    suite("BetaTests", "failed"),
  ];
  const broken = "XCTAssertTrue failed - The chat should open";
  assert.deepEqual(iosRun({ results, log: log([terminated], [broken]) }).lost, ["AlphaTests"]);
  // A class with a failure of its own is never run again, whatever else its log says.
  assert.deepEqual(iosRun({ results, log: log([terminated, broken], [broken]) }).lost, []);
});

test("iOS classes run again when the simulator never started their test runner", () => {
  const log = [
    "Testing failed:",
    "\tSimulator device failed to launch app.dohc.mobile.uitests.xctrunner.",
  ];
  const runner = { "System Failures": { "dohcUITests-Runner encountered an error": "Failed" } };
  assert.deepEqual(iosRun({ log, results: runner }), {
    failed: ["AlphaTests", "BetaTests"],
    lost: ["AlphaTests", "BetaTests"],
    problems: [],
  });
  assert.deepEqual(iosRun({ log, results: { ...runner, AlphaTests: passedTwice } }).lost, [
    "BetaTests",
  ]);
  // An unreadable bundle must not hide an assertion printed before the runner failed.
  const mixed = [iosError("AlphaTests", "XCTAssertTrue failed"), ...log];
  assert.deepEqual(iosRun({ log: mixed }).lost, ["BetaTests"]);
});

test("an iOS run selects every sample class and leaves out the tests that need the Mac", () => {
  const classes = readdirSync(join(repoRoot, "apps/mobile/uitests"))
    .filter((file) => file.endsWith("Tests.swift"))
    .map((file) => file.slice(0, -".swift".length))
    .filter((name) => name !== "PageAccessibilityTests" && name !== "ServerRoundTests");
  const args = xcodebuildArguments({
    names: IOS_UI_CLASSES,
    udid: "U",
    xctestrun: "X",
    derivedData: "D",
    bundle: "B",
  });
  assert.deepEqual(
    args.filter((arg) => arg.startsWith("-only-testing:")).sort(),
    classes.map((name) => `-only-testing:dohcUITests/${name}`).sort(),
  );
  assert.deepEqual(args.filter((arg) => arg.startsWith("-skip-testing:")).sort(), [
    "-skip-testing:dohcUITests/NoticesAccessibilityTests/testVoiceOverSpeaksEachRowOnce",
    "-skip-testing:dohcUITests/PageEditingTests/testSwitchingToTheEmojiKeyboardKeepsTheLineAboveIt",
    "-skip-testing:dohcUITests/SharingBandTests/testAtTheLargestTextSizesTheBandStaysUnderTheBarAndALaneShows",
  ]);
});

test("only main's replaced caches are deleted, and the newest of each kind stay", () => {
  const cache = (key, hour, ref = "refs/heads/main") => ({
    key,
    ref,
    created_at: `2026-12-28T${String(hour).padStart(2, "0")}:00:00.123456Z`,
  });
  const engines = Array.from({ length: 12 }, (_, hour) =>
    cache(`linux-engine-bin-v1-${hour}`, hour),
  );
  const deleted = supersededCaches(
    [
      cache("gradle-Linux-old", 1),
      cache("gradle-Linux-new", 3),
      cache("gradle-Linux-older", 0),
      cache("gradle-Linux-pr", 0, "refs/pull/7/merge"),
      cache("node-cache-Linux-x64-pnpm-only", 0),
      cache("node-cache-Windows-x64-pnpm-new", 2),
      cache("node-cache-Windows-x64-pnpm-old", 1),
      cache("v0-rust-js-daemon-Linux-x64-1", 0),
      cache("v0-rust-js-daemon-Linux-x64-2", 1),
      ...engines,
    ],
    [],
  );
  assert.deepEqual(deleted.map(({ key }) => key).sort(), [
    "gradle-Linux-old",
    "gradle-Linux-older",
    "linux-engine-bin-v1-0",
    "linux-engine-bin-v1-1",
    "node-cache-Windows-x64-pnpm-old",
  ]);
});

test("a cache main uses again after a revert stays, and one GitHub dropped first doesn't stop the rest", () => {
  const cache = (id, key, hour) => ({
    id,
    key,
    ref: "refs/heads/main",
    size_in_bytes: 1,
    created_at: `2026-12-28T0${hour}:00:00Z`,
  });
  const caches = [
    cache(1, "gradle-Linux-reverted-to", 1),
    cache(2, "gradle-Linux-gone", 2),
    cache(3, "gradle-Linux-old", 3),
    cache(4, "gradle-Linux-newest", 4),
  ];
  const prune = (failure) => {
    const deleted = [];
    pruneCaches("o/r", ["gradle-Linux-reverted-to"], (...args) => {
      if (args[0] !== "--method") return JSON.stringify([{ actions_caches: caches }]);
      const id = args[2].split("/").at(-1);
      if (id === "2") throw Object.assign(new Error("gh failed"), { stderr: failure });
      deleted.push(id);
    });
    return deleted;
  };
  assert.deepEqual(prune("gh: Not Found (HTTP 404)"), ["3"]);
  assert.throws(() => prune("gh: Resource not accessible (HTTP 403)"), /gh failed/u);
});

test("the cleanup keeps the keys the warm jobs save for main's newest commit", () => {
  const { jobs } = load(
    readFileSync(join(repoRoot, ".github/workflows/warm-ci-caches.yml"), "utf8"),
  );
  const saved = (job, os) =>
    jobs[job].steps
      .find((step) => ["pnpm-cache", "gradle-cache"].includes(step.id))
      .with.key.replace("${{ runner.os }}", os);
  const { steps } = jobs.prune;
  assert.equal(steps[0].with.ref, "refs/heads/main");
  const { GH_TOKEN: _, ...current } = steps.at(-1).env;
  assert.deepEqual(current, {
    PNPM_LINUX: saved("pnpm-linux", "Linux"),
    PNPM_WINDOWS: saved("windows", "Windows"),
    GRADLE: saved("android-gradle", "Linux"),
  });
  for (const key of ["$PNPM_LINUX", "$PNPM_WINDOWS", "$GRADLE", "$android"])
    assert.ok(steps.at(-1).run.includes(`"${key}"`), key);
});

test("each kind of cache that gets deleted is one the workflows save", () => {
  const read = (path) => readFileSync(join(repoRoot, path), "utf8");
  const sources = [
    read(".github/workflows/warm-ci-caches.yml")
      .replaceAll("${{ runner.os }}", "Linux")
      .concat(
        read(".github/workflows/warm-ci-caches.yml").replaceAll("${{ runner.os }}", "Windows"),
      ),
    read("scripts/verification/build.mjs"),
    read("scripts/verification/android-app.mjs"),
  ].join("\n");
  for (const prefix of Object.keys(KEPT_CACHES)) assert.ok(sources.includes(prefix), prefix);
});

test("the iOS build step's flag command reads a build flag from the bundle", () => {
  const folder = mkdtempSync(join(tmpdir(), "dohc-ios-flag-"));
  const bundle = join(folder, "main.jsbundle");
  const flag = (text, wanted) => {
    writeFileSync(bundle, text);
    const script = join(repoRoot, "scripts/verification/ios-ui.mjs");
    const args = [script, "flag", bundle, "sampleBuild", wanted];
    const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(stderr, "");
    return [status, stdout.split(" (")[0]];
  };
  try {
    const on = 'exports.sampleBuild = "1" === "1";';
    const off = 'exports.sampleBuild = undefined === "1";';
    assert.deepEqual(flag(on, "on"), [0, "sampleBuild: on"]);
    assert.deepEqual(flag(off, "on"), [1, "sampleBuild: off"]);
    assert.deepEqual(flag(off, "off"), [0, "sampleBuild: off"]);
    assert.deepEqual(flag(on + off, "on"), [1, "sampleBuild: undetermined"]);
    assert.deepEqual(flag("exports.other = 1;", "on"), [1, "sampleBuild: undetermined"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
