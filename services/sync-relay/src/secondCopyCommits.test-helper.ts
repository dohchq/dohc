import { RelayCommitReader } from "./secondCopyCommits";
import { openSyncRelayStorage } from "./storage";
import { RelayWriteOwner } from "./storage/writeOwner";

/** Opens a relay whose log is held, the way a relay with a second copy will. */
export function openHeldRelay(relayPath: string) {
  const reader = new RelayCommitReader(relayPath);
  let owner!: RelayWriteOwner;
  const storage = openSyncRelayStorage(relayPath, {}, (db) => {
    reader.hold(db);
    const marker = db.prepare("SELECT stamp, nonce FROM sync_relay_continuity").get()!;
    owner = new RelayWriteOwner(
      db,
      { confirm() {}, close() {} },
      Number(marker.stamp),
      String(marker.nonce),
    );
    return owner;
  });
  return { storage, owner, reader, db: owner.db };
}
