import { build } from "esbuild";
import { load } from "js-yaml";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import desktopConfig, { mainBundledRuntimeDeps, reportingBuild } from "../electron.vite.config";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function packageRootOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

describe("main bundle config", () => {
  it("keeps bundled workspace and build-time packages out of runtime dependencies and main bundles", async () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const runtimeDeps = pkg.dependencies ?? {};
    const workspaceRuntimeDeps = Object.entries(runtimeDeps)
      .filter(([name, version]) => name.startsWith("@dohc/") || version.startsWith("workspace:"))
      .map(([name]) => name)
      .sort();
    expect(
      workspaceRuntimeDeps,
      "Bundled workspace packages belong in devDependencies so neither externalizeDepsPlugin nor app.asar packages them",
    ).toEqual([]);
    for (const forbidden of [
      "@legendapp/list",
      "@lezer/highlight",
      "@tiptap/extensions",
      "effect",
      "esbuild",
      "tailwindcss",
      "y-protocols",
    ]) {
      expect(runtimeDeps).not.toHaveProperty(forbidden);
    }

    // Three-way updater invariant: electron-updater stays in dependencies so
    // electron-builder emits modern app-update.yml/latest.yml metadata, main
    // bundles it via mainBundledRuntimeDeps, and app.asar excludes its tree.
    expect(runtimeDeps).toHaveProperty("electron-updater");
    expect(mainBundledRuntimeDeps).toContain("electron-updater");
    const builderConfig = load(readFileSync(join(desktopRoot, "electron-builder.yml"), "utf8")) as {
      files?: string[];
    };
    expect(builderConfig.files).toContain("!node_modules/electron-updater/**");

    const config = await desktopConfig({ command: "build", mode: "production" });
    const library = config.main?.build?.lib;
    if (!library) throw new Error("The main process must have configured build entries");
    const mainExternalDeps = Object.keys(runtimeDeps).filter(
      (name) => !mainBundledRuntimeDeps.includes(name),
    );
    // Mirror externalizeDepsPlugin: leave only non-excluded runtime dependencies
    // and electron external so bundled workspace packages are traversed too.
    const { metafile } = await build({
      absWorkingDir: desktopRoot,
      entryPoints: typeof library.entry === "string" ? [library.entry] : library.entry,
      define: { __DOHC_REPORTING__: JSON.stringify(reportingBuild()) },
      bundle: true,
      external: ["electron", ...mainExternalDeps],
      platform: "node",
      format: "esm",
      outdir: "main-graph",
      write: false,
      metafile: true,
      logLevel: "silent",
    });

    const bundledForbidden = Object.keys(metafile.inputs)
      .map((input) => input.replaceAll("\\", "/"))
      .filter((input) =>
        /node_modules\/(?:esbuild|@esbuild|tailwindcss|quickjs-emscripten(?:-core)?|@jitl)\//.test(
          input,
        ),
      )
      .sort();
    expect(
      bundledForbidden,
      "Main runtime bundles must not pull build-time compiler or QuickJS packages through direct or workspace imports",
    ).toEqual([]);

    const allowedExternals = new Set(["electron", ...mainExternalDeps]);
    const unexpectedExternals = [
      ...new Set(
        Object.values(metafile.outputs)
          .flatMap((output) => output.imports)
          .filter((dependency) => dependency.external && !isBuiltin(dependency.path))
          .map((dependency) => packageRootOf(dependency.path))
          .filter((packageName) => !allowedExternals.has(packageName)),
      ),
    ].sort();
    expect(
      unexpectedExternals,
      "Main runtime entries may only externalize electron, Node built-ins, and non-excluded runtime dependencies",
    ).toEqual([]);
  });
});
