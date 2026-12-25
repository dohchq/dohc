import { pushChatResolver } from "../chatMessageInterest";
import { authorizeShareGrantAction } from "../shareAuthorization";
import { fileSideOf, filterOpForShare, pathVisibleThroughShare } from "../shareFilter";
import type { AnyShareSelector } from "../shareFilter";
import type { StorageContext } from "./context";

/**
 * The threads on a file that others have, by a share or a link, and nobody but the owner reads. It
 * asks the filter that serves each share, so it can't disagree with what they get.
 */
export function ownerOnlyThreads(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
): string[] {
  const path = storage.objectCurrentPath(workspaceId, objectId);
  if (!path) return [];
  const shares: AnyShareSelector[] = [];
  // A copy opened from a link has what the link has.
  const grants = storage.db.prepare(
    `SELECT g.grant_id FROM sync_relay_share_grants g JOIN sync_relay_shares s USING (share_id)
      WHERE s.workspace_id = ? AND g.status = 'active' AND g.parent_grant_id IS NULL`,
  );
  for (const row of grants.all(workspaceId)) {
    const grantId = String(row.grant_id);
    const share = authorizeShareGrantAction({ storage, grantId, action: "read" });
    const files = share.ok ? fileSideOf(share.effectiveSelector) : null;
    if (share.ok && files?.versionId === null && pathVisibleThroughShare(files, path))
      shares.push(share.effectiveSelector);
  }
  if (shares.length === 0) return [];
  const chat = pushChatResolver(storage, workspaceId);
  return storage.db
    .prepare(
      `SELECT DISTINCT json_extract(payload_json, '$.threadId') AS id FROM sync_relay_log
        WHERE workspace_id = ? AND op_kind = 'chat.thread.create' AND json_valid(payload_json)
          AND json_extract(payload_json, '$.linkedObjectId') = ?`,
    )
    .all(workspaceId, objectId)
    .map(({ id }) => String(id))
    .filter((threadId) => {
      const message = JSON.stringify({ threadId });
      return !shares.some(
        (share) => filterOpForShare(share, "chat.message.append", message, chat).allowed,
      );
    });
}
