#!/usr/bin/env node
// Enforce dohc-interface copy invariants across @dohc/interface-words strings:
// no generic OK/Yes/Confirm labels, no "Are you sure?", no "couldn't" (use
// "could not"), no em or en dashes, no exclamation marks, no hype or filler
// words, and lowercase "dohc".
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..");
const { parse } = createRequire(join(repoRoot, "package.json"))("@babel/parser");

const genericConfirm = /^(?:OK|Yes|Confirm)$/u;
const confirmTokens = new Set([
  "ok",
  "confirm",
  "confirmation",
  "confirmations",
  "button",
  "buttons",
  "action",
  "actions",
  "submit",
  "accept",
  "primary",
  "danger",
]);
function isConfirmKey(key) {
  if (!key) return false;
  return key
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .some((token) => confirmTokens.has(token));
}
const copyChecks = [
  [
    "are-you-sure",
    (text) => /\bare you sure\?/iu.test(text),
    "Name the exact action and object instead of asking 'Are you sure?'.",
  ],
  ["couldnt", (text) => /\bcouldn['’]t\b/iu.test(text), "Write 'could not', not 'couldn't'."],
  ["dash", (text) => /[—–]/u.test(text), "Use a period or comma instead of an em or en dash."],
  ["exclamation", (text) => /!/u.test(text), "Keep interface copy calm; remove exclamation marks."],
  [
    "hype-or-filler",
    (text) =>
      /\b(?:magically|just works|powered by ai|seamless|please|simply|currently)\b/iu.test(text),
    "Cut hype and filler words (magically, just works, powered by AI, seamless, please, simply, currently).",
  ],
  [
    "brand-case",
    (text) => /\b(?:Dohc|DOHC)\b/u.test(text),
    "Write 'dohc' in lowercase, even at the start of a sentence.",
  ],
];

function childNodes(node) {
  const result = [];
  for (const [key, value] of Object.entries(node)) {
    if (
      [
        "loc",
        "start",
        "end",
        "extra",
        "comments",
        "leadingComments",
        "trailingComments",
        "innerComments",
      ].includes(key)
    )
      continue;
    for (const child of Array.isArray(value) ? value : [value])
      if (typeof child?.type === "string") result.push(child);
  }
  return result;
}

export function scanInterfaceWordsSource(path, source) {
  const program = parse(source, { sourceType: "module", plugins: ["typescript"] }).program;
  const isConfirmFile = path.replaceAll("\\", "/").endsWith("/confirmations.ts");
  const findings = [];
  const check = (text, line, inConfirmContext) => {
    if (!text) return;
    if (inConfirmContext && genericConfirm.test(text.trim())) {
      findings.push({
        path,
        line,
        rule: "generic-confirm",
        value: text,
        hint: "Label buttons with their verb, never OK, Yes, or Confirm.",
      });
    }
    for (const [rule, predicate, hint] of copyChecks) {
      if (predicate(text)) findings.push({ path, line, rule, value: text, hint });
    }
  };
  const propertyKeyName = (node) =>
    node?.type === "Identifier" ? node.name : node?.type === "StringLiteral" ? node.value : null;
  const visit = (node, parent, inConfirmContext) => {
    if (
      parent?.type === "ImportDeclaration" ||
      parent?.type === "TSLiteralType" ||
      (parent?.type === "ExportNamedDeclaration" && parent.source === node) ||
      (parent?.type === "ExportAllDeclaration" && parent.source === node) ||
      (parent?.type === "SwitchCase" && parent.test === node) ||
      (parent?.type === "ObjectProperty" && parent.key === node)
    )
      return;
    const nextConfirm =
      inConfirmContext ||
      (node.type === "ObjectProperty" && isConfirmKey(propertyKeyName(node.key))) ||
      (node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        isConfirmKey(node.id.name));
    if (node.type === "StringLiteral") {
      check(node.value, node.loc.start.line, nextConfirm);
      return;
    }
    if (node.type === "TemplateLiteral") {
      const joined = node.quasis.map((q) => q.value.cooked ?? q.value.raw).join("X");
      check(joined, node.loc.start.line, nextConfirm);
      for (const expr of node.expressions) visit(expr, node, nextConfirm);
      return;
    }
    for (const child of childNodes(node)) visit(child, node, nextConfirm);
  };
  visit(program, null, isConfirmFile);
  return findings;
}

export function checkInterfaceWords(root) {
  const files = globSync("packages/interface-words/src/**/*.ts", { cwd: root })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !/\.(?:test|spec)\./u.test(path))
    .sort();
  const failures = [];
  for (const path of files) {
    const findings = scanInterfaceWordsSource(path, readFileSync(join(root, path), "utf8"));
    for (const finding of findings) {
      failures.push(
        `${finding.path}:${finding.line}: ${finding.rule}: ${JSON.stringify(finding.value)}. ${finding.hint}`,
      );
    }
  }
  return { failures, files: files.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.argv[2] ? resolve(process.argv[2]) : repoRoot;
  const { failures, files } = checkInterfaceWords(root);
  if (failures.length) {
    console.error(
      "Interface words check failed:\n" + failures.map((failure) => `- ${failure}`).join("\n"),
    );
    process.exitCode = 1;
  } else {
    console.log(`Interface words check passed (${files} word files).`);
  }
}
