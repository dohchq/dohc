#!/usr/bin/env node
// Catch a renderer module that loads an operation declaration at run time.
// A declaration carries its CLI and MCP doors, which the renderer does not ship.
// The check follows value imports from every renderer source through relative modules and @dohc packages.
// It does not follow npm packages or a package export with no TypeScript source.
// It refuses a dynamic import whose module is not a string, because it cannot follow one.
import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "@babel/parser";
import { isRendererSource } from "./check-ui-rules.mjs";
import { childNodes, importResolver, typeOnly } from "./lib/source-modules.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const fix =
  "Import its types with `import type`, or import the schema from its contract module, such as @dohc/workspace-contracts/links.";

// A family file in workspace-contracts declares operations, however it spells its type.
const declarationFile = /^packages\/workspace-contracts\/src\/(?:.+\/)?[^/]*Declarations\.ts$/u;

// The modules a file loads when it runs, whether it declares an operation
// family, and whether it loads a module it does not name.
function readModule(path, source) {
  const program = parse(source, {
    createImportExpressions: true,
    sourceType: "module",
    plugins: path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  }).program;
  const imports = [];
  let declares = declarationFile.test(path);
  let unnamed = false;
  const visit = (node) => {
    if (
      ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
    ) {
      if (node.source && !typeOnly(node)) imports.push(node.source.value);
    } else if (node.type === "ImportExpression") {
      if (node.source.type === "StringLiteral") imports.push(node.source.value);
      else unnamed = true;
    } else if (
      node.type === "TSSatisfiesExpression" &&
      (node.typeAnnotation.typeName?.name === "OperationFamily" ||
        node.typeAnnotation.typeName?.name === "WriteFamily")
    ) {
      declares = true;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return { imports, declares, unnamed };
}

export function checkRendererDeclarations(root) {
  const resolveImport = importResolver(root);
  const sources = globSync("apps/desktop/src/renderer/**/*.{ts,tsx}", { cwd: root })
    .map((path) => path.replaceAll("\\", "/"))
    .filter(isRendererSource)
    .sort();
  const reachedFrom = new Map(sources.map((path) => [path, null]));
  const failures = [];
  for (let index = 0, queue = [...sources]; index < queue.length; index += 1) {
    const path = queue[index];
    const { imports, declares, unnamed } = readModule(path, readFileSync(join(root, path), "utf8"));
    if (unnamed)
      failures.push(
        path +
          " imports a module named by an expression, which this check cannot follow. Name the module with a string.",
      );
    if (declares) {
      const chain = [path];
      while (reachedFrom.get(chain[0])) chain.unshift(reachedFrom.get(chain[0]));
      failures.push(
        chain[0] +
          " loads the operation declarations in " +
          path +
          " at run time" +
          (chain.length > 2 ? " through " + chain.slice(1, -1).join(", ") : "") +
          ". " +
          fix,
      );
      continue;
    }
    for (const specifier of imports) {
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
  const { failures, modules } = checkRendererDeclarations(root);
  if (failures.length) {
    console.error(
      "Renderer declarations check failed:\n" +
        failures.map((failure) => "- " + failure).join("\n"),
    );
    process.exitCode = 1;
  } else {
    console.log("Renderer declarations check passed (" + modules + " modules the renderer loads).");
  }
}
