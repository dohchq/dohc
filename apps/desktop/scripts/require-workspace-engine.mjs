#!/usr/bin/env node
import { Arch } from "electron-builder";
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireAppCompiler } from "./stage-app-compiler.mjs";
import { requireAppBackendRuntime } from "./stage-app-backend-runtime.mjs";
import { requireAgentProbe } from "./stage-agent-probe.mjs";

import { requireEngineReader } from "./stage-engine-reader.mjs";
import { officeOutputs } from "./office-outputs.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const desktopDir = resolve(dirname(scriptPath), "..");

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function requireWorkspaceEngine() {
  const binary = join(
    desktopDir,
    "resources",
    "workspace-engine",
    process.platform === "win32" ? "dohc-workspace-engine.exe" : "dohc-workspace-engine",
  );
  if (!isFile(binary)) {
    throw new Error(`Refusing to package without the Rust workspace engine binary: ${binary}`);
  }
}

// The shipped example used by `dohc app updateIsland`.
export function requireWorkshopIsland() {
  const manifest = join(desktopDir, "..", "..", "examples", "workshop-island", "app.publish.json");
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
  for (const file of officeOutputs) {
    if (!isFile(join(desktopDir, file))) throw new Error("Missing Office asset: " + file);
  }
  await requireAppBackendRuntime();
  // electron-builder's architecture enum: x64=1, arm64=3. Reject mismatched
  // cross-packaging instead of shipping a compiler or probe owner that cannot start.
  const platform = context?.electronPlatformName ?? process.platform;
  const arch = context?.arch === undefined ? process.arch : (Arch[context.arch] ?? "unsupported");
  await requireAppCompiler(undefined, platform, arch);
  await requireEngineReader(undefined, platform, arch);
  await requireAgentProbe(undefined, undefined, platform, arch);
}
