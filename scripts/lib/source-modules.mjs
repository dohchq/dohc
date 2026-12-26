import { existsSync, globSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

export function childNodes(node) {
  const result = [];
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value])
      if (
        typeof child?.type === "string" &&
        child.type !== "CommentLine" &&
        child.type !== "CommentBlock"
      )
        result.push(child);
  }
  return result;
}

export const typeOnly = (node) =>
  node.importKind === "type" ||
  node.exportKind === "type" ||
  (node.specifiers?.length > 0 &&
    node.specifiers.every(
      (specifier) => specifier.importKind === "type" || specifier.exportKind === "type",
    ));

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

const tsExtensions = [".ts", ".tsx"];
const allExtensions = [...tsExtensions, ".js", ".jsx", ".mjs", ".cjs"];

export function importResolver(root, { includeJavaScript = false } = {}) {
  const packages = workspacePackages(root);
  const extensions = includeJavaScript ? allExtensions : tsExtensions;

  function sourceFile(path) {
    const candidates = /\.[cm]?js$/u.test(path)
      ? [
          ...tsExtensions.map((extension) => path.replace(/\.[cm]?js$/u, extension)),
          ...(includeJavaScript ? [path] : []),
        ]
      : extensions.includes(posix.extname(path))
        ? [path]
        : [
            ...extensions.map((extension) => path + extension),
            ...extensions.map((extension) => path + "/index" + extension),
          ];
    return candidates.find((candidate) => existsSync(join(root, candidate))) ?? null;
  }

  return function resolveImport(from, request) {
    // A worker import such as ./x.worker.ts?worker&url ships x.worker.ts with the renderer.
    const specifier = request.replace(/[?#].*$/u, "");
    if (specifier.startsWith(".")) return sourceFile(posix.join(posix.dirname(from), specifier));
    const name = specifier.split("/").slice(0, 2).join("/");
    const workspacePackage = packages.get(name);
    if (!workspacePackage) return null;
    const target = workspacePackage.exports["." + specifier.slice(name.length)];
    const path = typeof target === "string" ? target : (target?.types ?? target?.default);
    return typeof path === "string" ? sourceFile(posix.join(workspacePackage.dir, path)) : null;
  };
}
