import type { StorageContext } from "./context";
import type { PutBlobResult } from "./types";
import { type PutBlobInput, putBlobInTransaction } from "./blobs";
import { SyncRelayBlobMissingError } from "./errors";

// Who uploaded each blob through a share. A person's write or proposal names
// content by its hash, and may name only what they uploaded. A row goes with
// its blob, so a row also means the blob is stored.

/** Stores the bytes and who uploaded them in one commit. */
export function putShareBlob(
  storage: StorageContext,
  input: PutBlobInput & { userId: string },
): PutBlobResult {
  return storage.tx(() => {
    const put = putBlobInTransaction(storage, input);
    storage.db
      .prepare(
        "INSERT OR IGNORE INTO sync_relay_share_uploads(workspace_id,sha256,user_id) VALUES (?,?,?)",
      )
      .run(input.workspaceId, input.sha256, input.userId);
    return put;
  });
}

/**
 * Refuses hashes this person has not uploaded to the workspace. It reads only
 * their own uploads, so it answers alike for a hash nobody stored and one
 * somebody else did. A client uploads and retries.
 */
export function assertUploadedBy(
  storage: StorageContext,
  workspaceId: string,
  userId: string,
  sha256s: Iterable<string>,
): void {
  const missing = storage.db
    .prepare(
      `SELECT named.value AS sha256 FROM json_each(?) named
       WHERE NOT EXISTS (
         SELECT 1 FROM sync_relay_share_uploads u
         WHERE u.workspace_id = ? AND u.sha256 = named.value AND u.user_id = ?
       )
       ORDER BY named.key`,
    )
    .all(JSON.stringify([...new Set(sha256s)]), workspaceId, userId);
  if (missing.length > 0)
    throw new SyncRelayBlobMissingError(
      `upload ${missing.length} blob(s) this request names, then retry (first: ${String(missing[0]!.sha256)})`,
    );
}
