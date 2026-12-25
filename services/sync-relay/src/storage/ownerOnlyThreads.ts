import { pushChatResolver } from "../chatMessageInterest";
import { validateCurrentShareGrant } from "../shareAuthorization";
import * as shares from "../shareFilter";
import type { StorageContext } from "./context";
import { readCurrentShareGrant } from "./currentShareGrant";

// A copy opened from a link has what the link has. A canvas share's lists aren't among its paths.
const GRANTS = `SELECT g.grant_id, s.selector_json, g.principal_kind = 'link' AS link, n.relay_seq,
    (SELECT share_id FROM sync_relay_canvas_share_collections WHERE share_id = s.share_id
      LIMIT 1) AS lists
  FROM sync_relay_share_grants g JOIN sync_relay_shares s USING (share_id)
  LEFT JOIN sync_relay_named_link_copies n USING (grant_id)
  WHERE s.workspace_id = ? AND g.status = 'active' AND g.parent_grant_id IS NULL`;
const THREADS = `SELECT DISTINCT json_extract(payload_json, '$.threadId') AS id FROM sync_relay_log
  WHERE workspace_id = ? AND op_kind = 'chat.thread.create' AND json_valid(payload_json)
    AND COALESCE(json_extract(payload_json, '$.linkedObjectId'),
      json_extract(payload_json, '$.linkedPath')) IN (?, ?)`;

// The threads on a file that others have, by a share or a link, and nobody but the owner reads. It
// asks the filter that serves each share, so it can't disagree with what they get.
export function ownerOnlyThreads(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
): string[] {
  const path = storage.objectCurrentPath(workspaceId, objectId);
  if (!path) return [];
  // Shares that give the same are asked once: only these can tell two apart, for a file here.
  const asked = new Map<string, shares.AnyShareSelector>();
  for (const { grant_id, selector_json, ...gives } of storage.db.prepare(GRANTS).all(workspaceId)) {
    const stored = shares.parseStoredAnyShareSelectorJson(String(selector_json));
    if (!stored || !("paths" in stored)) continue;
    const paths = stored.paths.filter((it) => !shares.outsideSharePaths({ paths: [it] }, path));
    const key = JSON.stringify([{ ...stored, paths }, gives]);
    if (asked.has(key) || !(paths.length || gives.lists)) continue;
    const current = readCurrentShareGrant(storage, { grantId: String(grant_id) });
    const share = current && validateCurrentShareGrant(storage, current);
    const files = share?.ok ? shares.fileSideOf(share.effectiveSelector) : null;
    if (share?.ok && files?.versionId === null && shares.pathVisibleThroughShare(files, path))
      asked.set(key, share.effectiveSelector);
  }
  const read = pushChatResolver(storage, workspaceId);
  const threads = asked.size ? storage.db.prepare(THREADS).all(workspaceId, objectId, path) : [];
  const selectors = [...asked.values()];
  return threads.flatMap(({ id }) => {
    const threadId = String(id);
    const bound = read.threadFileBinding(threadId);
    const chat = { ...read, threadFileBinding: () => bound, objectCurrentPath: () => path };
    const reads = (share: shares.AnyShareSelector) =>
      shares.filterOpForShare(share, "chat.message.append", JSON.stringify({ threadId }), chat)
        .allowed;
    return selectors.some(reads) ? [] : [threadId];
  });
}
