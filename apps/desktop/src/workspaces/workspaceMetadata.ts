import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isInside } from "../security/pathContainment";
import {
  DOHC_METADATA_GUARD,
  notARealFolderRefusal,
  outsideWorkspaceRefusal,
} from "@dohc/workspace-core";

// The resolver for a workspace's internal metadata directory (<root>/.dohc).
// Every main-process writer of internal metadata (agent-runs/, and through
// workspaceLocalState everything in .dohc/local) must resolve the directory
// through here — never join "<root>/.dohc" by hand. The trap this closes: a
// malicious attached workspace can carry
// `.dohc -> /some/user-writable/outside-dir` (a symlink
// with a valid manifest copied inside), and a naive join-then-write would
// follow it and land files outside the workspace boundary. The contract:
//
//   - the workspace root is realpath'd first (so containment compares
//     resolved paths, not symlinked aliases),
//   - <root>/.dohc must be a real directory — lstat, so a symlink is seen AS
//     a symlink and refused, even one pointing at a real directory,
//   - a missing .dohc is created (first write on a fresh workspace),
//   - and the resolved dir must still live inside the resolved root.
//
// Refusal is a thrown error: callers that must stay tolerant (readers)
// catch it; writers surface it instead of writing outside the workspace.
// With `create: false`, a missing .dohc (or workspace root) answers null and
// nothing is made. Only a path that is not there is missing: a lookup dohc
// may not make, such as one EACCES refuses, throws.
export async function resolveWorkspaceMetadataDir(rootPath: string): Promise<string>;
export async function resolveWorkspaceMetadataDir(
  rootPath: string,
  options: { create: false },
): Promise<string | null>;
export async function resolveWorkspaceMetadataDir(
  rootPath: string,
  options?: { create: false },
): Promise<string | null> {
  const create = options?.create !== false;
  if (!create && (await lstatIfThere(join(rootPath, ".dohc"))) === null) return null;
  const realRoot = await realpath(rootPath);
  const dir = join(realRoot, ".dohc");
  let stats = await lstatIfThere(dir);
  if (stats === null) {
    if (!create) return null;
    await mkdir(dir, { recursive: true });
    stats = await lstat(dir);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(notARealFolderRefusal(DOHC_METADATA_GUARD, stats));
  }
  // Belt and braces: with the root resolved and .dohc a real directory the
  // resolved dir IS the joined path; anything else means an escape. Proper
  // descendant on purpose: isInside counts the root as inside, and a .dohc
  // that resolves TO the root must stay refused.
  const realDir = await realpath(dir);
  if (realDir === realRoot || !isInside(realRoot, realDir)) {
    throw new Error(outsideWorkspaceRefusal(DOHC_METADATA_GUARD));
  }
  return dir;
}

function lstatIfThere(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}
