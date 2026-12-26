#!/usr/bin/env node
// Catch any renderer, preload, collection-views, or mobile module that loads
// Effect at run time. Effect belongs in Electron main, services, and Node-only
// packages. Follows runtime imports, re-exports, dynamic imports, and require()
// transitively through relative modules and @dohc/* workspace packages.
import { existsSync, globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "@babel/parser";
import { isRendererSource, isUiSource } from "./check-ui-rules.mjs";
import { childNodes, importResolver, typeOnly } from "./lib/source-modules.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const fix =
  "Import types with `import type`, or move Effect coordination into Electron main, a service, or a Node-only package.";

function isMobileSource(path) {
  return (
    (path.startsWith("apps/mobile/app/") || path.startsWith("apps/mobile/src/")) &&
    /\.tsx?$/u.test(path) &&
    !/\.(?:test(?:-d)?|testSupport|spec)\./u.test(path) &&
    !/(?:^|\/)__tests__\//u.test(path) &&
    !path.endsWith("/testServer.ts") &&
    !path.endsWith("/testKeptDisk.ts")
  );
}

const isEffectSpecifier = (specifier) =>
  specifier === "effect" || specifier.startsWith("effect/") || specifier.startsWith("@effect/");

function readRuntimeImports(path, source) {
  const isJs = /\.[cm]?jsx?$/u.test(path);
  const program = parse(source, {
    createImportExpressions: true,
    sourceType: "unambiguous",
    plugins: isJs ? ["jsx"] : path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  }).program;
  const imports = [];
  const visit = (node) => {
    if (
      ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
    ) {
      if (node.source && !typeOnly(node)) imports.push(node.source.value);
    } else if (node.type === "ImportExpression") {
      if (node.source.type === "StringLiteral") imports.push(node.source.value);
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments[0]?.type === "StringLiteral"
    ) {
      imports.push(node.arguments[0].value);
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return imports;
}

export function checkEffectBoundary(root) {
  const resolveImport = importResolver(root, { includeJavaScript: true });
  const preload = "apps/desktop/src/preload.ts";
  const mobileEntry = "apps/mobile/index.js";
  const entries = [
    ...globSync("apps/desktop/src/renderer/**/*.{ts,tsx}", { cwd: root })
      .map((path) => path.replaceAll("\\", "/"))
      .filter(isRendererSource),
    ...(existsSync(join(root, preload)) ? [preload] : []),
    ...globSync("packages/collection-views/src/**/*.{ts,tsx}", { cwd: root })
      .map((path) => path.replaceAll("\\", "/"))
      .filter(isUiSource),
    ...(existsSync(join(root, mobileEntry)) ? [mobileEntry] : []),
    ...globSync("apps/mobile/{app,src}/**/*.{ts,tsx}", { cwd: root })
      .map((path) => path.replaceAll("\\", "/"))
      .filter(isMobileSource),
  ].sort();

  const reachedFrom = new Map(entries.map((path) => [path, null]));
  const failures = [];
  for (let index = 0, queue = [...entries]; index < queue.length; index += 1) {
    const path = queue[index];
    const imports = readRuntimeImports(path, readFileSync(join(root, path), "utf8"));
    for (const specifier of imports) {
      if (isEffectSpecifier(specifier)) {
        const chain = [path];
        while (reachedFrom.get(chain[0])) chain.unshift(reachedFrom.get(chain[0]));
        failures.push(
          `${chain[0]} loads ${specifier} at run time` +
            (chain.length > 1 ? ` through ${chain.slice(1).join(", ")}` : "") +
            `. ${fix}`,
        );
        continue;
      }
      const resolved = resolveImport(path, specifier);
      if (resolved && !reachedFrom.has(resolved)) {
        reachedFrom.set(resolved, path);
        queue.push(resolved);
      }
    }
  }
  return { failures, modules: reachedFrom.size };
}

if (import.meta.main) {
  const root = process.argv[2] ? resolve(process.argv[2]) : repoRoot;
  const { failures, modules } = checkEffectBoundary(root);
  if (failures.length) {
    console.error(
      "Effect boundary check failed:\n" + failures.map((failure) => `- ${failure}`).join("\n"),
    );
    process.exitCode = 1;
  } else {
    console.log(
      "Effect boundary check passed (" + modules + " renderer, preload, and mobile modules).",
    );
  }
}
