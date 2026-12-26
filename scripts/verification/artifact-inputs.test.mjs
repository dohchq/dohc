import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildWorkspaceEngine,
  parseBuildArguments,
} from "../../apps/desktop/scripts/build-workspace-engine.mjs";
import {
  archiveInputs,
  archiveKey,
  embeddedFiles,
  mainArchiveRun,
  unkeyedInputs,
} from "./rust-archive.mjs";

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

test("the engine build is optimized unless asked, and then only this repository's crates are not", async (t) => {
  const target = "x86_64-pc-windows-msvc";
  assert.deepEqual(parseBuildArguments([]), { target: undefined, unoptimized: false });
  assert.deepEqual(parseBuildArguments(["--target", target]), { target, unoptimized: false });
  assert.deepEqual(parseBuildArguments(["--target", target, "--unoptimized"]), {
    target,
    unoptimized: true,
  });
  assert.throws(() => parseBuildArguments(["--target", "--unoptimized"]), /Usage/u);
  assert.throws(() => parseBuildArguments(["--optimized"]), /Usage/u);

  const root = mkdtempSync(join(tmpdir(), "dohc-engine-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "Cargo.toml"), readFileSync("Cargo.toml"));
  const summary = join(root, "summary.md");
  const build = async (options) => {
    const calls = [];
    await buildWorkspaceEngine({
      repoRoot: root,
      desktopDir: join(root, "desktop"),
      target,
      env: { GITHUB_STEP_SUMMARY: summary },
      runCargo: async (_command, args) => {
        calls.push(args);
        if (args[0] === "metadata")
          return {
            stdout: JSON.stringify({ packages: [{ name: "member-a" }, { name: "member-b" }] }),
          };
        const directory = join(root, "target", target, "release");
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, "dohc-workspace-engine.exe"), "engine");
        return { stdout: "" };
      },
      ...options,
    });
    return calls;
  };
  const shipped = ["build", "--release", "--bin", "dohc-workspace-engine", "--target", target];
  assert.deepEqual(await build(), [shipped]);
  assert.match(readFileSync(summary, "utf8"), /built here, optimized\.\n$/u);

  // Every vendored crate has a patch entry, so none silently stays optimized.
  const vendored = readdirSync("vendor").map(
    (folder) =>
      readFileSync(join("vendor", folder, "Cargo.toml"), "utf8").match(/^name = "(.+)"/mu)[1],
  );
  const [metadata, unoptimized] = await build({ unoptimized: true });
  assert.deepEqual(metadata, ["metadata", "--no-deps", "--format-version", "1"]);
  assert.deepEqual(unoptimized.slice(0, shipped.length), shipped);
  assert.deepEqual(
    unoptimized
      .slice(shipped.length)
      .filter((arg) => arg !== "--config")
      .sort(),
    ["member-a", "member-b", ...vendored]
      .map((name) => `profile.release.package.${name}.opt-level=0`)
      .sort(),
  );
  assert.match(readFileSync(summary, "utf8"), /NOT optimized, for a pull request check only\.\n$/u);
});

