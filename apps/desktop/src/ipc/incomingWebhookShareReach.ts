import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { IncomingWebhooksState } from "@dohc/workspace-contracts/incoming-webhooks";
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

/** What reading the server's incoming webhooks gave. */
export type WebhookListing<W> =
  | { kind: "listed"; webhooks: readonly W[]; canvasListFolders: readonly string[] | null }
  | { kind: "none" }
  | { kind: "unknown" };

type ListedWebhook = Extract<IncomingWebhooksState, { kind: "ready" }>["webhooks"][number];

/** The listing a read of the server's webhooks gave (`readIncomingWebhooks`). */
export function webhookListingOf(read: {
  state: IncomingWebhooksState;
  canvasListFolders: readonly string[] | null;
  none: boolean;
}): WebhookListing<ListedWebhook> {
  if (read.state.kind === "ready")
    return {
      kind: "listed",
      webhooks: read.state.webhooks,
      canvasListFolders: read.canvasListFolders,
    };
  // A workspace with no server, or a server that says it has none, has none to pause.
  return read.state.kind === "none" || read.none ? { kind: "none" } : { kind: "unknown" };
}

/**
 * The webhooks a new share of `sharePaths` would pause, or "unknown" when the
 * server's webhooks couldn't be read. It sends what sync recorded first, as
 * the share does, so the server judges the list folders the share will meet.
 */
export async function webhooksAShareWouldPause<
  W extends { collectionPath: string; paused: boolean },
>(
  sharePaths: readonly string[],
  dependencies: {
    pushRecorded(): Promise<void>;
    list(): Promise<WebhookListing<W>>;
  },
): Promise<W[] | "unknown"> {
  await dependencies.pushRecorded();
  const listing = await dependencies.list().catch((): WebhookListing<W> => ({ kind: "unknown" }));
  if (listing.kind === "unknown") return "unknown";
  if (listing.kind === "none") return [];
  return webhooksAShareReaches(listing.webhooks, sharePaths, listing.canvasListFolders);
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
    const stored = validated.ok ? validated.normalized : null;
    return { loose: looseKey(stored ?? raw), stored };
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
