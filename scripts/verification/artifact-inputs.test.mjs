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
