import { createHash } from "node:crypto";
import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

// dohc no longer reads or shows Direct messages. Older versions kept a plain
// copy of the signed-in account's under <stateDir>/direct-cache/, one file per
// account. It still goes when it went before: at sign-out, account deletion,
// an invalidated session, a switch to another account, and the startup
// reconcile, which keeps the signed-in account's own file.

const CACHE_FILE_RE = /^[0-9a-f]{64}\.json$/u;
const CACHE_TEMP_RE = /^[0-9a-f]{64}\.json\.tmp-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

async function assertRealDirectory(dir: string): Promise<boolean> {
  let stats;
  try {
    stats = await lstat(dir);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ENOENT") return false;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("direct cache directory is not a real directory");
  }
  return true;
}
async function purgeCacheFiles(dir: string, keepFile: string | null): Promise<void> {
  if (!(await assertRealDirectory(dir))) return;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === keepFile ||
      (!CACHE_FILE_RE.test(entry.name) && !CACHE_TEMP_RE.test(entry.name)) ||
      !entry.isFile() ||
      entry.isSymbolicLink()
    ) {
      continue;
    }
    const filePath = join(dir, entry.name);
    let entryStats;
    try {
      entryStats = await lstat(filePath);
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "ENOENT") continue;
      throw error;
    }
    if (!entryStats.isFile() || entryStats.isSymbolicLink()) continue;
    try {
      await unlink(filePath);
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== "ENOENT") throw error;
    }
  }
  if (keepFile === null) {
    await rmdir(dir).catch(() => undefined);
  }
}

let queue: Promise<void> = Promise.resolve();
// After a failed cleanup the next one keeps nothing, so a sign-out that could not finish still finishes at the next login.
const failed = new Set<string>();
let settled: string | null = null;
/** Removes every account's copy but `keep`'s, never through a link. Logs a failure; never rejects. */
export function removeDirectCache(
  directory: string,
  keep: { relayUrl?: string; userId: string } | null = null,
): Promise<void> {
  const keepFile = keep?.relayUrl
    ? `${createHash("sha256").update(`${keep.relayUrl}\n${keep.userId}`).digest("hex")}.json`
    : null;
  const dir = resolve(directory);
  queue = queue
    .then(async () => {
      // Nothing writes these files any more, so repeating the last finished cleanup, as a token renewal would, removes nothing.
      if (!failed.has(dir) && keepFile !== null && `${dir}\n${keepFile}` === settled) return;
      await purgeCacheFiles(dir, failed.has(dir) ? null : keepFile);
      failed.delete(dir);
      settled = `${dir}\n${keepFile}`;
    })
    .catch((error: unknown) => {
      failed.add(dir);
      console.error("[desktop] direct cache cleanup failed:", error);
    });
  return queue;
}
