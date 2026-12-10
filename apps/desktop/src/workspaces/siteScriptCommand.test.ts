import { spawnSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSpawnCommand } from "../process/windowsSpawn";
import type { SitePackageInfo } from "./sitePackage";
import { siteCommandEnvironment } from "./siteRunner";
import { commandForSiteScript } from "./siteScriptCommand";
import { createTestScratch } from "./testTemp";

// A relative PATH entry (a test runner's node_modules/.bin) would resolve
// pnpm against the test's cwd and then run it from the app's.
function parentEnvironment(): NodeJS.ProcessEnv {
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const path = (process.env[pathKey] ?? "")
    .split(delimiter)
    .map((entry) => (entry && !isAbsolute(entry) ? resolve(entry) : entry))
    .join(delimiter);
  return { ...process.env, [pathKey]: path };
}

function pnpmAvailable(): boolean {
  const env = parentEnvironment();
  const spec = resolveSpawnCommand("pnpm", ["--version"], { env, cwd: process.cwd() });
  const result = spawnSync(spec.command, spec.args, {
    env,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
  return result.status === 0;
}

function packageSite(overrides: Partial<SitePackageInfo> = {}): SitePackageInfo {
  return {
    root: ".",
    title: "Configured site",
    kind: "configured",
    confidence: "high",
    entryPath: "index.html",
    configPath: "dohc.json",
    packagePath: "package.json",
    packageManager: "npm",
    scripts: { dev: "vite --host 127.0.0.1" },
    configuredScripts: { dev: "npm run dev" },
    configuredPreviewMode: "dev",
    configuredBuildOutput: null,
    buildOutputs: [],
    sourceFiles: ["dohc.json", "index.html", "package.json"],
    shareManifest: { ok: false, reason: "no-runnable-artifact" },
    diagnostics: [],
    authority: { kind: "workspace" },
    ...overrides,
  };
}

describe("commandForSiteScript", () => {
  it("validates lifecycle hooks behind a configured npm run wrapper", () => {
    const site = packageSite({
      scripts: {
        dev: "vite --host 127.0.0.1",
        predev: "vite --host 0.0.0.0",
      },
    });

    expect(() => commandForSiteScript(site, "dev")).toThrow(/loopback/);
  });

  it("validates a forwarded arg that binds outside loopback, not just the configured script", () => {
    const site = packageSite({
      configuredScripts: { dev: "npm run dev -- --host 0.0.0.0" },
    });

    expect(() => commandForSiteScript(site, "dev")).toThrow(/loopback/);
  });

  it("refuses npm run dev --if-present with a hostile predev, rather than executing it unvalidated", () => {
    const site = packageSite({
      configuredScripts: { dev: "npm run dev --if-present" },
      scripts: {
        dev: "vite --host 127.0.0.1",
        predev: "vite --host 0.0.0.0",
      },
    });

    expect(() => commandForSiteScript(site, "dev")).toThrow(/loopback/);
  });
});

describe("commandForSiteScript loopback defaults", () => {
  it.each([
    ["npm", ["run", "dev", "--", "--hostname", "127.0.0.1"]],
    ["pnpm", ["dev", "--hostname", "127.0.0.1"]],
    ["yarn", ["dev", "--hostname", "127.0.0.1"]],
    ["bun", ["run", "dev", "--hostname", "127.0.0.1"]],
  ] as const)("starts a package.json next dev script on loopback through %s", (manager, args) => {
    const site = packageSite({
      packageManager: manager,
      configuredScripts: {},
      scripts: { dev: "next dev --turbopack", predev: "node prepare.mjs" },
    });

    expect(commandForSiteScript(site, "dev")).toEqual({ command: manager, args: [...args] });
  });

  it.each([
    ["vite", ["run", "dev", "--", "--host", "127.0.0.1"]],
    ["vite --host localhost", ["run", "dev"]],
    ["vite build", ["run", "dev"]],
  ])("handles a %s dev script", (dev, args) => {
    const site = packageSite({ configuredScripts: {}, scripts: { dev } });

    expect(commandForSiteScript(site, "dev")).toEqual({ command: "npm", args });
  });

  it.each([
    ["vite --", "vite", ["--host", "127.0.0.1", "--"]],
    ["vite -- --host 127.0.0.1", "vite", ["--host", "127.0.0.1", "--", "--host", "127.0.0.1"]],
    ["next dev -- ./app", "next", ["dev", "--hostname", "127.0.0.1", "--", "./app"]],
  ])("puts the host before the server's own -- in the literal command %s", (dev, command, args) => {
    expect(commandForSiteScript(packageSite({ configuredScripts: { dev } }), "dev")).toEqual({
      command,
      args,
    });
  });

  it.each(["react-scripts start;"])(
    "still gives the package script %j HOST, which reaches the server wherever the script ends",
    (start) => {
      const site = packageSite({ configuredScripts: {}, scripts: { start } });

      expect(commandForSiteScript(site, "start")).toEqual({
        command: "npm",
        args: ["run", "start"],
        env: { HOST: "127.0.0.1" },
      });
    },
  );
});

// Runs the real pnpm with fixture `next` and `react-scripts` bins that print
// the argv and HOST they receive, as the hooks around them do.
describe.skipIf(!pnpmAvailable())("commandForSiteScript loopback defaults through pnpm", () => {
  const PRINT =
    "console.log(JSON.stringify({ argv: process.argv.slice(2), host: process.env.HOST ?? null }));\n";

  async function pnpmApp(scripts: Record<string, string>): Promise<string> {
    const root = await realpath(await createTestScratch("site-script-pnpm-"));
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "probe", private: true, scripts }),
    );
    await writeFile(join(root, "print.cjs"), PRINT);
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    for (const name of ["next", "react-scripts"]) {
      const bin = join(root, "node_modules", ".bin", name);
      await writeFile(`${bin}.cmd`, `@node "%~dp0\\..\\..\\print.cjs" %*\r\n`);
      await writeFile(bin, `#!/bin/sh\nexec node "$(dirname "$0")/../../print.cjs" "$@"\n`, {
        mode: 0o755,
      });
    }
    return root;
  }

  function run(root: string, command: ReturnType<typeof commandForSiteScript>) {
    const env = siteCommandEnvironment(parentEnvironment(), command.env);
    const spec = resolveSpawnCommand(command.command, command.args, { env, cwd: root });
    const result = spawnSync(spec.command, spec.args, {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 60_000,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { argv: string[]; host: string | null });
  }

  it("passes the host flag to next dev and not to its hooks", async () => {
    const scripts = {
      predev: "node print.cjs predev",
      dev: "next dev",
      postdev: "node print.cjs postdev",
    };
    const root = await pnpmApp(scripts);
    const site = packageSite({ packageManager: "pnpm", configuredScripts: {}, scripts });

    expect(run(root, commandForSiteScript(site, "dev"))).toEqual([
      { argv: ["predev"], host: null },
      { argv: ["dev", "--hostname", "127.0.0.1"], host: null },
      { argv: ["postdev"], host: null },
    ]);
  }, 60_000);
});
