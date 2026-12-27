import { hiddenFile } from "../accountFeed";
import type { StorageContext } from "./context";
import { objectLastKnownPath, threadCreateRows } from "./objectIndex";

// What an account's change feed reads: the workspace's relay log and its
// accepted live-update journal, never a copy.

/** Where a workspace's log and journal stand now, the log floor its last restore set, and its owner. */
export interface AccountFeedStanding {
  ownerUserId: string;
  floor: number;
  log: number;
  journal: number;
}

export function accountFeedStanding(
  storage: StorageContext,
  workspaceId: string,
): AccountFeedStanding | null {
  return storage.readTx(() => {
    const row = storage.db
      .prepare(
        `SELECT w.owner_user_id, COALESCE(w.epoch_log_floor, 0) AS floor,
         COALESCE((SELECT MAX(relay_seq) FROM sync_relay_log WHERE workspace_id = w.workspace_id), 0) AS log,
         COALESCE((SELECT MAX(journal_cursor) FROM sync_relay_live_update_journal WHERE workspace_id = w.workspace_id), 0) AS journal
       FROM sync_relay_workspaces w WHERE w.workspace_id = ?`,
      )
      .get(workspaceId);
    return row
      ? {
          ownerUserId: String(row.owner_user_id),
          floor: Number(row.floor),
          log: Number(row.log),
          journal: Number(row.journal),
        }
      : null;
  });
}

/**
 * One log row after the feed's cursor. A moment names its object, the path
 * it put the object at (null for a delete), and the object's path before it.
 * A chat op names its thread when it has one.
 */
export interface AccountFeedLogRow {
  relaySeq: number;
  opKind: string;
  chat: boolean;
  threadId: string | null;
  /** The Group a chat row names, when its payload names one. */
  channelWireId: string | null;
  moment: {
    objectId: string;
    versionId: string;
    path: string | null;
    previousPath: string | null;
    /**
     * Whether the moment says it only wrote new content to the file already at its path.
     * Never for a file kept in parts, which a Member's list leaves out.
     */
    contentOnly: boolean;
  } | null;
}

/** The workspace's log rows in (after, through], at most `limit`, in log order. */
export function accountFeedLogRows(
  storage: StorageContext,
  input: { workspaceId: string; after: number; through: number; limit: number },
): AccountFeedLogRow[] {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT l.relay_seq, l.op_kind, l.op_kind GLOB 'chat.*' AS chat,
       CASE WHEN l.op_kind GLOB 'chat.*' AND json_valid(l.payload_json) THEN json_extract(l.payload_json, '$.threadId') END AS thread_id,
       CASE WHEN l.op_kind GLOB 'chat.*' AND json_valid(l.payload_json) THEN json_extract(l.payload_json,
         CASE l.op_kind WHEN 'chat.channel.create' THEN '$.wireId' ELSE '$.channelWireId' END) END AS channel_wire_id,
       m.object_id, m.version_id, m.path, m.blob_sha256,
       CASE WHEN m.path IS NOT NULL THEN json_extract(l.payload_json, '$.payloadBeforeBlobSha256') END AS before_sha256,
       (SELECT p.path FROM sync_relay_object_moments p WHERE p.workspace_id = m.workspace_id AND p.object_id = m.object_id
          AND p.version_id = m.version_id AND p.relay_seq < m.relay_seq AND p.path IS NOT NULL
          ORDER BY p.relay_seq DESC LIMIT 1) AS previous_path,
       CASE WHEN m.path IS NOT NULL THEN json_extract(l.payload_json, '$.operation') = 'write'
         AND json_extract(l.payload_json, '$.beforePresent') = 'present'
         AND json_extract(l.payload_json, '$.beforeObjectId') = m.object_id
         AND json_extract(l.payload_json, '$.conflictId') IS NULL
         AND json_extract(l.payload_json, '$.path') = m.path
         AND json_extract(l.payload_json, '$.beforePath') = m.path
         AND json_extract(l.payload_json, '$.payloadBeforePath') = m.path
         AND json_extract(l.payload_json, '$.payloadAfterPath') = m.path END AS content_only
     FROM sync_relay_log l INDEXED BY idx_sync_relay_log_page
     LEFT JOIN sync_relay_object_moments m ON m.workspace_id = l.workspace_id AND m.relay_seq = l.relay_seq
       AND m.object_id = CASE WHEN json_valid(l.payload_json) THEN json_extract(l.payload_json, '$.objectId') END
     WHERE l.workspace_id = ? AND l.relay_seq > ? AND l.relay_seq <= ?
     ORDER BY l.relay_seq LIMIT ?`,
      )
      .all(input.workspaceId, input.after, input.through, input.limit)
      .map((row) => ({
        relaySeq: Number(row.relay_seq),
        opKind: String(row.op_kind),
        chat: Boolean(row.chat),
        threadId:
          typeof row.thread_id === "string" && row.thread_id.length > 0 ? row.thread_id : null,
        channelWireId:
          typeof row.channel_wire_id === "string" && row.channel_wire_id.length > 0
            ? row.channel_wire_id
            : null,
        moment:
          typeof row.object_id === "string"
            ? {
                objectId: row.object_id,
                versionId: String(row.version_id),
                path: typeof row.path === "string" ? row.path : null,
                previousPath: typeof row.previous_path === "string" ? row.previous_path : null,
                contentOnly:
                  Number(row.content_only ?? 0) === 1 &&
                  storage.largeFiles.stored(input.workspaceId, [
                    String(row.before_sha256),
                    String(row.blob_sha256),
                  ]).size === 0 &&
                  !storage.largeFiles.replaced(Number(row.relay_seq)),
              }
            : null,
      })),
  );
}

/**
 * Where main's log since the last restore last put each file, which is where
 * the server's copy lists it once the copy holds nothing back. A deleted file
 * has no row.
 */
export function accountFeedFilePaths(
  storage: StorageContext,
  workspaceId: string,
): Array<{ objectId: string; path: string }> {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT object_id, path FROM (
       SELECT o.object_id, (SELECT m.path FROM sync_relay_object_moments m
         WHERE m.workspace_id = o.workspace_id AND m.version_id = 'main' AND m.object_id = o.object_id
           AND m.relay_seq > COALESCE(w.epoch_log_floor, 0)
         ORDER BY m.relay_seq DESC LIMIT 1) AS path
       FROM sync_relay_workspaces w JOIN sync_relay_object_paths o ON o.workspace_id = w.workspace_id
       WHERE w.workspace_id = ?) WHERE path IS NOT NULL`,
      )
      .all(workspaceId)
      .map((row) => ({ objectId: String(row.object_id), path: String(row.path) })),
  );
}

