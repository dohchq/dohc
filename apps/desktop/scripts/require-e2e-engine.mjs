#!/usr/bin/env node
import { copyFileSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const desktopDir = resolve(import.meta.dirname, "..");

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Two symlink hazards, in opposite directions, both destructive.
//
// 1. The DESTINATION is a link: copyFileSync follows it and overwrites its
//    TARGET, so a developer who links the staged path at the repo-root build
//    would have test setup silently rewrite that build. Hence the unlink first.
// 2. The SOURCE is a link pointing AT the destination (the inverse alias):
//    unlinking the destination first destroys the very file the copy is about to
//    read, failing with ENOENT and leaving no staged daemon at all.
//
// `realpathSync` — not `resolve` — is what separates these, because `resolve`
// normalises a path string without following links. Same real file means there is
// nothing to copy and nothing to remove.
function sameRealFile(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    // Either side may not exist yet, in which case they are not the same file.
    return false;
  }
}

// Electron starts the staged daemon. Keep it identical to the binary used to seed the suite.
export function requireE2eEngine({ override }) {
  if (!override || !isFile(override))
    throw new Error("The desktop e2e suite needs a built workspace engine at " + override);
  const target = join(desktopDir, "target", "debug");
  const wanted = join(
    target,
    process.platform === "win32" ? "dohc-workspace-engine.exe" : "dohc-workspace-engine",
  );
  if (sameRealFile(override, wanted)) return;
  mkdirSync(target, { recursive: true });
  rmSync(wanted, { force: true });
  copyFileSync(override, wanted);
}