// A checkout whose committed files are the ones on disk, listed as Git lists them.
function checkout(t, files) {
  const root = mkdtempSync(join(tmpdir(), "dohc-rust-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const objects = new Map();
  const commit = (changes) => {
    for (const [path, text] of Object.entries(changes)) {
      if (text === null) objects.delete(path);
      else {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
        objects.set(path, `100644 blob ${text}`);
      }
    }
  };
  const list = (_, paths) =>
    [...objects]
      .filter(([file]) => paths.some((path) => file === path || file.startsWith(`${path}/`)))
      .map(([path, object]) => ({ object, path }));
  commit(files);
  return { root, commit, inputs: () => archiveInputs(root, list) };
}

test("the Rust archive key covers this checkout, with the files its sources embed", () => {
  const inputs = archiveInputs();
  for (const path of [
    "Cargo.lock",
    "crates/dohc-workspace-engine/Cargo.toml",
    "packages/ydoc-projection/src/fixtures/body-sequence.json",
    "tools/rust-engine-program/ydoc-replay-goldens.json",
  ])
    assert.match(inputs.get(path) ?? "", /^100644 blob [0-9a-f]{40}$/u, path);
});

test("the Rust archive key changes with every kind of compiled input and with nothing else", (t) => {
  const {
    root,
    commit,
    inputs: current,
  } = checkout(t, {
    "Cargo.toml": "[workspace]\n",
    "crates/a/src/lib.rs":
      'const A: &str = include_str!("../../../packages/shared/cases.json");\nconst B: &[u8] = include_bytes!(\n    "../migrations/1.sql",\n);\n',
    "crates/a/migrations/1.sql": "one",
    "packages/shared/cases.json": "[]",
    "packages/shared/other.json": "[]",
  });
  const key = () => archiveKey(current(), { root, env: {} });
  let last = key();
  const step = (name, changes, same = false) => {
    commit(changes);
    const next = key();
    assert[same ? "equal" : "notEqual"](next, last, name);
    last = next;
  };
  step("a file no Rust source reads", { "packages/shared/other.json": "[1]" }, true);
  step("an embedded file outside the crates", { "packages/shared/cases.json": "[1]" });
  step("an edited migration", { "crates/a/migrations/1.sql": "two" });
  step("an added migration", { "crates/a/migrations/2.sql": "three" });
  step("a deleted migration", { "crates/a/migrations/2.sql": null });
  step("a vendored source", { "vendor/b/src/lib.rs": "" });
  step("the test inventory's settings", { ".config/nextest.toml": "[profile.default]\n" });

  const inputs = current();
  const compiled = { CARGO_PROFILE_DEV_DEBUG: "0", RUSTFLAGS: "", ImageOS: "ubuntu24" };
  const base = archiveKey(inputs, { root, env: compiled });
  assert.equal(archiveKey(inputs, { root, env: { ...compiled, GITHUB_RUN_ID: "1" } }), base);
  assert.notEqual(archiveKey(inputs, { root, env: { ...compiled, RUSTFLAGS: "-g" } }), base);
  assert.notEqual(archiveKey(inputs, { root: join(root, "moved"), env: compiled }), base);

  commit({ "crates/a/build.rs": "fn main() {}" });
  assert.equal(current(), null, "a build script, which can read anything");
  commit({ "crates/a/build.rs": null });
  assert.deepEqual(current(), inputs);

  commit({ "packages/shared/cases.json": null });
  assert.equal(current(), null, "an embedded file that is not committed");
});

test("a Rust source that embeds a file by a computed path has no archive key", () => {
  assert.deepEqual(
    embeddedFiles([["crates/a/src/lib.rs", 'include!("x.rs"); include_str!["../y"]']]),
    ["crates/a/src/x.rs", "crates/a/y"],
  );
  for (const computed of [
    'include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/x"))',
    'include!(concat!(env!("OUT_DIR"), "/generated.rs"))',
  ])
    assert.equal(embeddedFiles([["crates/a/src/lib.rs", computed]]), null);
});

test("an archive is reusable only when its key holds everything rustc read", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-rust-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (lines) => writeFileSync(join(root, "a-1.d"), lines.join("\n") + "\n");
  const inputs = new Map([
    ["crates/a/src/lib.rs", "1"],
    ["packages/shared/two words.json", "2"],
  ]);
  const read = [
    "target/debug/deps/a-1.d: crates/a/src/lib.rs packages/shared/two\\ words.json",
    "",
    "crates/a/src/lib.rs:",
    "crates/a/src/../../../packages/shared/two\\ words.json:",
    `${join(root, "crates/a/src/lib.rs")}:`,
    "target/debug/build/a-1/out/generated.rs:",
    "../registry/src/dependency/src/lib.rs:",
    "",
    "# env-dep:CARGO_MANIFEST_DIR=crates/a",
  ];
  write(read);
  assert.deepEqual(unkeyedInputs(inputs, root, root), []);
  write([...read, "# env-dep:BUILD_LABEL=x", "docs/notes.md:"]);
  assert.deepEqual(unkeyedInputs(inputs, root, root), ["$BUILD_LABEL", "docs/notes.md"]);

  // Cargo.lock pins a registry crate and what its build script writes, but not ours.
  const generated = "# env-dep:OUT_DIR=target/debug/build/a-1/out";
  write([...read, generated]);
  assert.deepEqual(unkeyedInputs(inputs, root, root), ["$OUT_DIR"]);
  const registry = ["../registry/src/dependency/src/lib.rs:", "", generated];
  write(registry);
  assert.deepEqual(unkeyedInputs(inputs, root, root), []);
  write([...registry, "# env-dep:SOMETHING=x"]);
  assert.deepEqual(unkeyedInputs(inputs, root, root), ["$SOMETHING"]);
});

test("only an archive that main uploaded, and that will not expire soon, is reused", async () => {
  const day = 24 * 60 * 60_000;
  const artifact = (id, run = {}, extra = {}) => ({
    name: "rust-tests-key",
    expired: false,
    expires_at: new Date(8 * day).toISOString(),
    workflow_run: { id, head_branch: "main", repository_id: 1, head_repository_id: 1, ...run },
    ...extra,
  });
  const push = {
    id: 7,
    event: "push",
    path: ".github/workflows/pr-checks.yml",
    head_branch: "main",
  };
  const find = (artifacts, status = 200, run = push) =>
    mainArchiveRun("rust-tests-key", {
      env: {
        GITHUB_API_URL: "https://api.invalid",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_REPOSITORY_ID: "1",
        GITHUB_TOKEN: "t",
      },
      now: () => 0,
      request: async (url) =>
        new Response(JSON.stringify(url.endsWith("/actions/runs/7") ? run : { artifacts }), {
          status,
        }),
    });
  const refused = [
    artifact(1, { head_branch: "topic" }),
    artifact(2, { head_repository_id: 2 }),
    artifact(3, {}, { expired: true }),
    artifact(4, {}, { expires_at: new Date(day).toISOString() }),
    artifact(5, {}, { name: "rust-tests-other" }),
    artifact(6, {}, { workflow_run: null }),
    artifact(8, { repository_id: 2, head_repository_id: 2 }),
  ];
  assert.equal(await find(refused), null);
  assert.equal(await find([...refused, artifact(7)]), 7);
  assert.equal(await find([artifact(7)], 500), null);
  // A job rerun later in the week still needs the original archive.
  for (const remaining of [3 * day, 7 * day, 7 * day + 30 * 60_000]) {
    assert.equal(
      await find([artifact(7, {}, { expires_at: new Date(remaining).toISOString() })]),
      null,
    );
  }
  // A PR can also have main as its head branch. Only a push to main publishes the shared archive.
  for (const change of [
    { event: "pull_request" },
    { path: ".github/workflows/other.yml" },
    { head_branch: "topic" },
    { id: 8 },
  ]) {
    assert.equal(await find([artifact(7)], 200, { ...push, ...change }), null);
  }
});
