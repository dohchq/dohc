import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactSourceFingerprint, engineBinaryCacheKey } from "./build.mjs";
import { createPrepareFixture } from "./prepare-fixture.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dohc-artifact-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  put("package.json", '{"type":"module"}');
  put(
    "apps/desktop/package.json",
    JSON.stringify({ name: "@dohc/desktop", dependencies: { "@dohc/consumer": "workspace:*" } }),
  );
  put(
    "packages/consumer/package.json",
    JSON.stringify({
      name: "@dohc/consumer",
      dependencies: { "@dohc/security-contract": "workspace:*" },
    }),
  );
  put(
    "packages/security-contract/package.json",
    '{"name":"@dohc/security-contract","type":"module"}',
  );
  put("packages/security-contract/src/index.mjs", "export const permission = 'read';");
  put(
    "packages/consumer/src/index.mjs",
    "export {permission} from '../../security-contract/src/index.mjs';",
  );
  put(
    "apps/desktop/src/main.mjs",
    "export {permission} from '../../../packages/consumer/src/index.mjs';",
  );
  return { root, put };
}

// The repository tracks .claude/skills as a link to a folder.
test("a production string naming a folder reads a folder link it holds as the link", (t) => {
  const { root, put } = fixture(t);
  put("skills/one/SKILL.md", "one");
  put("other/one/SKILL.md", "other");
  mkdirSync(join(root, ".claude"));
  symlinkSync("../skills", join(root, ".claude/skills"), "dir");
  put("apps/desktop/src/main.mjs", 'export const home = ".claude";');
  const before = artifactSourceFingerprint("desktop", root);
  rmSync(join(root, ".claude/skills"));
  symlinkSync("../other", join(root, ".claude/skills"), "dir");
  assert.notEqual(artifactSourceFingerprint("desktop", root), before);
});

test("a new end-to-end spec leaves the desktop build current", (t) => {
  const { root, put } = fixture(t);
  put("apps/desktop/playwright.config.ts", 'export default { testDir: "./e2e" };');
  put("apps/desktop/e2e/helpers/launch.ts", "export const launch = 1;");
  put("apps/desktop/src/folder.mjs", "export const folder = (slug) => `apps/${slug}`;");
  const before = artifactSourceFingerprint("desktop", root);
  put("apps/desktop/e2e/new.spec.ts", "test('new', () => {});");
  put("apps/desktop/e2e/helpers/extra.ts", "export const extra = 1;");
  assert.equal(artifactSourceFingerprint("desktop", root), before);
});

