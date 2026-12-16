import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import desktopConfig, { preloadBundledRuntimeDeps } from "../electron.vite.config";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

it("bundles every dependency reached by the sandboxed preload and rejects Node built-ins", async () => {
  const pkg = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const bundledRuntime = new Set(preloadBundledRuntimeDeps);
  const externalRuntimeDeps = Object.keys(pkg.dependencies ?? {}).filter(
    (packageName) => !bundledRuntime.has(packageName),
  );
  const config = await desktopConfig({ command: "build", mode: "production" });
  const library = config.preload?.build?.lib;
  if (!library) throw new Error("The preload must have a configured build entry");

  // Mirror externalizeDepsPlugin: leave electron, Node built-ins, and
  // non-excluded runtime dependencies external while traversing bundled
  // workspace packages so transitive leaks are caught too.
  const { metafile } = await build({
    absWorkingDir: desktopRoot,
    entryPoints: typeof library.entry === "string" ? [library.entry] : library.entry,
    bundle: true,
    external: ["electron", ...externalRuntimeDeps],
    platform: "node",
    format: "cjs",
    outdir: "preload-graph",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const externals = [
    ...new Set(
      Object.values(metafile.outputs)
        .flatMap((output) => output.imports)
        .filter((dependency) => dependency.external)
        .map((dependency) => dependency.path),
    ),
  ].sort();
  const forbiddenBuiltins = externals.filter((specifier) => isBuiltin(specifier));
  expect(forbiddenBuiltins, "Sandboxed preloads cannot require Node built-ins").toEqual([]);
  expect(
    externals.filter((specifier) => specifier !== "electron"),
    "Sandboxed preloads can only externalize electron; add runtime dependencies to preloadBundledRuntimeDeps",
  ).toEqual([]);
});
