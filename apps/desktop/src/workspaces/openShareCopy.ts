import type { RegistryEntry } from "./registryStore";
import { relayUrlsMatch } from "./syncCode";

/**
 * This account's own open copy of a share on this computer, or undefined. A
 * copy that ended, or that another account or server gave, never matches.
 */
export function openShareCopy(
  entries: readonly RegistryEntry[],
  share: { shareId: string; relayUrl: string; userId: string },
): RegistryEntry | undefined {
  return entries.find(
    ({ shareView: view }) =>
      view !== undefined &&
      view.shareId === share.shareId &&
      view.recipientUserId === share.userId &&
      view.relayUrl !== undefined &&
      relayUrlsMatch(view.relayUrl, share.relayUrl) &&
      view.ended !== true,
  );
}
