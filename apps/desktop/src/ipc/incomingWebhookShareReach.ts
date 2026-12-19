import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { isNormalizedRelativePath } from "@dohc/workspace-contracts/collection-values";

// A list folder is one holding a Data Collection's dataset.json or a Document
// Collection's collection.yaml, as the relay counts them (services/sync-relay/src/canvasPaths.ts).
const LIST_MARKERS = ["dataset.json", "collection.yaml"] as const;

/** Whether a folder in the home at `rootPath` holds a list marker, read from disk. */
export function listFolderOnDisk(rootPath: string | undefined) {
  return async (folder: string) => {
    if (!rootPath || !isNormalizedRelativePath(folder)) return false;
    const found = await Promise.all(
      LIST_MARKERS.map((name) =>
        lstat(join(rootPath, folder, name)).then(
          (entry) => entry.isFile(),
          () => false,
        ),
      ),
    );
    return found.includes(true);
  };
}

/**
 * The webhooks a new share of `sharePaths` would pause, as the relay decides.
 * A share reaching into a canvas folder leaves out each list folder inside a
 * canvas, so a webhook on such a list keeps running, unless the share names
 * that list folder itself. `key` compares paths as the relay does, and
 * `holdsList` says whether a folder holds a list marker.
 */
export async function webhooksAShareReaches<W extends { collectionPath: string; paused: boolean }>(
  webhooks: readonly W[],
  sharePaths: readonly string[],
  key: (path: string) => string,
  holdsList: (folder: string) => Promise<boolean>,
): Promise<W[]> {
  const leavesOut = sharePaths.some((path) => isCanvasFolder(key(path).split("/", 1)[0]!));
  const seen = new Map<string, Promise<boolean>>();
  const listed = async (path: string) => {
    const segments = path.split("/");
    if (!leavesOut || !isCanvasFolder(key(segments[0]!))) return false;
    for (let depth = 1; depth <= segments.length; depth++) {
      const folder = segments.slice(0, depth).join("/");
      let held = seen.get(key(folder));
      if (!held) seen.set(key(folder), (held = holdsList(folder).catch(() => false)));
      if (await held) return true;
    }
    return false;
  };
  const reached: W[] = [];
  for (const webhook of webhooks) {
    if (webhook.paused) continue;
    const hook = key(webhook.collectionPath);
    for (const granted of sharePaths) {
      const path = key(granted);
      const within = path === "" || path === "." || hook === path || hook.startsWith(`${path}/`);
      if (!within) continue;
      if ((await listed(webhook.collectionPath)) && !(await listed(granted))) continue;
      reached.push(webhook);
      break;
    }
  }
  return reached;
}
