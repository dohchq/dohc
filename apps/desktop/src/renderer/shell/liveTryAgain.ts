import { bridge } from "../bridge";

// What a live-editing Notice's Try again did: how many it tried, and each
// one that failed, named by its file.
export interface LiveTryAgain {
  tried: number;
  failed: { names: readonly string[]; error: unknown }[];
}

/**
 * Resumes live editing for each of the owner's documents the server offers a
 * Resume for and gives a reason, as a Notice does. A document its owner
 * stopped stays stopped, and one released without a reason starts again when
 * it is opened.
 */
export async function resumeLiveEditing(workspaceId: string): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [] };
  // Each page repeats the live documents ahead of its retired ones.
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await bridge().listOwnerLiveDocuments({
      workspaceId,
      ...(cursor ? { retiredAfter: cursor } : {}),
    });
    for (const document of page.documents) {
      if (!document.canResume || !document.reason || document.stopped || document.stopping)
        continue;
      if (seen.has(document.path)) continue;
      seen.add(document.path);
      result.tried += 1;
      try {
        await bridge().resumeOwnerLiveDocument({ workspaceId, path: document.path });
      } catch (error) {
        result.failed.push({ names: [document.path], error });
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

/** Starts live editing again for each share the server refused it for. */
export async function retryLiveShares(workspaceId: string): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [] };
  let after: string | null = null;
  do {
    const page = await bridge().listOwnerLiveRefusals({
      workspaceId,
      ...(after ? { after } : {}),
    });
    for (const refusal of page.refusals) {
      result.tried += 1;
      try {
        await bridge().retryOwnerLiveShare({ workspaceId, shareId: refusal.shareId });
      } catch (error) {
        result.failed.push({ names: refusal.paths, error });
      }
    }
    after = page.nextCursor;
  } while (after);
  return result;
}
