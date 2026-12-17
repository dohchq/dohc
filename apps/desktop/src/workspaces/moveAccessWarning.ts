import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";

/**
 * A move asked without `confirmAccessChange` that would change which folder
 * rules sit above the item. The message is the sentence to ask with.
 */
export class AccessChangeError extends Error {
  override name = "AccessChangeError";
}

function isAbsentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// Whether `folder` holds any `.dohc-access` marker (any case spelling) or
// could not be inspected cleanly. Inspection errors other than ENOENT/ENOTDIR
// fail closed as marked so an unreadable directory or marker never suppresses
// a warning. Distinct marked folders always keep their own folder path because
// a local disk scan cannot prove two folders share identical relay bindings.
async function folderHasMarker(rootPath: string, folder: string): Promise<boolean> {
  const dirPath = folder === "" ? rootPath : join(rootPath, ...folder.split("/"));
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (error) {
    return !isAbsentError(error);
  }
  const candidates = entries.filter((entry) => isFolderMarkerPath(entry));
  if (candidates.length === 0) return false;
  for (const name of candidates) {
    const filePath = join(dirPath, name);
    try {
      const stat = await lstat(filePath);
      if (stat.isFile() || stat.isSymbolicLink()) return true;
    } catch (error) {
      if (!isAbsentError(error)) return true;
    }
  }
  return false;
}

// Ordered chain of ancestor folders holding a rule marker from outermost down
// to `parent`. A moved folder's own marker moves with it, so only its parents
// count.
async function ruleFoldersAt(rootPath: string, parent: string): Promise<string[]> {
  const parts = parent.split("/").filter(Boolean);
  const folders = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  const held = await Promise.all(folders.map((folder) => folderHasMarker(rootPath, folder)));
  return folders.filter((_, index) => held[index]);
}

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
const nameOf = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

/**
 * Why a move may change who can see an item: the ancestor folders holding a
 * `.dohc-access` marker (any case spelling) above its old and new places
 * differ. Null when nothing differs.
 */
export async function moveAccessWarning(
  rootPath: string,
  fromPath: string,
  toPath: string,
): Promise<string | null> {
  const fromParent = parentOf(fromPath),
    toParent = parentOf(toPath);
  if (fromParent === toParent) return null;
  const [before, after] = await Promise.all([
    ruleFoldersAt(rootPath, fromParent),
    ruleFoldersAt(rootPath, toParent),
  ]);
  if (before.length === after.length && before.every((folder, index) => folder === after[index])) {
    return null;
  }
  const where = toParent ? `into ${nameOf(toParent)}` : `out of ${nameOf(fromParent)}`;
  return `Moving ${nameOf(fromPath)} ${where} may change who can see it. People who could read it may keep a copy.`;
}
