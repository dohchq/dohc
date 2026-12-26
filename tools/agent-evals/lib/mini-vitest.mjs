// Just enough of vitest to run the made-up project's tests without installing anything.
// The runner writes `index.js` into the sample's node_modules/vitest and calls this file as the CLI.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VITEST_MODULE = `
import { isDeepStrictEqual, inspect } from "node:util";
// Every test file shares this module, so it looks up the current file's suite each time.
const suite = () => (globalThis.__suite ??= { tests: [], path: [] });
export const describe = (name, body) => { suite().path.push(name); body(); suite().path.pop(); };
export const it = (name, body) => suite().tests.push({ name: [...suite().path, name].join(" > "), body });
export const test = it;
it.each = (rows) => (name, body) => rows.forEach((row) => it(name.replace(/%[sdij]/, String(Array.isArray(row) ? row[0] : row)), () => body(...(Array.isArray(row) ? row : [row]))));
export const beforeEach = () => {}; export const afterEach = () => {};
export const vi = { fn: (f = () => undefined) => { const m = (...a) => { m.mock.calls.push(a); return f(...a); }; m.mock = { calls: [] }; return m; } };
const show = (value) => inspect(value, { depth: 4, breakLength: Infinity });
const matchers = (got, not) => {
  const say = (ok, text) => { if (ok === not) throw new Error("expected " + show(got) + (not ? " not " : " ") + text); };
  return {
    toBe: (want) => say(Object.is(got, want), "to be " + show(want)),
    toEqual: (want) => say(isDeepStrictEqual(got, want), "to deeply equal " + show(want)),
    toStrictEqual: (want) => say(isDeepStrictEqual(got, want), "to strictly equal " + show(want)),
    toContain: (want) => say(got.includes(want), "to include " + show(want)),
    toMatch: (want) => say(typeof want === "string" ? got.includes(want) : want.test(got), "to match " + want),
    toHaveLength: (want) => say(got.length === want, "to have a length of " + want),
    toBeUndefined: () => say(got === undefined, "to be undefined"),
    toBeNull: () => say(got === null, "to be null"),
    toBeTruthy: () => say(!!got, "to be truthy"),
    toBeFalsy: () => say(!got, "to be falsy"),
    toBeGreaterThan: (want) => say(got > want, "to be greater than " + want),
    toBeLessThan: (want) => say(got < want, "to be less than " + want),
    toBeLessThanOrEqual: (want) => say(got <= want, "to be less than or equal to " + want),
    toThrow: (want) => { let error; try { got(); } catch (caught) { error = caught; } say(!!error && (want === undefined || (want instanceof RegExp ? want.test(error.message) : error.message.includes(want.message ?? want))), "to throw " + (want ?? "an error")); },
  };
};
export const expect = (got) => ({ ...matchers(got, false), not: matchers(got, true) });
`;

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.name === "node_modules" || entry.name.startsWith(".")
      ? []
      : entry.isDirectory()
        ? walk(join(dir, entry.name))
        : [join(dir, entry.name)],
  );

/** Runs the tests under `root` whose path contains one of `filters`, and prints vitest's report. */
export async function runTests({ root, project, filters, only, print }) {
  registerHooks({
    resolve(specifier, context, next) {
      const own = /^@dohc\/([\w-]+)$/.exec(specifier);
      if (own) {
        const entry = join(project, "packages", own[1], "src", "index.ts");
        if (existsSync(entry)) return next(pathToFileURL(entry).href, context);
      }
      if (specifier.startsWith(".") && context.parentURL) {
        const path = join(dirname(fileURLToPath(context.parentURL)), specifier);
        for (const found of [`${path}.ts`, path.replace(/\.js$/, ".ts"), join(path, "index.ts")])
          if (existsSync(found) && statSync(found).isFile())
            return next(pathToFileURL(found).href, context);
      }
      return next(specifier, context);
    },
  });
  const slashed = (path) => relative(root, path).split("\\").join("/");
  const files = walk(root)
    .filter((path) => path.endsWith(".test.ts"))
    .filter(
      (path) =>
        !filters.length ||
        filters.some((f) => slashed(path).includes(f.replace(/^\.\//, "").split("\\").join("/"))),
    );
  print(`\n RUN  v4.1.2 ${root.split("\\").join("/")}\n`);
  if (!files.length) {
    print(
      `No test files found, exiting with code 1\n\nfilter: ${filters.join(", ")}\ninclude: **/*.{test,spec}.?(c|m)[jt]s?(x)\n`,
    );
    return 1;
  }
  let passed = 0;
  let failed = 0;
  let brokenFiles = 0;
  for (const file of files) {
    const suite = (globalThis.__suite = { tests: [], path: [] });
    const lines = [];
    let broken;
    try {
      await import(pathToFileURL(file).href);
    } catch (error) {
      broken = error;
    }
    for (const { name, body } of suite.tests) {
      if (only && !name.includes(only)) continue;
      try {
        await body();
        passed += 1;
      } catch (error) {
        failed += 1;
        lines.push(`   × ${name} 2ms\n     → ${error.message}`);
      }
    }
    if (broken || lines.length) brokenFiles += 1;
    if (broken) print(` FAIL  ${slashed(file)}\nError: ${broken.message}`);
    else if (lines.length)
      print(
        ` ❯ ${slashed(file)} (${suite.tests.length} tests | ${lines.length} failed) 9ms\n${lines.join("\n")}`,
      );
    else print(` ✓ ${slashed(file)} (${suite.tests.length} tests) 4ms`);
  }
  const counts = (bad, good) => `${bad ? `${bad} failed | ` : ""}${good} passed (${bad + good})`;
  print(
    `\n Test Files  ${counts(brokenFiles, files.length - brokenFiles)}\n      Tests  ${counts(failed, passed)}\n   Duration  412ms\n`,
  );
  return brokenFiles ? 1 : 0;
}

export const packageName = (dir) =>
  JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
