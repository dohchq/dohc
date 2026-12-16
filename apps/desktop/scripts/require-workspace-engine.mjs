#!/usr/bin/env node
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireAppCompiler } from "./stage-app-compiler.mjs";
import { requireAppBackendRuntime } from "./stage-app-backend-runtime.mjs";
import { requireAgentProbe } from "./stage-agent-probe.mjs";

import { requireEngineReader } from "./stage-engine-reader.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const desktopDir = resolve(dirname(scriptPath), "..");

function engineBinaryName(platform) {
  return `dohc-workspace-engine${platform === "win32" ? ".exe" : ""}`;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function requireWorkspaceEngine(
  resourceDir = join(desktopDir, "resources", "workspace-engine"),
  platform = process.platform,
) {
  const binary = join(resourceDir, engineBinaryName(platform));
  if (!isFile(binary)) {
    throw new Error(`Refusing to package without the Rust workspace engine binary: ${binary}`);
  }
}

// The example Create and play seeds; without it, Create and play fails.
export function requireWorkshopIsland(
  exampleDir = join(desktopDir, "..", "..", "examples", "workshop-island"),
) {
  const manifest = join(exampleDir, "app.publish.json");
  if (!isFile(manifest)) {
    throw new Error(`Refusing to package without the Workshop Island example: ${manifest}`);
  }
}

/**
 * Keep extracted app directories and AppImage staging free of group/other write
 * bits under umask 0002; dohc-engine-reader rejects group-writable ancestors on Linux.
 */
export function tightenPackagingUmask() {
  if (process.platform === "win32") return;
  const previous = process.umask(0o022);
  const tightened = previous | 0o022;
  if (tightened !== 0o022) process.umask(tightened);
}

export default async function requireWorkspaceEngineBeforePack(context) {
  tightenPackagingUmask();
  requireWorkspaceEngine();
  requireWorkshopIsland();
  await requireAppBackendRuntime();
  // electron-builder's architecture enum: x64=1, arm64=3. Reject mismatched
  // cross-packaging instead of shipping a compiler or probe owner that cannot start.
  const platform = context?.electronPlatformName ?? process.platform;
  const arch =
    context?.arch === undefined
      ? process.arch
      : context.arch === 1
        ? "x64"
        : context.arch === 3
          ? "arm64"
          : "unsupported";
  await requireAppCompiler(undefined, platform, arch);
  await requireEngineReader(undefined, platform, arch);
  await requireAgentProbe(undefined, undefined, platform, arch);
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    requireWorkspaceEngine(process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
