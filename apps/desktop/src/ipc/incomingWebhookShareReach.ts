import { canvasListsLeftOut } from "@dohc/automation-executor/canvas-lists-left-out";
import type { IncomingWebhooksState } from "@dohc/workspace-contracts/incoming-webhooks";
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
  collections: readonly string[] = [],
): Promise<W[] | "unknown"> {
  await dependencies.pushRecorded();
  const listing = await dependencies.list().catch((): WebhookListing<W> => ({ kind: "unknown" }));
  if (listing.kind === "unknown") return "unknown";
  if (listing.kind === "none") return [];
  return webhooksAShareReaches(
    listing.webhooks,
    sharePaths,
    listing.canvasListFolders,
    collections,
  );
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
 *
 * A Document Collection the share includes (`collections`) reaches the webhook
 * on that list alone, not one on a list inside its folder.
 */
export function webhooksAShareReaches<W extends { collectionPath: string; paused: boolean }>(
  webhooks: readonly W[],
  sharePaths: readonly string[],
  listFolders: readonly string[] | null,
  collections: readonly string[] = [],
): W[] {
  const included = new Set(collections.map(looseKey));
  // The relay stores each shared path in this normalized form.
  const granted = sharePaths.map((raw) => {
    const validated = validateUserWritePath(raw);
    const stored = validated.ok ? validated.normalized : null;
    return { loose: looseKey(stored ?? raw), stored };
  });
  // The same rule the automation reach check uses for outbound webhooks.
  const leavesOutBelow = canvasListsLeftOut(
    granted.flatMap(({ stored }) => (stored === null ? [] : [stored])),
    listFolders,
  );
  return webhooks.filter((webhook) => {
    if (webhook.paused) return false;
    const hook = looseKey(webhook.collectionPath);
    if (included.has(hook)) return true;
    return granted.some(({ loose, stored }) => {
      const within =
        loose === "" || loose === "." || hook === loose || hook.startsWith(`${loose}/`);
      if (!within) return false;
      return leavesOutBelow === null || stored === null
        ? true
        : !leavesOutBelow(stored, webhook.collectionPath);
    });
  });
}