test("prepared engines transfer across checkout paths and still reject changed inputs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-prepared-transfer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const producer = join(root, "producer", "checkout"),
    worker = join(root, "worker", "checkout");
  mkdirSync(producer, { recursive: true });
  const prepare = createPrepareFixture(producer, new URL("./build.mjs", import.meta.url));
  const built = prepare();
  assert.equal(built.status, 0, built.stderr);
  cpSync(producer, worker, { recursive: true });
  const check = () =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const exec = cp.execFileSync;
    cp.execFileSync = (command, ...args) => command === 'rustc' ? Buffer.from('fixture rustc') : exec(command, ...args);
    syncBuiltinESMExports();
    const {assertPrepared, enginePath} = await import('./scripts/verification/build.mjs');
    assertPrepared({engineOnly: true, engineBinary: enginePath});
  `,
      ],
      { cwd: worker, encoding: "utf8", timeout: 20_000 },
    );
  assert.equal(check().status, 0, "an unchanged engine transfers to the worker");
  const cargo = join(root, "worker", ".cargo");
  mkdirSync(cargo);
  writeFileSync(join(cargo, "config.toml"), '[build]\nrustflags = ["--cfg", "changed"]\n');
  const changedConfig = check();
  assert.equal(changedConfig.status, 1);
  assert.match(changedConfig.stderr, /does not match this checkout/);
  rmSync(cargo, { recursive: true });
  assert.equal(check().status, 0, "removing the extra configuration restores compatibility");
  writeFileSync(
    join(
      worker,
      "target/debug/dohc-workspace-engine" + (process.platform === "win32" ? ".exe" : ""),
    ),
    "changed binary",
  );
  const changedBinary = check();
  assert.equal(changedBinary.status, 1);
  assert.match(changedBinary.stderr, /does not match this checkout/);
});

test("production receipts follow a real transitive security consumer", async (t) => {
  const { root, put } = fixture(t);
  const before = artifactSourceFingerprint("desktop", root);
  const entry = pathToFileURL(join(root, "apps/desktop/src/main.mjs")).href;
  assert.equal((await import(entry)).permission, "read");
  put("packages/security-contract/src/index.mjs", "export const permission = 'write';");
  assert.notEqual(artifactSourceFingerprint("desktop", root), before);
  const result = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `console.log((await import(${JSON.stringify(entry)})).permission)`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.trim(), "write");
});

test("receipts cover new configuration, manifests, lockfiles, Cargo and vendor inputs", (t) => {
  const { root, put } = fixture(t);
  const exec = childProcess.execFileSync;
  childProcess.execFileSync = (command, ...args) =>
    command === "rustc" ? Buffer.from("fixture compiler") : exec(command, ...args);
  syncBuiltinESMExports();
  try {
    for (const [kind, paths] of Object.entries({
      desktop: [
        "apps/desktop/new.config.mjs",
        "packages/security-contract/package.json",
        "pnpm-lock.yaml",
        "apps/desktop/.env.production.local",
      ],
      engine: [
        "Cargo.toml",
        "Cargo.lock",
        "rust-toolchain",
        ".cargo/config.toml",
        "vendor/library/src/lib.rs",
      ],
    })) {
      for (const path of paths) {
        const before = artifactSourceFingerprint(kind, root);
        put(
          path,
          path.endsWith("package.json")
            ? '{"name":"@dohc/security-contract","changed":true}'
            : "changed input",
        );
        assert.notEqual(artifactSourceFingerprint(kind, root), before, path);
      }
    }
  } finally {
    childProcess.execFileSync = exec;
    syncBuiltinESMExports();
  }
});

test("preparation reuses artifacts after a verification-only edit", async (t) => {
  for (const platform of ["linux", "darwin", "win32"])
    await t.test(platform, (context) => {
      const root = mkdtempSync(join(tmpdir(), "dohc-prepare-artifact-"));
      context.after(() => rmSync(root, { recursive: true, force: true }));
      const prepare = createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
      const first = prepare({ platform });
      assert.equal(first.status, 0, first.stderr);
      writeFileSync(join(root, "scripts/verification/extra.test.mjs"), "new test");
      const second = prepare({ platform });
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout.trim().split("\n").at(-1)).desktopPrepared, true);
      const builds = readFileSync(join(root, ".dohc-dev/calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse)
        .filter((call) => call.command === "cargo" || call.args.at(-1) === "build");
      assert.equal(builds.length, 4);
    });
});

test("runtime receipts reuse exact outputs and reject source, output and environment drift", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-runtime-receipt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  createPrepareFixture(root, new URL("./build.mjs", import.meta.url));
  copyFileSync(
    new URL("../../tools/rust-engine-program/build-slot.mjs", import.meta.url),
    join(root, "tools/rust-engine-program/build-slot.mjs"),
  );
  writeFileSync(
    join(root, ".gitignore"),
    readFileSync(join(root, ".gitignore"), "utf8") + "packages/app-backend-runtime/dist/\n",
  );
  const runtime = join(root, "packages/app-backend-runtime");
  mkdirSync(join(runtime, "scripts"), { recursive: true });
  mkdirSync(join(runtime, "src"));
  writeFileSync(
    join(runtime, "package.json"),
    '{"name":"@dohc/app-backend-runtime","type":"module","scripts":{"build":"node scripts/build.mjs"}}',
  );
  writeFileSync(join(runtime, "src/index.ts"), "original source");
  copyFileSync(
    new URL("../../packages/app-backend-runtime/scripts/build.mjs", import.meta.url),
    join(runtime, "scripts/build.mjs"),
  );
  const esbuild = join(runtime, "node_modules/esbuild");
  mkdirSync(esbuild, { recursive: true });
  writeFileSync(join(esbuild, "package.json"), '{"type":"module","exports":"./index.mjs"}');
  writeFileSync(
    join(esbuild, "index.mjs"),
    `import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';export async function build(options){mkdirSync(options.outdir,{recursive:true});writeFileSync(join(options.outdir,'index.mjs'),readFileSync(options.entryPoints.index));appendFileSync(${JSON.stringify(join(root, ".dohc-dev/runtime-calls"))},${JSON.stringify("build\n")});}`,
  );
  const run = (env) =>
    execFileSync(process.execPath, [join(runtime, "scripts/build.mjs")], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
  run();
  assert.match(run(), /reuse prepared bundle/);
  assert.equal(readFileSync(join(root, ".dohc-dev/runtime-calls"), "utf8"), "build\n");
  writeFileSync(join(runtime, "dist/index.mjs"), "stale dist");
  assert.doesNotMatch(run(), /reuse/);
  writeFileSync(join(runtime, "src/index.ts"), "changed source");
  assert.doesNotMatch(run(), /reuse/);
  assert.equal(readFileSync(join(runtime, "dist/index.mjs"), "utf8"), "changed source");
  assert.doesNotMatch(run({ ESBUILD_BINARY_PATH: "changed-compiler" }), /reuse/);
  assert.equal(readFileSync(join(root, ".dohc-dev/runtime-calls"), "utf8"), "build\n".repeat(4));
});

