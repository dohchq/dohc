import type { OfflineCollectionWritesRead } from "../ipc/offlineCollectionWritesContract";
import { bridge } from "./bridge";

/**
 * Verifies server reachability and hostEpoch before WriteQueue replays
 * offline-queued writes. Guarded by an AbortSignal tied to the Collection page
 * and cloud session so a late response from a previous workspace or session
 * never triggers replay.
 */
export async function verifyOfflineCollectionReplay(
  input: { workspaceId: string; datasetId: string; tableId: string },
  signal: AbortSignal,
): Promise<Pick<OfflineCollectionWritesRead, "hostEpochMismatch" | "serverOnline">> {
  if (signal.aborted) return { hostEpochMismatch: false, serverOnline: false };
  const read = bridge().readOfflineCollectionWrites;
  if (!read) return { hostEpochMismatch: false, serverOnline: true };
  try {
    const result = await read({ ...input, verifyServer: true });
    if (signal.aborted) return { hostEpochMismatch: false, serverOnline: false };
    return {
      hostEpochMismatch: result.hostEpochMismatch,
      serverOnline: result.serverOnline,
    };
  } catch {
    return { hostEpochMismatch: false, serverOnline: false };
  }
}
