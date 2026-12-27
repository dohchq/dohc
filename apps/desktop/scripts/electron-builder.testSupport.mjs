import { readFile } from "node:fs/promises";
import { load } from "js-yaml";
import { createRequire } from "node:module";

// node:test reads each test file's results from that file's stdout, and electron-builder's
// logger writes there too. Its "  • " prefix, landing right after a result, reads as a
// negative message length and fails the whole file with "Unable to deserialize cloned data",
// so its lines go to stderr, which the runner reads line by line.
const require = createRequire(import.meta.url);
export const builderRequire = createRequire(require.resolve("electron-builder/package.json"));
export const { log: builderLog } = createRequire(
  builderRequire.resolve("app-builder-lib/package.json"),
)("builder-util");
builderLog.stream = process.stderr;

export async function packageExtraResources(sourceRoot, resourcesRoot, keep) {
  const { getFileMatchers, copyFiles } = builderRequire("app-builder-lib/out/fileMatcher.js");
  const config = load(await readFile(new URL("../electron-builder.yml", import.meta.url), "utf8"));
  const extraResources = config.extraResources.filter(keep);
  await copyFiles(
    getFileMatchers({ extraResources }, "extraResources", resourcesRoot, {
      defaultSrc: sourceRoot,
      globalOutDir: resourcesRoot,
      customBuildOptions: {},
      macroExpander: (value) => value,
    }),
  );
  return extraResources.length;
}