test("engine production fingerprint ignores JS/TS/doc edits and tracks Rust inputs and build script", (t) => {
  const { root, put } = fixture(t);
  put("Cargo.toml", '[workspace]\nmembers = ["crates/demo"]\n');
  put("Cargo.lock", "version = 4\n");
  put("rust-toolchain.toml", '[toolchain]\nchannel = "1.96.1"\n');
  put("crates/demo/Cargo.toml", '[package]\nname = "demo"\n');
  put(
    "crates/demo/src/lib.rs",
    '/// Mirrors `packages/security-contract/src/index.mjs`.\npub fn ok() -> bool { true }\n#[cfg(test)]\nmod tests { const _: &str = include_str!("../../../package.json"); }\n',
  );
  put("apps/desktop/scripts/build-workspace-engine.mjs", "export const v = 1;\n");
  const exec = childProcess.execFileSync;
  childProcess.execFileSync = (command, ...args) =>
    command === "rustc" ? Buffer.from("fixture compiler") : exec(command, ...args);
  syncBuiltinESMExports();
  try {
    const before = artifactSourceFingerprint("engine", root);
    const beforeLinuxKey = engineBinaryCacheKey("linux-debug", root);
    const beforeWinKey = engineBinaryCacheKey("windows-release", root);
    assert.equal(beforeLinuxKey, `linux-engine-bin-v1-${before}`);
    assert.match(beforeWinKey, /^windows-2025-engine-bin-v1-[a-f0-9]{64}$/u);
    assert.throws(() => engineBinaryCacheKey("other", root), /Unknown engine cache variant/u);
    for (const [path, value] of [
      ["package.json", '{"type":"module","name":"changed"}'],
      ["pnpm-lock.yaml", "lockfileVersion: '9.0'\n"],
      ["README.md", "updated docs\n"],
      ["packages/security-contract/src/index.mjs", "export const permission = 'write';"],
      ["scripts/check-ui-rules.mjs", "export const ok = true;\n"],
    ]) {
      put(path, value);
      assert.equal(artifactSourceFingerprint("engine", root), before, `ignored ${path}`);
      assert.equal(engineBinaryCacheKey("linux-debug", root), beforeLinuxKey, `ignored ${path}`);
      assert.equal(engineBinaryCacheKey("windows-release", root), beforeWinKey, `ignored ${path}`);
    }
    put("apps/desktop/scripts/build-workspace-engine.mjs", "export const v = 2;\n");
    assert.equal(artifactSourceFingerprint("engine", root), before);
    assert.notEqual(engineBinaryCacheKey("windows-release", root), beforeWinKey);

    put("crates/demo/src/lib.rs", "pub fn ok() -> bool { false }\n");
    assert.notEqual(artifactSourceFingerprint("engine", root), before);
  } finally {
    childProcess.execFileSync = exec;
    syncBuiltinESMExports();
  }
});

function stripCfgTestItems(text) {
  let out = "";
  let pos = 0;
  const attr = /^#\[cfg\(test\)\]/gmu;
  for (let match = attr.exec(text); match; match = attr.exec(text)) {
    if (match.index < pos) continue;
    out += text.slice(pos, match.index);
    let cursor = match.index + match[0].length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    while (text.startsWith("#[", cursor)) {
      const end = text.indexOf("]", cursor);
      if (end < 0) break;
      cursor = end + 1;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    }
    const brace = text.indexOf("{", cursor);
    const semi = text.indexOf(";", cursor);
    if (semi >= 0 && (brace < 0 || semi < brace)) {
      pos = semi + 1;
    } else if (brace >= 0) {
      let depth = 0;
      let i = brace;
      for (; i < text.length; i++) {
        if (text[i] === "{") depth++;
        else if (text[i] === "}") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
      pos = i;
    } else {
      pos = text.length;
    }
    attr.lastIndex = pos;
  }
  return out + text.slice(pos);
}

test("production Rust sources stay inside crates and vendor with no build scripts", () => {
  const buildScripts = execFileSync(
    "git",
    ["ls-files", "crates/**/build.rs", "vendor/**/build.rs"],
    {
      encoding: "utf8",
    },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  assert.deepEqual(
    buildScripts,
    [],
    "A Rust build.rs can read inputs outside crates/; register its inputs in build.mjs before adding one.",
  );
  const sources = execFileSync("git", ["ls-files", "crates/**/*.rs"], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const external = [];
  for (const file of sources) {
    if (/(?:^|\/)(?:tests|__tests__)\/|(?:^|\/)tests\.rs$|_tests\.rs$/u.test(file)) continue;
    const production = stripCfgTestItems(readFileSync(file, "utf8"));
    for (const match of production.matchAll(/include_(?:str|bytes)!\s*\(\s*"([^"]+)"/gu)) {
      const target = join(dirname(file), match[1]).replaceAll("\\", "/");
      if (
        (!target.startsWith("crates/") && !target.startsWith("vendor/")) ||
        /(?:^|\/)(?:tests|__tests__|testing|e2e)\//u.test(target)
      ) {
        external.push(`${file} -> ${target}`);
      }
    }
  }
  assert.deepEqual(
    external,
    [],
    "Production include_str!/include_bytes! outside crates/ or vendor/ must be registered in artifactSourceFingerprint('engine').",
  );
});
