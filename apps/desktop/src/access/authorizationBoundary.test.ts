import { createRequire } from "node:module";
import {
  readFileSync,
  existsSync,
  statSync,
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { parse } from "@babel/parser";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../..");
const forbidden = /\/access\/[^/]+\.ts$|\/workspaces\/receivedShareStore\.ts$/;
const entries = [
  "services/sync-relay/src/shareAuthorization.ts",
  "services/sync-relay/src/shareFilter.ts",
  "packages/app-backend-runtime/src/dataset-host.ts",
  "apps/desktop/src/workspaces/localDatasetHost.ts",
  "apps/desktop/src/workspaces/remoteDataset.ts",
  "apps/desktop/src/cli/cliServer.ts",
  "packages/mcp/src/server.ts",
  "apps/desktop/src/workspaces/shareWriteGate.ts",
  "apps/desktop/src/workspaces/receivedShareEngineAccess.ts",
  "apps/desktop/src/workspaces/shareViewInfo.ts",
  "apps/desktop/src/workspaces/shareViewFilesTarget.ts",
  "apps/desktop/src/workspaces/chatWrites.ts",
  "apps/desktop/src/workspaces/workspaceAuthorityOwner.ts",
  "apps/desktop/src/workspaces/engineCaptureGate.ts",
];
// packages/app-backend-runtime/scripts/build.mjs lists these entryPoints,
// writes to dist, and sets outExtension to { ".js": ".mjs" }.
const runtimeBuildSources: Record<string, string> = {
  "./dist/automation-worker.mjs": "./src/automation-worker.ts",
  "./dist/child.mjs": "./src/child.ts",
  "./dist/persistent-child.mjs": "./src/persistent-child.ts",
};
function workspaceSource(specifier: string, file: string): string {
  const require = createRequire(file);
  const [scope, name, ...subpath] = specifier.split("/");
  const packageName = `${scope}/${name}`;
  const directories: string[] = [];
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    directories.push(directory);
    if (dirname(directory) === directory) break;
  }
  const nearest = directories.map((path) => resolve(path, "package.json")).find(existsSync);
  const manifest =
    nearest && JSON.parse(readFileSync(nearest, "utf8")).name === packageName
      ? nearest
      : directories
          .map((path) => resolve(path, "node_modules", packageName, "package.json"))
          .find(existsSync);
  if (!manifest) throw new Error(`Unresolved import ${specifier} in ${file}`);
  const packageRoot = dirname(realpathSync(manifest));
  const exported = JSON.parse(readFileSync(manifest, "utf8")).exports[
    subpath.length ? `./${subpath.join("/")}` : "."
  ];
  const types = typeof exported === "object" ? exported?.types : undefined;
  let found: string;
  if (typeof types === "string" && /(?<!\.d)\.tsx?$/.test(types))
    found = resolve(packageRoot, types);
  else if (
    packageName === "@dohc/app-backend-runtime" &&
    typeof exported === "string" &&
    runtimeBuildSources[exported]
  ) {
    found = resolve(packageRoot, runtimeBuildSources[exported]);
  } else {
    try {
      found = require.resolve(specifier);
    } catch {
      throw new Error(`Unresolved import ${specifier} in ${file}`);
    }
  }
  if (!/(?<!\.d)\.tsx?$/.test(found))
    throw new Error(`Non-TypeScript import ${specifier} in ${file} resolved to ${found}`);
  if (!existsSync(found)) throw new Error(`Unresolved import ${specifier} in ${file}`);
  return found;
}
function staticSpecifier(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const candidate = node as {
    type?: string;
    value?: unknown;
    expressions?: unknown[];
    quasis?: Array<{ value?: { cooked?: string | null } }>;
  };
  if (candidate.type === "StringLiteral" && typeof candidate.value === "string") {
    return candidate.value;
  }
  if (
    candidate.type === "TemplateLiteral" &&
    candidate.expressions?.length === 0 &&
    candidate.quasis?.length === 1 &&
    typeof candidate.quasis[0]?.value?.cooked === "string"
  ) {
    return candidate.quasis[0].value.cooked;
  }
  return undefined;
}
function isRequireCallee(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const callee = node as {
    type?: string;
    name?: string;
    computed?: boolean;
    property?: { type?: string; name?: string };
  };
  if (callee.type === "Import") return true;
  if (callee.type === "Identifier" && callee.name === "require") return true;
  if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
    return callee.computed
      ? staticSpecifier(callee.property) === "require"
      : callee.property?.type === "Identifier" && callee.property.name === "require";
  }
  return false;
}
const specifierCache = new Map<string, string[]>();
function runtimeSpecifiers(file: string, source: string): string[] {
  const key = `${file}\0${source}`;
  const cached = specifierCache.get(key);
  if (cached) return cached;
  const ast = parse(source, {
    sourceFilename: file,
    sourceType: "unambiguous",
    plugins: /\.[jt]sx$/.test(file) ? ["typescript", "jsx"] : ["typescript"],
  });
  const specifiers: string[] = [];
  function visit(input: unknown) {
    if (!input || typeof input !== "object") return;
    if (Array.isArray(input)) {
      for (const item of input) visit(item);
      return;
    }
    const node = input as Record<string, unknown>;
    if (node.type === "ImportDeclaration") {
      const value = staticSpecifier(node.source);
      if (node.importKind !== "type" && value !== undefined) specifiers.push(value);
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      const value = staticSpecifier(node.source);
      if (node.exportKind !== "type" && value !== undefined) specifiers.push(value);
    } else if (node.type === "ExportAllDeclaration") {
      const value = staticSpecifier(node.source);
      if (node.exportKind !== "type" && value !== undefined) specifiers.push(value);
    } else if (node.type === "TSImportEqualsDeclaration") {
      const ref = node.moduleReference as { type?: string; expression?: unknown } | undefined;
      const value =
        ref?.type === "TSExternalModuleReference" ? staticSpecifier(ref.expression) : undefined;
      if (node.importKind !== "type" && value !== undefined) specifiers.push(value);
    } else if (node.type === "ImportExpression") {
      const value = staticSpecifier(node.source);
      if (value !== undefined) specifiers.push(value);
    } else if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      if (isRequireCallee(node.callee)) {
        const value = staticSpecifier((node.arguments as unknown[] | undefined)?.[0]);
        if (value !== undefined) specifiers.push(value);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (!["loc", "tokens", "comments", "errors"].includes(key)) visit(value);
    }
  }
  visit(ast);
  specifierCache.set(key, specifiers);
  return specifiers;
}
function imports(file: string, source: string): string[] {
  return runtimeSpecifiers(file, source).flatMap((specifier) => {
    if (specifier.startsWith(".")) {
      const target = resolve(dirname(file), specifier);
      const candidates = specifier.endsWith(".js")
        ? [target.slice(0, -3) + ".ts", target.slice(0, -3) + ".tsx", target]
        : [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`];
      const found = candidates.find((path) => existsSync(path) && statSync(path).isFile());
      if (!found) throw new Error(`Unresolved relative import ${specifier} in ${file}`);
      return [found];
    }
    if (specifier.startsWith("@dohc/")) {
      return [workspaceSource(specifier, file)];
    }
    return [];
  });
}
function violations(overrides = new Map<string, string>()): string[] {
  const pending = entries.map((path) => resolve(root, path)),
    seen = new Set<string>(),
    violations: string[] = [];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (forbidden.test(file.replaceAll("\\", "/"))) {
      violations.push(file);
      continue;
    }
    if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
    pending.push(...imports(file, overrides.get(file) ?? readFileSync(file, "utf8")));
  }
  return violations;
}
it("keeps the runtime authorization import closure independent of Access projections and received inventory", () => {
  expect(violations()).toEqual([]);
});
it.each(["access/accessQuery", "workspaces/receivedShareStore"])(
  "detects an indirect authorization dependency on %s",
  (module) => {
    const entry = resolve(root, "apps/desktop/src/workspaces/remoteDataset.ts");
    const specifier = module.startsWith("access/")
      ? `../${module}`
      : `./${module.slice("workspaces/".length)}`;
    expect(
      violations(new Map([[entry, `import { forbidden } from "${specifier}";`]])),
    ).toHaveLength(1);
  },
);
it.each([
  'import "../access/accessOwner";',
  'import("../access/accessOwner")',
  'require("../access/accessOwner")',
  'loader.require("../access/accessOwner")',
  'loader?.require("../access/accessOwner")',
  'import { type OwnerAccess } from "../access/accessOwner";',
  'export { type OwnerAccess } from "../access/accessOwner";',
])("detects runtime dependencies through %s", (source) => {
  const entry = resolve(root, "apps/desktop/src/workspaces/remoteDataset.ts");
  expect(violations(new Map([[entry, source]]))).toHaveLength(1);
});
it("walks through .js imports to deeper TypeScript authorization dependencies", () => {
  const deep = resolve(root, "packages/app-backend-runtime/src/dataset-read-result.ts");
  expect(
    violations(new Map([[deep, 'import "../../../apps/desktop/src/access/accessQuery.js";']])),
  ).toHaveLength(1);
});
it.each(["access/accessQuery", "workspaces/receivedShareStore"])(
  "detects a forbidden dependency through another package on %s",
  (module) => {
    const dependency = resolve(root, "packages/workspace-auth/src/session.ts");
    expect(
      violations(new Map([[dependency, `import "../../../apps/desktop/src/${module}";`]])),
    ).toHaveLength(1);
  },
);
it("refuses to skip an unresolved relative runtime import", () => {
  const entry = resolve(root, "packages/app-backend-runtime/src/dataset-host.ts");
  expect(() => violations(new Map([[entry, 'import "./missing-authority.js";']]))).toThrow(
    "Unresolved relative import",
  );
});
it("ignores import syntax inside string and template literals and declaration-level type imports", () => {
  const entry = resolve(root, "apps/desktop/src/workspaces/remoteDataset.ts");
  expect(
    imports(
      entry,
      'import type { OwnerAccess } from "../access/accessOwner";\nexport const template = `import "./styles.css";\\nrequire("./missing");`;',
    ),
  ).toEqual([]);
});

it("follows typed and build-only runtime package exports into their dependencies", () => {
  const entry = resolve(root, "apps/desktop/src/workspaces/remoteDataset.ts");
  const runtime = resolve(root, "packages/app-backend-runtime/src/persistent.ts");
  const child = resolve(root, "packages/app-backend-runtime/src/persistent-child.ts");
  const blocked = resolve(root, "apps/desktop/src/access/accessQuery.ts");
  expect(imports(entry, 'import "@dohc/app-backend-runtime/persistent";')).toEqual([runtime]);
  expect(
    violations(
      new Map([
        [entry, 'import "@dohc/app-backend-runtime/persistent";'],
        [runtime, 'import "@dohc/app-backend-runtime/persistent-child";'],
        [child, 'import "../../../apps/desktop/src/access/accessQuery";'],
      ]),
    ),
  ).toEqual([blocked]);
});

it.each(["types", "runtime"])(
  "rejects declaration files reached through a package's %s export",
  (target) => {
    const fixture = realpathSync.native(
      mkdtempSync(resolve(tmpdir(), "dohc-authorization-declaration-")),
    );
    const entry = resolve(fixture, "authorization.ts");
    const packageRoot = resolve(fixture, "node_modules/@dohc/sdk");
    try {
      mkdirSync(resolve(packageRoot, "dist"), { recursive: true });
      writeFileSync(
        resolve(packageRoot, "package.json"),
        JSON.stringify({
          name: "@dohc/sdk",
          exports: {
            ".":
              target === "types"
                ? { types: "./dist/index.d.ts", default: "./dist/index.js" }
                : "./dist/index.d.ts",
          },
        }),
      );
      writeFileSync(resolve(packageRoot, "dist/index.d.ts"), 'export * from "./authorization.js";');
      writeFileSync(resolve(packageRoot, "dist/index.js"), 'export * from "./authorization.js";');
      const resolved = resolve(
        packageRoot,
        target === "types" ? "dist/index.js" : "dist/index.d.ts",
      );
      expect(() => imports(entry, 'import { authorize } from "@dohc/sdk";')).toThrow(
        `Non-TypeScript import @dohc/sdk in ${entry} resolved to ${resolved}`,
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);

it("follows a package self-import into source without a node_modules link", () => {
  const fixture = realpathSync.native(
    mkdtempSync(resolve(tmpdir(), "dohc-authorization-self-import-")),
  );
  const entry = resolve(fixture, "src/nested/entry.ts");
  const dependency = resolve(fixture, "src/authority.ts");
  try {
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(
      resolve(fixture, "package.json"),
      JSON.stringify({
        name: "@dohc/authorization-self-fixture",
        exports: { "./authority": { types: "./src/authority.ts", default: "./dist/authority.js" } },
      }),
    );
    writeFileSync(dependency, "export const authorize = () => true;");
    expect(
      imports(entry, 'import { authorize } from "@dohc/authorization-self-fixture/authority";'),
    ).toEqual([dependency]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
