#!/usr/bin/env node
// Catch any renderer, preload, collection-views, or mobile module that loads
// Effect at run time. Effect belongs in Electron main, services, and Node-only
// packages. Follows runtime imports, re-exports, dynamic imports, and require()
// transitively through relative modules and @dohc/* workspace packages.
import { existsSync, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRendererSource, isUiSource } from "./check-ui-rules.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const { parse } = createRequire(join(repoRoot, "package.json"))("@babel/parser");
const fix =
  "Import types with `import type`, or move Effect coordination into Electron main, a service, or a Node-only package.";
const tsExtensions = [".ts", ".tsx"];
const jsExtensions = [".js", ".jsx", ".mjs", ".cjs"];
const allExtensions = [...tsExtensions, ...jsExtensions];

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

const typeOnly = (node) =>
  node.importKind === "type" ||
  node.exportKind === "type" ||
  (node.specifiers?.length > 0 &&
    node.specifiers.every(
      (specifier) => specifier.importKind === "type" || specifier.exportKind === "type",
    ));

const isEffectSpecifier = (specifier) =>
  specifier === "effect" || specifier.startsWith("effect/") || specifier.startsWith("@effect/");

function readRuntimeImports(path, source) {
  const isJs = /\.[cm]?jsx?$/u.test(path);
  const program = parse(source, {
    sourceType: "unambiguous",
    plugins: isJs ? ["jsx"] : path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  }).program;
  const imports = [];
  const visit = (node) => {
    if (
      ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
    ) {
      if (node.source && !typeOnly(node)) imports.push(node.source.value);
    } else if (
      node.type === "ImportExpression" ||
      (node.type === "CallExpression" && node.callee.type === "Import")
    ) {
      const [argument] = node.type === "ImportExpression" ? [node.source] : node.arguments;
      if (argument?.type === "StringLiteral") imports.push(argument.value);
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

function workspacePackages(root) {
  const packages = new Map();
  for (const path of globSync("{apps,packages,services}/*/package.json", { cwd: root })) {
    const manifest = JSON.parse(readFileSync(join(root, path), "utf8"));
    if (manifest.name?.startsWith("@dohc/"))
      packages.set(manifest.name, {
        dir: posix.dirname(path.replaceAll("\\", "/")),
        exports: manifest.exports ?? {},
      });
  }
  return packages;
}

function sourceFile(root, path) {
  const candidates = /\.[cm]?js$/u.test(path)
    ? [...tsExtensions.map((extension) => path.replace(/\.[cm]?js$/u, extension)), path]
    : allExtensions.includes(posix.extname(path))
      ? [path]
      : [
          ...allExtensions.map((extension) => path + extension),
          ...allExtensions.map((extension) => path + "/index" + extension),
        ];
  return candidates.find((candidate) => existsSync(join(root, candidate))) ?? null;
}

function resolveImport(root, packages, from, request) {
  const specifier = request.replace(/[?#].*$/u, "");
  if (specifier.startsWith("."))
    return sourceFile(root, posix.join(posix.dirname(from), specifier));
  const name = specifier.split("/").slice(0, 2).join("/");
  const workspacePackage = packages.get(name);
  if (!workspacePackage) return null;
  const target = workspacePackage.exports["." + specifier.slice(name.length)];
  const path = typeof target === "string" ? target : (target?.types ?? target?.default);
  return typeof path === "string" ? sourceFile(root, posix.join(workspacePackage.dir, path)) : null;
}

export function checkEffectBoundary(root) {
  const packages = workspacePackages(root);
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
      const resolved = resolveImport(root, packages, path, specifier);
      if (resolved && !reachedFrom.has(resolved)) {
        reachedFrom.set(resolved, path);
        queue.push(resolved);
      }
    }
  }
  return { failures, modules: reachedFrom.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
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
