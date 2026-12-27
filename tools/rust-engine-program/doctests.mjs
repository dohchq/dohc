#!/usr/bin/env node
// The Rust gate's doctest step. `cargo test --doc` compiles the whole workspace
// before it can report that no crate has a doctest, so this reads the sources
// first and runs Cargo only when a library may hold one:
//
//   node tools/rust-engine-program/doctests.mjs
//
// The reading errs towards running. It knows a few plain forms that rustdoc
// never runs, and every other line that could hold code counts as a doctest. It
// does not parse Rust or Markdown, so it can miss code in a form that nobody
// here writes: documentation that a macro from another package writes, a block
// doc comment with no space or bracket before it, as in `m!(x/** ... */)`, or a
// text block inside a link definition. On main, warm-ci-caches.yml runs every
// doctest without this step whenever it refills the Rust policy cache.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const DOC_LINE = /^\s*\/\/(\/(?!\/)|!)(.*)$/u;
const FENCE = /`{3}|~{3}/u;
// Rustdoc runs a block with any other info string, or may: `should_panic`,
// `ignore-windows` and an empty one all run. Inside a list or a quote the block
// can end before its closing fence, so only one at the left edge is skipped.
const NEVER_RUN = /^ ?(`{3,}|~{3,})(?:text|ignore|json|sh|sql|toml)\s*$/u;
// Code that starts right after a quote or list marker, and any tab before the
// text, whose width depends on where it stands.
const CONTAINED_CODE = /^[\s>*+\-\d.)]*(?:[>*+\-.)]\s{5,}\S|\t)/u;
// After an HTML tag, what looks like a fence or a paragraph may be neither. That
// holds for the rest of the file, because a comment left open goes on through
// attributes and blank lines to the item's next doc comment.
const HTML = /^[\s>*+\-\d.)]*<(?:[!?/]|[a-z][a-z\d-]*(?:[\s/>]|$))/iu;
// A line that can only be text, perhaps the first of a list item. An indented
// line that follows such lines continues their paragraph.
const TEXT = /^\s*(?:(?:[-*+]|\d+[.)]) {1,4})?(?!\d+[.)](?:\s|$))[\p{L}\p{N}`"'(<]/u;
// A doc comment after code on its line, or a block doc comment. A path pattern
// such as "docs/**" follows a word, a quote or a placeholder instead.
const OTHER_DOC =
  /(?<![:/])\/\/(?:\/(?!\/)|!)|(?<![\w"])(?!(?<=[}*])\/\*\*["\\])\/\*(?:\*(?![*/])|!)/u;
// The value of a `doc` attribute, or a comment that may stand before its `=`.
const DOC_VALUE =
  /#!?\[[^\]]*\bdoc\s*=|\bdoc\s*(?:\/\*|=\s*(?:r?#*"|[\w:]+!|\$))|[([,]\s*doc\s*\/\/|\bdoc(?:test|_comment)!/gu;
const OTHER_SOURCE = /(?:\binclude!\s*[({[]|#!?\[[^\]]*\bpath\s*=)\s*(?:"([^"]*)"\s*[)}\],])?/gu;

const lineAt = (source, index) => source.slice(0, index).split("\n").length;

/** The 1-based lines of `source` where rustdoc may find a doctest it runs. */
export function possibleDoctests(source) {
  const found = new Set();
  for (const { index } of source.matchAll(DOC_VALUE)) found.add(lineAt(source, index));
  const lines = source.split(/\r?\n/u);
  // Rustdoc drops the indentation that all lines share, which is one space when
  // each line has it.
  const code = lines.some((line) => /^\S/u.test(DOC_LINE.exec(line)?.[2] ?? "")) ? 4 : 5;
  let comment, fence, html, paragraph;
  lines.forEach((line, index) => {
    const [, kind, doc] = DOC_LINE.exec(line) ?? [];
    if (kind !== comment) {
      comment = kind;
      fence = null;
      paragraph = null;
    }
    const mayRun = () => found.add(index + 1);
    if (kind === undefined) {
      if (!/^\s*\/\//u.test(line) && OTHER_DOC.test(line)) mayRun();
    } else if (fence) {
      if (doc.trim() === fence && /^ ?\S/u.test(doc)) fence = null;
      else if (FENCE.test(doc)) mayRun();
    } else if (!doc.trim()) paragraph = null;
    else if (FENCE.test(doc)) {
      fence = html ? null : NEVER_RUN.exec(doc)?.[1];
      if (!fence) mayRun();
      paragraph = null;
    } else {
      if (CONTAINED_CODE.test(doc) || (/^\s*/u.exec(doc)[0].length >= code && !paragraph)) mayRun();
      html ||= HTML.test(doc);
      paragraph = !html && paragraph !== false && TEXT.test(doc);
    }
  });
  return [...found].sort((a, b) => a - b);
}

/** The lines of a file that bring in a source this step does not read. */
function unreadSources(source, file, folder) {
  const inside = (path) => {
    const from = relative(folder, resolve(dirname(file), path));
    return path.endsWith(".rs") && !from.startsWith("..") && !isAbsolute(from);
  };
  return [...source.matchAll(OTHER_SOURCE)]
    .filter(([, path]) => !path || !inside(path))
    .map(({ index }) => lineAt(source, index));
}

function workspacePackages(root) {
  const args = ["metadata", "--no-deps", "--format-version", "1"];
  const result = spawnSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo metadata failed:\n${result.stderr}`);
  return JSON.parse(result.stdout).packages;
}

/** Each workspace library that may hold a doctest, with the places found. */
export function doctestPackages(root = repoRoot) {
  return workspacePackages(root).flatMap(({ name, manifest_path: manifest, targets }) => {
    // Cargo refuses `--doc` for a package that has no library.
    if (!targets.some(({ doctest }) => doctest)) return [];
    const folder = dirname(manifest);
    const files = readdirSync(folder, { recursive: true })
      .filter((path) => path.endsWith(".rs"))
      .map((path) => join(folder, path));
    for (const { doctest, src_path: file } of targets)
      if (doctest && !files.includes(file)) files.push(file);
    const places = files.sort().flatMap((file) => {
      const source = readFileSync(file, "utf8");
      const lines = [...possibleDoctests(source), ...unreadSources(source, file, folder)];
      return lines.map((line) => `${relative(root, file).replaceAll("\\", "/")}:${line}`);
    });
    return places.length ? [{ name, places }] : [];
  });
}

// The whole workspace, because one package can turn on a feature of another. A
// doctest behind such a feature is left out when its own package builds alone.
export const DOCTEST_ARGS = ["test", "--locked", "--workspace", "--doc"];

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packages = doctestPackages();
  if (!packages.length) console.log("No workspace library has a doctest to run.");
  else {
    for (const { name, places } of packages) console.log(`${name}: ${places.join(", ")}`);
    const result = spawnSync("cargo", DOCTEST_ARGS, { cwd: repoRoot, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
