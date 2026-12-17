import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  FOLDER_MARKER_MAX_BYTES,
  isFolderMarkerPath,
  parseFolderMarker,
} from "@dohc/security-contract/access-rules";

/**
 * A move asked without `confirmAccessChange` that would change which folder
 * rules sit above the item. The message is the sentence to ask with.
 */
export class AccessChangeError extends Error {
  override name = "AccessChangeError";
}

// Read a single regular marker file up to `FOLDER_MARKER_MAX_BYTES` and parse
// its rule id. Returns null for symlinks, oversized files, invalid UTF-8, or
// malformed marker content.
async function readMarkerRuleId(filePath: string): Promise<string | null> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(FOLDER_MARKER_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > FOLDER_MARKER_MAX_BYTES) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    return parseFolderMarker(text);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// One folder's marker token in the ancestor rule chain:
// - `null`: no regular marker file in this folder
// - `rule:<id>`: one readable marker naming `<id>`
// - `broken:<folder>`: unreadable, oversized, or duplicate case-variant markers
//   (kept unique per folder so moving across a broken marker always warns).
async function folderRuleToken(rootPath: string, folder: string): Promise<string | null> {
  const dirPath = folder === "" ? rootPath : join(rootPath, ...folder.split("/"));
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch {
    return null;
  }
  const candidates = entries.filter((entry) => isFolderMarkerPath(entry));
  if (candidates.length === 0) return null;
  const regularPaths: string[] = [];
  for (const name of candidates) {
    const filePath = join(dirPath, name);
    const isFile = await lstat(filePath).then(
      (entry) => entry.isFile(),
      () => false,
    );
    if (isFile) regularPaths.push(filePath);
  }
  if (regularPaths.length === 0) return null;
  if (regularPaths.length > 1) return `broken:${folder}`;
  const ruleId = await readMarkerRuleId(regularPaths[0]!);
  return ruleId === null ? `broken:${folder}` : `rule:${ruleId}`;
}

// Ordered chain of folder rule tokens from outermost ancestor down to `parent`.
// Order matters because the relay evaluates rules from root to leaf, with each
// inner rule overriding outer ones. A moved folder's own marker moves with it,
// so only its parents count.
async function ruleChainAt(rootPath: string, parent: string): Promise<string[]> {
  const parts = parent.split("/").filter(Boolean);
  const folders = parts.map((_, index) => parts.slice(0, index + 1).join("/"));
  const tokens = await Promise.all(folders.map((folder) => folderRuleToken(rootPath, folder)));
  return tokens.filter((token): token is string => token !== null);
}

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
const nameOf = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

/**
 * Why a move may change who can see an item: the ordered chain of folder rule
 * markers above its old and new places differs. Two folders carrying markers
 * for the same rule id in the same ancestor order produce no warning; reversed
 * chains, case-variant markers, or unreadable markers still warn. Null when
 * nothing differs.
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
    ruleChainAt(rootPath, fromParent),
    ruleChainAt(rootPath, toParent),
  ]);
  if (before.length === after.length && before.every((token, index) => token === after[index])) {
    return null;
  }
  const where = toParent ? `into ${nameOf(toParent)}` : `out of ${nameOf(fromParent)}`;
  return `Moving ${nameOf(fromPath)} ${where} may change who can see it. People who could read it may keep a copy.`;
}
