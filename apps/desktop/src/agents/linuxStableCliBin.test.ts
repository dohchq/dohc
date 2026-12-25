import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasIntactStableCliBin,
  refreshLinuxStableCliBin,
  syncLinuxStableCliBin,
} from "./linuxStableCliBin";

const scratchDirs: string[] = [];
let failLauncherPublish = false;
const pinned = vi.hoisted(() => ({ sha256: "" }));

vi.mock("../../scripts/pinned-node.mjs", () => ({
  PINNED_NODE: {
    "linux-x64": {
      get sha256() {
        return pinned.sha256;
      },
    },
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (async (...args: Parameters<typeof actual.writeFile>) => {
      if (failLauncherPublish && basename(String(args[0])).startsWith("dohc-mcp.tmp-")) {
        await actual.writeFile(args[0], "partial-launcher");
        throw new Error("launcher publish failed");
      }
      return actual.writeFile(...args);
    }) as typeof actual.writeFile,
  };
});

afterEach(() => {
  failLauncherPublish = false;
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function referencedModuleName(targetDir: string): string {
  const launcher = readFileSync(join(targetDir, "dohc-mcp"), "utf8");
  const moduleFileName = /exec node "\$\{0%\/\*\}\/([^"]+)" "\$@"/.exec(launcher)?.[1];
  if (!moduleFileName) throw new Error("The launcher does not name its module.");
  return moduleFileName;
}

function publishedModuleNames(targetDir: string): string[] {
  return readdirSync(targetDir)
    .filter((name) => /^dohc-mcp-[a-f0-9]{16}\.mjs$/.test(name))
    .sort();
}

// A stand-in for dohc's Node.js that prints its arguments, so the launcher
// can run with no Node.js on PATH.
const RUNTIME = '#!/bin/sh\necho "runtime $*"\n';

function x64Fixture() {
  const root = mkdtempSync(join(tmpdir(), "dohc-linux-cli-bin-"));
  scratchDirs.push(root);
  const resourcesCliBinDir = join(root, "resources", "cli-bin");
  const targetDir = join(root, "state", "cli-bin");
  mkdirSync(resourcesCliBinDir, { recursive: true });
  mkdirSync(join(root, "resources", "app-compiler"));
  writeFileSync(join(resourcesCliBinDir, "dohc-mcp.mjs"), "module-v1");
  writeFileSync(join(root, "resources", "app-compiler", "node"), RUNTIME, { mode: 0o755 });
  pinned.sha256 = createHash("sha256").update(RUNTIME).digest("hex");
  return { resourcesCliBinDir, targetDir, arch: "x64", nodeFileName: `node-${pinned.sha256}` };
}

describe("syncLinuxStableCliBin on Linux x64", () => {
  it("refuses a Node.js that doesn't match its pinned release, and keeps the previous launcher", async () => {
    const f = x64Fixture();
    await syncLinuxStableCliBin(f);
    const launcher = readFileSync(join(f.targetDir, "dohc-mcp"), "utf8");
    const changed = `${RUNTIME}# changed\n`;
    writeFileSync(join(f.resourcesCliBinDir, "..", "app-compiler", "node"), changed);
    pinned.sha256 = createHash("sha256").update("the pinned release").digest("hex");

    await expect(syncLinuxStableCliBin(f)).rejects.toThrow(
      "dohc's Node.js does not match its pinned release.",
    );
    expect(readFileSync(join(f.targetDir, "dohc-mcp"), "utf8")).toBe(launcher);
    expect(readdirSync(f.targetDir).filter((name) => name.startsWith("node-"))).toEqual([
      f.nodeFileName,
    ]);
    expect(readdirSync(f.targetDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(await refreshLinuxStableCliBin({ ...f, onError: () => {} })).toBe(f.targetDir);
  });
});

describe("refreshLinuxStableCliBin", () => {
  it("keeps resolving to targetDir when a refresh fails but a previously published pair is intact", async () => {
    // A boot's own refresh can fail for reasons that have nothing to do
    // with whether the last successful boot's launcher still works (a full
    // disk, a permissions hiccup) -- the config an already-configured agent
    // is holding must keep pointing at something real either way.
    const root = mkdtempSync(join(tmpdir(), "dohc-linux-cli-bin-"));
    scratchDirs.push(root);
    const resourcesCliBinDir = join(root, "resources", "cli-bin");
    const targetDir = join(root, "state", "cli-bin");
    mkdirSync(resourcesCliBinDir, { recursive: true });
    writeFileSync(join(resourcesCliBinDir, "dohc-mcp.mjs"), "module-v1");
    await refreshLinuxStableCliBin({ resourcesCliBinDir, targetDir, arch: "arm64" });
    const firstLauncher = readFileSync(join(targetDir, "dohc-mcp"), "utf8");
    const firstModule = referencedModuleName(targetDir);

    writeFileSync(join(resourcesCliBinDir, "dohc-mcp.mjs"), "module-v2");
    failLauncherPublish = true;

    const onError = vi.fn();
    const result = await refreshLinuxStableCliBin({
      resourcesCliBinDir,
      targetDir,
      arch: "arm64",
      onError,
    });
    expect(result).toBe(targetDir);
    expect(onError).toHaveBeenCalledOnce();
    const secondModule = publishedModuleNames(targetDir).find((name) => name !== firstModule);
    expect(secondModule).toBeDefined();
    expect(await hasIntactStableCliBin(targetDir)).toBe(true);
    expect(readFileSync(join(targetDir, "dohc-mcp"), "utf8")).toBe(firstLauncher);
    expect(referencedModuleName(targetDir)).toBe(firstModule);
    expect(referencedModuleName(targetDir)).not.toBe(secondModule);
    expect(readFileSync(join(targetDir, firstModule), "utf8")).toBe("module-v1");
    expect(readFileSync(join(targetDir, secondModule!), "utf8")).toBe("module-v2");
  });
});
