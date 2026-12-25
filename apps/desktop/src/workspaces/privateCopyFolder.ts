import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { renameWithRetry } from "../atomicReplaceFile";
import { folderSegment } from "../ipc/workspaceRegistryIpc";

// Where a workspace's private copies go: ~/dohc-copies/Shop-<20 hex>/<copy>.
// A run dohc starts may work in its workspace's folder, so no two workspaces
// share one, and the names hold nothing an agent tool's rules read as a pattern.

// Short enough that the rules for many copies still fit a Windows command. A
// person can rename a folder, so the rules check the last.
const LONGEST_NAME = 40;
const LONGEST_WORKSPACE_NAME = 28;
const LONGEST_IN_RULES = 64;

function safeName(name: string, longest: number): string | null {
  const safe = name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._ -]+/gu, " ");
  return folderSegment([...safe.trim()].slice(0, longest).join(""));
}

/** The real path of a folder that may not exist yet. */
async function realPlace(path: string): Promise<string> {
  const missing: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    const real = await realpath(at).catch(() => null);
    if (real !== null) return join(real, ...missing);
    if (dirname(at) === at) return resolve(path);
    missing.unshift(basename(at));
  }
}

/** The end of its name is the workspace's own, so a renamed workspace keeps its folder. */
export async function copiesFolderOf(
  home: string,
  workspace: { workspaceId: string; name: string },
): Promise<string> {
  // Long enough that nobody can make a workspace whose ID leads to another's copies.
  const id = createHash("sha256").update(workspace.workspaceId).digest("hex").slice(0, 20);
  const made = (await readdir(home).catch(() => [])).find((name) => name.endsWith(`-${id}`));
  return realPlace(
    join(home, made ?? `${safeName(workspace.name, LONGEST_WORKSPACE_NAME) ?? "Workspace"}-${id}`),
  );
}

/** A folder for a new copy, where nothing is yet, not even a link. Null when the name has no use. */
export async function newCopyFolder(folder: string, name: string): Promise<string | null> {
  const segment = safeName(name, LONGEST_NAME);
  if (segment === null) return null;
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const path = join(folder, attempt === 1 ? segment : `${segment} ${attempt}`);
    if (await nothingAt(path)) return path;
  }
  return null;
}

const nothingAt = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return true;
      throw error;
    },
  );

/**
 * Where dohc fills a copy: on the same disk, but outside the folder a run may
 * write in. There it could leave a link for dohc to write through.
 */
export const fillFolderFor = (chosen: string): string =>
  join(dirname(dirname(chosen)), `Unfinished ${randomUUID().slice(0, 8)}`);

/** Moves a whole copy to the folder dohc chose. False when something is there by now. */
export async function moveIntoPlace(filled: string, chosen: string): Promise<boolean> {
  if (!(await nothingAt(chosen))) return false;
  await mkdir(dirname(chosen), { recursive: true });
  // Windows waits for a virus scanner to finish with every new file: 5 seconds at most.
  await renameWithRetry(filled, chosen, { wait: (ms) => delay(ms * 20) });
  return true;
}

/** Whether every agent tool takes this folder's path in a rule, and reads it as it is, never as a pattern. */
export function fitsToolRules(folder: string): boolean {
  if (basename(folder).length > LONGEST_IN_RULES) return false;
  const windows = process.platform === "win32";
  if (windows ? !/^[a-z]:\\/iu.test(folder) : folder.includes("\\")) return false;
  const path = windows ? folder.slice(2).replaceAll("\\", "/") : folder;
  return /^[\p{L}\p{M}\p{N}._ @+/-]+$/u.test(path);
}
