import type { OwnerLiveQuarantine } from "../../ipc/bridgeContract";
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

// A page whose edits the server refused can try them again unless a Try
// again already waits or the server keeps them in an earlier copy of the
// workspace, and can stop live editing while it waits for its owner.
export const canRetryRefused = (row: OwnerLiveQuarantine): boolean =>
  !row.earlier &&
  (row.recovery === "paused" || row.recovery === "copied" || row.recovery === "unreadable");
export const canStopRefused = (row: OwnerLiveQuarantine): boolean =>
  row.recovery === "paused" || row.recovery === "copied";

/** Sends each refused page's kept edits to the server again. */
export async function retryRefusedEdits(
  workspaceId: string,
  rows: readonly OwnerLiveQuarantine[],
): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [] };
  for (const row of rows.filter(canRetryRefused)) {
    result.tried += 1;
    try {
      await bridge().retryOwnerLiveQuarantine({
        workspaceId,
        objectId: row.objectId,
        incident: row.incident,
      });
    } catch (error) {
      result.failed.push({ names: [row.path], error });
    }
  }
  return result;
}

/** Stops live editing for each refused page, which puts its kept edits in the file. */
export async function stopRefusedPages(
  workspaceId: string,
  rows: readonly OwnerLiveQuarantine[],
): Promise<LiveTryAgain> {
  const result: LiveTryAgain = { tried: 0, failed: [] };
  for (const row of rows.filter(canStopRefused)) {
    result.tried += 1;
    try {
      await bridge().stopOwnerLiveDocument({ workspaceId, path: row.path, objectId: row.objectId });
    } catch (error) {
      result.failed.push({ names: [row.path], error });
    }
  }
  return result;
}
