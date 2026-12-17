import type { OfflineCollectionWritesRead } from "../ipc/offlineCollectionWritesContract";
import { bridge } from "./bridge";
import {
  handleOfflineWriteSessionChange,
  seedOfflineWriteSessionKey,
} from "./transactionalWriteQueue";

/**
 * Keeps in-memory offline Collection queues aligned with the active cloud
 * session: seeds the initial signed-in session key from cloudStatus so
 * same-account sign-out/sign-in preserves unpersisted writes, and clears
 * offline queues when a different account signs in.
 */
export function startOfflineWriteSessionSync(): () => void {
  const stop =
    bridge().onCloudSessionChanged?.((event) =>
      handleOfflineWriteSessionChange(event.sessionKey),
    ) ?? (() => {});
  void bridge()
    .cloudStatus?.({})
    ?.then((status) => {
      if (status?.sessionKey) seedOfflineWriteSessionKey(status.sessionKey);
    })
    .catch(() => undefined);
  return stop;
}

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