/**
 * Files a device deleted from main since the last stream reset that were ever a
 * page, newest delete first. The file may be back since, and an edit or rename
 * that arrived later may have changed nothing, so the server's copy decides
 * whether it is deleted, and as what.
 */
export function accountDeletedPageRows(
  storage: StorageContext,
  input: { workspaceId: string; before: number; limit: number },
): Array<{ relaySeq: number; objectId: string }> {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT d.relay_seq, d.object_id
       FROM sync_relay_object_moments d INDEXED BY idx_sync_relay_object_moments_path
       WHERE d.workspace_id = ? AND d.version_id = 'main' AND d.path IS NULL AND d.relay_seq < ?
         AND d.relay_seq > (SELECT COALESCE(epoch_log_floor, 0) FROM sync_relay_workspaces WHERE workspace_id = d.workspace_id)
         AND NOT EXISTS (SELECT 1 FROM sync_relay_object_moments later WHERE later.workspace_id = d.workspace_id
           AND later.version_id = 'main' AND later.object_id = d.object_id AND later.path IS NULL AND later.relay_seq > d.relay_seq)
         AND EXISTS (SELECT 1 FROM sync_relay_object_moments p WHERE p.workspace_id = d.workspace_id
           AND p.version_id = 'main' AND p.object_id = d.object_id AND lower(p.path) LIKE '%.md')
       ORDER BY d.relay_seq DESC LIMIT ?`,
      )
      .all(input.workspaceId, input.before, input.limit)
      .map((row) => ({ relaySeq: Number(row.relay_seq), objectId: String(row.object_id) })),
  );
}

/** The journal's accepted edits in (after, through], at most `limit`, in cursor order, with the path each was accepted at and when. */
export function accountFeedJournalRows(
  storage: StorageContext,
  input: { workspaceId: string; after: number; through: number; limit: number },
): Array<{ journalCursor: number; objectId: string; path: string; receivedAtMs: number }> {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT journal_cursor, object_id, current_path, received_at_ms FROM sync_relay_live_update_journal
     WHERE workspace_id = ? AND journal_cursor > ? AND journal_cursor <= ? ORDER BY journal_cursor LIMIT ?`,
      )
      .all(input.workspaceId, input.after, input.through, input.limit)
      .map((row) => ({
        journalCursor: Number(row.journal_cursor),
        objectId: String(row.object_id),
        path: String(row.current_path),
        receivedAtMs: Number(row.received_at_ms),
      })),
  );
}

/**
 * What tells whether a thread is on a secret file: where the log last put
 * the object its first create names, or null when the log never placed it,
 * and the path and hint that create names. Both are empty for a thread on no
 * file, or one the log has no create for; `created` and `linkedObjectId` tell
 * those apart.
 */
export function accountFeedThreadPaths(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
): ReturnType<typeof threadPathsInTransaction> {
  return storage.readTx(() => threadPathsInTransaction(storage, workspaceId, threadId));
}

export function threadShownOnPhone(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
): boolean {
  return shownThreadPaths(threadPathsInTransaction(storage, workspaceId, threadId));
}

/** Whether the phone shows a thread with these paths: the log holds its create, and puts it on no hidden file. */
export function shownThreadPaths(paths: ReturnType<typeof threadPathsInTransaction>): boolean {
  return (
    paths.created &&
    !paths.named.some(hiddenFile) &&
    (paths.linkedObjectId === null ||
      (paths.lastKnownPath !== null && !hiddenFile(paths.lastKnownPath)))
  );
}

/**
 * `accountFeedThreadPaths`, inside the caller's transaction: whether the
 * create was found, and the object it links, if any, tell a plain thread
 * from one the log holds no create for. `floor` leaves out creates from
 * before a restore, which no copy pulls.
 */
export function threadPathsInTransaction(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
  floor = 0,
): {
  created: boolean;
  linkedObjectId: string | null;
  /** The Group a thread on no file was created in, as its create names it. */
  channelWireId: string | null;
  lastKnownPath: string | null;
  named: string[];
} {
  let create: Record<string, unknown> | undefined;
  for (const row of threadCreateRows(storage, workspaceId, threadId, floor)) {
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    if (
      payload &&
      typeof payload === "object" &&
      (payload as Record<string, unknown>).threadId === threadId
    ) {
      create = payload as Record<string, unknown>;
      break;
    }
  }
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? [value] : []);
  const objectId = text(create?.linkedObjectId)[0];
  return {
    created: create !== undefined,
    linkedObjectId: objectId ?? null,
    channelWireId: text(create?.channelWireId)[0] ?? null,
    lastKnownPath:
      (objectId === undefined ? undefined : objectLastKnownPath(storage, workspaceId, objectId)) ??
      null,
    named: [...text(create?.linkedPath), ...text(create?.linkedPathHint)],
  };
}
