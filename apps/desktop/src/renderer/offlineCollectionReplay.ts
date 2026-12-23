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
 * Asks the server whether it still has the epoch each of these changes was
 * made under, before the queue sends one that waited or may have run. Main
 * takes the question only for the window's workspace and account, so the
 * answer outlives the page that asked and never crosses to another account.
 */
export async function checkCollectionChanges(
  input: { workspaceId: string; datasetId: string; tableId: string },
  keys: string[],
): Promise<Omit<OfflineCollectionWritesRead, "writes">> {
  const read = bridge().readOfflineCollectionWrites;
  if (!read) throw Error("dohc could not check these changes. Reopen dohc.");
  const { writes: _, ...answer } = await read({ ...input, verifyKeys: keys });
  return answer;
}
