#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  currentUiAuditBundles,
  writeUiAuditBuildProvenance,
} from "./ui-audit-build-provenance.mjs";
import { enginePath, prepare } from "../../../scripts/verification/build.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const repoRoot = resolve(desktopRoot, "../..");

function git(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

const commit = git(["rev-parse", "HEAD"]);
// Every audit spec writes into this folder, so check it once, before any runs.
const shotDir = resolve(
  repoRoot,
  process.env.UI_AUDIT_SHOT_DIR?.trim() || `.agent-artifacts/ui-audit/${commit.slice(0, 12)}`,
);
mkdirSync(shotDir, { recursive: true });
if (readdirSync(shotDir).length !== 0) {
  throw new Error(`${shotDir} must be empty before capture. Remove it or set UI_AUDIT_SHOT_DIR.`);
}
if (git(["status", "--porcelain"]) !== "") {
  throw new Error("commit the worktree before building UI audit evidence");
}

await prepare();

if (git(["rev-parse", "HEAD"]) !== commit || git(["status", "--porcelain"]) !== "") {
  throw new Error("the worktree changed while building UI audit evidence");
}
const bundles = currentUiAuditBundles(desktopRoot);
writeUiAuditBuildProvenance(desktopRoot, commit, bundles, new Date().toISOString());

run(
  process.execPath,
  [
    join(desktopRoot, "scripts/run-playwright.mjs"),
    "--config",
    join(desktopRoot, "playwright.config.ts"),
    "--grep",
    "@ui-audit capture baseline screenshots",
  ],
  { ...process.env, DOHC_TEST_ENGINE_BINARY: enginePath, UI_AUDIT_SHOT_DIR: shotDir },
);
console.log(`UI audit screenshots: ${shotDir}`);
