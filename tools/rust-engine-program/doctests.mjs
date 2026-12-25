#!/usr/bin/env node
// The Rust gate's doctest step. `cargo test --doc` compiles the whole workspace
// before it can report that no crate has a doctest, so this reads the sources
// first and runs Cargo only for the packages that may hold one:
//
//   node tools/rust-engine-program/doctests.mjs
//
// The reading errs towards running. A code block counts as a doctest unless its
// language is one rustdoc never runs, and documentation this cannot read (a
// block comment, a `#[doc = ...]` value) counts as one too.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Rustdoc runs a block with any other info string, or may: `should_panic`,
// `ignore-windows` and an empty one all run.
const NEVER_RUN = new Set(["text", "ignore", "json", "sh", "sql", "toml"]);

const LINE_DOC = /^\s*\/\/(?:\/(?!\/)|!)(.*)$/u;
const FENCE = /^\s*(?:>\s*|[-*+]\s+|\d+[.)]\s+)*(`{3,}|~{3,})\s*(.*?)\s*$/u;
const INDENTED = /^(?: {4}|\s*\t)\s*\S/u;
// Only a paragraph absorbs an indented line. After a blank line, heading, rule
// or link definition the same line starts a code block.
const NOT_PROSE = /^\s*(?:$|#|\[[^\]]*\]:|[-=_*\s]+$|`{3}|~{3})/u;
// A doc comment that opens after code on its line, or a block doc comment. A
// path pattern such as "docs/**" follows a path or a quote instead.
const UNREAD_DOC = /(?:^|[\s({[,;])\/\*(?:\*(?![*/])|!)|\S.*\/\/[/!].*(?:`{3}|~{3})/u;
const DOC_VALUE = /#!?\[(?:[^\]]*[\s(,])?doc\s*=/gu;

/** The 1-based lines of `source` where rustdoc may find a doctest it runs. */
export function possibleDoctests(source) {
  const found = new Set();
  for (const { index } of source.matchAll(DOC_VALUE))
    found.add(source.slice(0, index).split("\n").length);
  let fence = null;
  let previous = "";
  source.split(/\r?\n/u).forEach((line, index) => {
    const doc = LINE_DOC.exec(line)?.[1];
    if (doc === undefined) {
      if (!/^\s*\/\//u.test(line) && UNREAD_DOC.test(line)) found.add(index + 1);
      fence = null;
      previous = "";
      return;
    }
    const [, marks, info] = FENCE.exec(doc) ?? [];
    if (marks && info && !NEVER_RUN.has(info)) found.add(index + 1);
    if (fence) {
      if (marks?.startsWith(fence) && !info) fence = null;
    } else if (marks) {
      fence = marks;
      if (!info) found.add(index + 1);
    } else if (INDENTED.test(doc) && NOT_PROSE.test(previous)) found.add(index + 1);
    previous = doc;
  });
  return [...found].sort((a, b) => a - b);
}

function workspaceMembers(root) {
  const list = /^members\s*=\s*\[([^\]]*)\]/mu.exec(readFileSync(join(root, "Cargo.toml"), "utf8"));
  const members = [...(list?.[1] ?? "").matchAll(/^\s*"([^"]+)"/gmu)].map(([, path]) => path);
  if (!members.length || members.some((path) => path.includes("*")))
    throw new Error("Cargo.toml must list each workspace member by its path.");
  return members;
}

/** Each workspace library that may hold a doctest, with the places found. */
export function doctestPackages(root = repoRoot) {
  return workspaceMembers(root).flatMap((member) => {
    const manifest = readFileSync(join(root, member, "Cargo.toml"), "utf8");
    // Rustdoc tests libraries only, and Cargo refuses `--doc` for any other package.
    if (!existsSync(join(root, member, "src/lib.rs")) && !/^\[lib\]/mu.test(manifest)) return [];
    const places = readdirSync(join(root, member), { recursive: true })
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => path.endsWith(".rs"))
      .sort()
      .flatMap((path) =>
        possibleDoctests(readFileSync(join(root, member, path), "utf8")).map(
          (line) => `${member}/${path}:${line}`,
        ),
      );
    if (!places.length) return [];
    const name = /^\[package\][^[]*?^name\s*=\s*"([^"]+)"/mu.exec(manifest)?.[1];
    if (!name) throw new Error(`${member}/Cargo.toml names no package.`);
    return [{ name, places }];
  });
}

/** The Cargo arguments that run the doctests of `packages`. */
export const doctestArgs = (packages) => [
  "test",
  "--locked",
  "--doc",
  ...packages.flatMap(({ name }) => ["--package", name]),
];

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packages = doctestPackages();
  if (!packages.length) console.log("No workspace library has a doctest to run.");
  else {
    for (const { name, places } of packages) console.log(`${name}: ${places.join(", ")}`);
    const result = spawnSync("cargo", doctestArgs(packages), { cwd: repoRoot, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
