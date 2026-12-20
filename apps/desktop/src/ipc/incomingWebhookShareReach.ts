import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { stripWindowsAliasSuffix, validateUserWritePath } from "@dohc/workspace-core";

// A path as the relay's pause check compares it (`loosePathKey` in
// services/sync-relay/src/storage/incomingWebhooks.ts), from any spelling.
function looseKey(rawPath: string): string {
  return rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/gu, "")
    .normalize("NFC")
    .split("/")
    .map((segment) =>
      stripWindowsAliasSuffix(segment).toLowerCase().toUpperCase().toLowerCase().normalize("NFC"),
    )
    .join("/");
}

/**
 * The webhooks a new share of `sharePaths` would pause, as the relay decides
 * (`collectionHasAnyActiveShareGrant` in services/sync-relay/src/storage/incomingWebhooks.ts).
 *
 * A webhook is reached when its list is within a shared path. A share whose
 * paths reach into a canvas folder leaves out the server's canvas list
 * folders (`listFolders`, including folders that once held a list), so a
 * webhook on such a list keeps running, unless the shared path is itself
 * inside one, which still counts. Without `listFolders` every webhook within
 * a shared path counts.
 */
export function webhooksAShareReaches<W extends { collectionPath: string; paused: boolean }>(
  webhooks: readonly W[],
  sharePaths: readonly string[],
  listFolders: readonly string[] | null,
): W[] {
  // The relay stores each shared path in this normalized form.
  const granted = sharePaths.map((raw) => {
    const validated = validateUserWritePath(raw);
    return { loose: looseKey(raw), stored: validated.ok ? validated.normalized : null };
  });
  // As `listsLeftOut` and `leavesOutBelow` in services/sync-relay/src/shareFilter.ts.
  const folders =
    listFolders !== null &&
    granted.some(({ stored }) => stored !== null && isCanvasFolder(stored.split("/", 1)[0]))
      ? listFolders.map(pathCollisionKey)
      : null;
  const leftOut = (path: string) => {
    const at = pathCollisionKey(path);
    return folders!.some((folder) => at === folder || at.startsWith(`${folder}/`));
  };
  return webhooks.filter((webhook) => {
    if (webhook.paused) return false;
    const hook = looseKey(webhook.collectionPath);
    return granted.some(({ loose, stored }) => {
      const within =
        loose === "" || loose === "." || hook === loose || hook.startsWith(`${loose}/`);
      if (!within) return false;
      if (folders === null || stored === null) return true;
      return !(leftOut(webhook.collectionPath) && !leftOut(stored));
    });
  });
}
