import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Plugin } from "vite";
import desktopConfigFn, { preloadBundledRuntimeDeps } from "../electron.vite.config";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktopConfig = desktopConfigFn({ command: "build", mode: "production" });

function configuredEffectGuard(surface: "preload" | "renderer"): Plugin {
  const plugins = desktopConfig[surface]?.plugins;
  const guard = plugins?.find(
    (plugin): plugin is Plugin =>
      typeof plugin === "object" &&
      plugin !== null &&
      !Array.isArray(plugin) &&
      "name" in plugin &&
      plugin.name === `effect-free-${surface}`,
  );
  expect(guard).toBeDefined();
  return guard!;
}

describe("main bundle config", () => {
  it("bundles the raw TypeScript engine client via devDependencies", () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies).toHaveProperty("@dohc/workspace-engine-client");
    expect(pkg.dependencies).not.toHaveProperty("@dohc/workspace-engine-client");
  });
});

describe("preload bundle config", () => {
  it("bundles runtime validators used by the sandboxed preload", () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(preloadBundledRuntimeDeps).toContain("zod");
    expect(pkg.dependencies).not.toHaveProperty("@dohc/workspace-contracts");
    expect(pkg.dependencies).not.toHaveProperty("@dohc/workspace-core");
  });

  it("rejects Effect from sandboxed and browser bundles", () => {
    expect(desktopConfig.preload?.plugins).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "effect-free-preload" })]),
    );

    for (const surface of ["preload", "renderer"] as const) {
      const resolveId = configuredEffectGuard(surface).resolveId as (source: string) => unknown;
      expect(() => resolveId("effect/Schema")).toThrow(`${surface} cannot import effect/Schema`);
      expect(() => resolveId("effect")).toThrow(`${surface} cannot import effect`);
      expect(() => resolveId("effect?raw")).toThrow(`${surface} cannot import effect?raw`);
      expect(() => resolveId("effect#schema")).toThrow(`${surface} cannot import effect#schema`);
      expect(() => resolveId("effect/Schema?raw")).toThrow(
        `${surface} cannot import effect/Schema?raw`,
      );
      expect(resolveId("zod")).toBeUndefined();
    }
  });
});
