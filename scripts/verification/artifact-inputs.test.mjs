import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
