import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The relay tests run in two vitest projects. Loading the relay's modules costs
// more than most of its tests, so files that leave nothing behind share workers
// and load them once. A file keeps a worker of its own when it, or a test helper
// it imports, would leave something for the next file in a shared worker:
//
// - module mocks, which a shared worker keeps with its evaluated modules;
// - fake timers;
// - stubbed or assigned globals and environment variables, and listeners on or
//   changes to the process;
// - a spy on a global, a module, or a prototype. A spy on an object the test made
//   goes with that object, and vitest.sharedSetup.ts restores what is left;
// - the relay's one live validator closed, because it stays closed.
//
// A count or list that a test helper keeps in its module also outlives a file.
// vitest.sharedSetup.ts restarts the one tests read; add another there. A test helper
// that registers hooks or calls vi.setConfig when it is imported does so once per
// worker, so they would hold for one file only.
const LEAVES = [
  /\bvi\s*\.\s*(?:mock|doMock|resetModules|hoisted)\s*\(/u,
  /\bvi\s*\.\s*(?:useFakeTimers|setSystemTime|stubGlobal|stubEnv)\s*\(/u,
  /\bvi\s*\.\s*spyOn\s*\(\s*(?:console|process|globalThis|global|performance|crypto|[A-Z]\w*(?:\.prototype)?|\w+Module|preparedStatements)\s*,/u,
  /\bprocess\s*\.\s*(?:on|once|umask|chdir|exitCode\s*=)\b/u,
  /\bprocess\s*\.\s*env\s*(?:\.\s*\w+|\[[^\]]+\])\s*(?:\?\?|\|\|)?=(?!=)/u,
  /\bdelete\s+process\s*\.\s*env\b/u,
  /\bObject\s*\.\s*(?:assign|definePropert(?:y|ies))\s*\(\s*(?:globalThis|process|[A-Z]\w*\.prototype)\b/u,
  /^\s*(?:globalThis|[A-Z]\w*\.prototype)\s*\.\s*\w+\s*=(?!=)/mu,
  /\bliveValidation\s*\.\s*close\s*\(/u,
];
const TOP_LEVEL_HOOK = /^(?:beforeAll|beforeEach|afterEach|afterAll|vi\s*\.\s*setConfig)\s*\(/mu;
const IMPORTED = /\b(?:from|import)\s*\(?\s*["']\.{1,2}\/([^"']+)["']/gu;

// A folder's index module takes the folder's name, the way `import "./testing"` names it.
function moduleName(path: string): string {
  const parts = path.replace(/\.[cm]?[jt]s$/u, "").split("/");
  const name = parts.at(-1) ?? "";
  return name === "index" && parts.length > 1 ? (parts.at(-2) ?? name) : name;
}
const imports = (source: string): string[] =>
  [...source.matchAll(IMPORTED)].map((match) => moduleName(match[1]!));
const leaves = (source: string): boolean => LEAVES.some((pattern) => pattern.test(source));

/** The relay test files under `root` that can share a worker. */
export function sharedRelayTests(root: string): string[] {
  const sources = globSync("src/**/*.ts", { cwd: root }).map(
    (path) => [path.replaceAll("\\", "/"), readFileSync(join(root, path), "utf8")] as const,
  );
  const isTest = (path: string) => path.endsWith(".test.ts");
  // Only a module that imports vitest is a test helper. The relay's own modules
  // load once per worker whether or not files share it.
  const helpers = sources.filter(
    ([path, source]) => !isTest(path) && /["']vitest["']/u.test(source),
  );
  const leaking = new Set(
    helpers
      .filter(([, source]) => leaves(source) || TOP_LEVEL_HOOK.test(source))
      .map(([path]) => moduleName(path)),
  );
  for (let size = -1; size !== leaking.size;) {
    size = leaking.size;
    for (const [path, source] of sources)
      if (!isTest(path) && imports(source).some((name) => leaking.has(name)))
        leaking.add(moduleName(path));
  }
  return sources
    .filter(
      ([path, source]) =>
        isTest(path) && !leaves(source) && !imports(source).some((name) => leaking.has(name)),
    )
    .map(([path]) => path)
    .sort();
}
