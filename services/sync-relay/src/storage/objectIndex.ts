import { layoutSourceSql } from "./layoutRevisions";
import { type StorageContext } from "./context";
import type {
  SyncRelayLogRow,
  ThreadFileBinding,
  ObjectMomentRow,
  SyncRelayStorage,
} from "./types";
import { LIVE_MARKDOWN_SEED_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { SHARED_BLOB_CANDIDATE_LIMIT } from "./limits";
import { outsideCanvasListFoldersSql } from "./canvasListFolders";
import { rowToLogRow, rowToObjectMomentRow } from "./rows";
import { asRecord } from "@dohc/workspace-core";
import type { ChatMessage } from "@dohc/workspace-contracts/engine";
import { isOwnerLogOrigin } from "../relayLogInputs";
import { notRefusedSql } from "./currentFiles";
import { firstDeletedInThread, messageDeleted } from "./messageDeletes";
import { agentIdForChannelWireId } from "@dohc/security-contract/chat-wire-ids";

export function listObjectMomentLogRowsByBlob(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    sha256: string;
    semantics: "historical-log" | "current-state";
    selectorPaths?: readonly string[];
    source?: import("../sharedLayout").BlobSource;
    // Leave list folders out before the limit, for a share that leaves them out.
    outsideCanvasLists?: true;
    // Each historical moment before this position, newest first, instead of
    // each object's latest: the caller pages past the ones it refuses.
    everyMomentBefore?: number;
  },
): SyncRelayLogRow[] {
  if (input.selectorPaths?.length === 0) return [];
  const selectorPathsCte = input.selectorPaths
    ? `selector_paths(path) AS (
           VALUES ${input.selectorPaths.map(() => "(?)").join(", ")}
         ),`
    : "";
  const selectorPathsCondition = input.selectorPaths
    ? `AND EXISTS (
             SELECT 1
             FROM selector_paths selected
             WHERE candidate_moment.path = selected.path
                OR substr(candidate_moment.path, 1, length(selected.path) + 1) = selected.path || '/'
           )`
    : "";
  const outsideListsCondition = input.outsideCanvasLists
    ? `AND ${outsideCanvasListFoldersSql("candidate_moment.path", "candidate_moment.workspace_id")}`
    : "";
  const everyMoment = input.everyMomentBefore !== undefined;
  const candidateCtes =
    input.semantics === "current-state"
      ? `candidate_objects AS MATERIALIZED (
             SELECT DISTINCT matching.object_id
             FROM sync_relay_object_moments matching
             WHERE matching.workspace_id = ? AND matching.version_id = ?
               AND matching.blob_sha256 = ?
           ),
           latest_by_object AS (
             SELECT candidate.object_id,
                    (
                      SELECT latest.relay_seq
                      FROM sync_relay_object_moments latest
                      WHERE latest.workspace_id = ? AND latest.version_id = ?
                        AND latest.object_id = candidate.object_id
                      ORDER BY latest.relay_seq DESC
                      LIMIT 1
                    ) AS relay_seq
             FROM candidate_objects candidate
           ),
           candidates AS (
             SELECT candidate_moment.relay_seq
             FROM latest_by_object latest
             JOIN sync_relay_object_moments candidate_moment
               ON candidate_moment.workspace_id = ?
              AND candidate_moment.object_id = latest.object_id
              AND candidate_moment.relay_seq = latest.relay_seq
             WHERE candidate_moment.blob_sha256 = ?
               ${selectorPathsCondition}
               ${outsideListsCondition}
             ORDER BY candidate_moment.relay_seq DESC
             LIMIT ?
           )`
      : `candidates AS (
             SELECT ${everyMoment ? "candidate_moment.relay_seq" : "MAX(candidate_moment.relay_seq)"} AS relay_seq
             FROM sync_relay_object_moments candidate_moment
             WHERE candidate_moment.workspace_id = ?
               AND candidate_moment.version_id = ?
               AND candidate_moment.blob_sha256 = ?
               ${selectorPathsCondition}
               ${outsideListsCondition}
             ${layoutSourceSql("candidate_moment", input.source)}
             ${everyMoment ? "AND candidate_moment.relay_seq < ?" : "GROUP BY candidate_moment.object_id"}
             ORDER BY relay_seq DESC
             LIMIT ?
           )`;
  return storage.db
    .prepare(
      `WITH ${selectorPathsCte}
         ${candidateCtes}
         SELECT l.workspace_id, l.origin_id, l.origin_seq, l.op_kind,
                l.payload_json, l.recorded_at_ms, l.relay_seq, l.admitted_author_snapshot_json
         FROM candidates c
         JOIN sync_relay_log l ON l.relay_seq = c.relay_seq
         ORDER BY c.relay_seq DESC`,
    )
    .all(
      ...(input.selectorPaths ?? []),
      input.workspaceId,
      input.versionId,
      input.sha256,
      ...(input.semantics === "current-state"
        ? [input.workspaceId, input.versionId, input.workspaceId, input.sha256]
        : everyMoment
          ? [input.everyMomentBefore!]
          : []),
      SHARED_BLOB_CANDIDATE_LIMIT,
    )
    .map(rowToLogRow);
}

export function listVersionCreateLogRowsByBlob(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    sha256: string;
    aboveRelaySeq?: number;
  },
): SyncRelayLogRow[] {
  return storage.db
    .prepare(
      `SELECT l.workspace_id, l.origin_id, l.origin_seq, l.op_kind,
                l.payload_json, l.recorded_at_ms, l.relay_seq, l.admitted_author_snapshot_json
         FROM sync_relay_version_snapshot_blobs candidate
         JOIN sync_relay_log l ON l.relay_seq = candidate.relay_seq
         WHERE candidate.workspace_id = ? AND candidate.version_id = ?
           AND candidate.blob_sha256 = ? AND candidate.relay_seq > ?
         ORDER BY candidate.relay_seq DESC
         LIMIT ?`,
    )
    .all(
      input.workspaceId,
      input.versionId,
      input.sha256,
      input.aboveRelaySeq ?? -1,
      SHARED_BLOB_CANDIDATE_LIMIT,
    )
    .map(rowToLogRow);
}

export function findThreadCreateChannelWireId(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
): string | null | undefined {
  if (!threadId) return undefined;
  for (const row of threadCreateRows(storage, workspaceId, threadId)) {
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const record = asRecord(payload);
    if (!record || record.threadId !== threadId) continue;
    // The earliest matching op is authoritative, whatever it says: a string
    // channelWireId with no linked-file owner, by object or by path, is the
    // binding; anything else (a file-linked/both-owned thread or a
    // pre-wire-id slug binding) is "no shareable binding" — fail closed.
    return record.linkedObjectId === undefined &&
      record.linkedPath === undefined &&
      typeof record.channelWireId === "string" &&
      record.channelWireId.length > 0
      ? record.channelWireId
      : null;
  }
  return undefined;
}

/** The kind a channel's earliest create claims, or null when that create is malformed. */
export function channelCreateKind(
  record: Record<string, unknown>,
  channelWireId: string,
): "channel" | "dm" | "agent" | null {
  // The earliest exact create is authoritative even when malformed; do not
  // skip forward to a later op that could forge a shareable kind. Require
  // the engine's basic replay shape and reserved agent-wire/kind invariant
  // before trusting a human kind; malformed creates resolve permanently
  // unshareable.
  if (
    typeof record.channelId !== "string" ||
    record.channelId.length === 0 ||
    typeof record.name !== "string" ||
    record.name.length === 0 ||
    typeof record.slug !== "string" ||
    record.slug.length === 0 ||
    (record.kind !== "channel" && record.kind !== "dm" && record.kind !== "agent") ||
    typeof record.createdAtMs !== "number" ||
    !Number.isFinite(record.createdAtMs) ||
    (record.kind === "agent") !== (agentIdForChannelWireId(channelWireId) !== null)
  ) {
    return null;
  }
  return record.kind;
}

export function findChannelCreateKind(
  storage: StorageContext,
  workspaceId: string,
  channelWireId: string,
): "channel" | "dm" | "agent" | null | undefined {
  if (!channelWireId) return undefined;
  // Canonical payload JSON sorts keys, so this exact fragment is a useful
  // pre-filter. Escaping LIKE metacharacters prevents a hostile wire id from
  // widening the scan; parsed exact equality below remains authoritative.
  const needle = `"wireId":${JSON.stringify(channelWireId)}`
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
  const rows = storage.db
    .prepare(
      `SELECT payload_json FROM sync_relay_log
         WHERE workspace_id = ? AND op_kind = 'chat.channel.create'
           AND payload_json LIKE ? ESCAPE '\\'
         ORDER BY relay_seq`,
    )
    .iterate(workspaceId, `%${needle}%`);
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const record = asRecord(payload);
    if (!record || record.wireId !== channelWireId) continue;
    return channelCreateKind(record, channelWireId);
  }
  return undefined;
}

/** A Group's lanes: a feed of posts, one running chat, or both. */
export type ChannelType = "posts" | "chat" | "both";
const channelType = (value: unknown): ChannelType =>
  value === "posts" || value === "chat" ? value : "both";

/** Each channel's earliest create, in log order. The caller asks `findChannelCreateKind` which ones it may name. */
export function listChannelCreates(
  storage: StorageContext,
  workspaceId: string,
): { channelWireId: string; name: string; type: ChannelType; purpose: string | null }[] {
  const rows = storage.db
    .prepare(
      `SELECT payload_json FROM sync_relay_log INDEXED BY idx_sync_relay_log_channel_creates
     WHERE workspace_id = ? AND op_kind = 'chat.channel.create'
     ORDER BY relay_seq`,
    )
    .iterate(workspaceId);
  const channels = new Map<string, { name: string; type: ChannelType; purpose: string | null }>();
  for (const row of rows) {
    let record: Record<string, unknown> | null;
    try {
      record = asRecord(JSON.parse(String(row.payload_json)));
    } catch {
      continue;
    }
    if (!record || typeof record.wireId !== "string" || channels.has(record.wireId)) continue;
    channels.set(record.wireId, {
      name: typeof record.name === "string" ? record.name : "",
      type: channelType(record.type),
      purpose: typeof record.purpose === "string" && record.purpose ? record.purpose : null,
    });
  }
  return [...channels].map(([channelWireId, channel]) => ({ channelWireId, ...channel }));
}

/** The lane a thread's earliest create names; a thread with none is a post, as the engine reads it. */
export function findThreadCreateLane(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
): "posts" | "chat" | undefined {
  for (const row of threadCreateRows(storage, workspaceId, threadId)) {
    let record: Record<string, unknown> | null;
    try {
      record = asRecord(JSON.parse(String(row.payload_json)));
    } catch {
      continue;
    }
    if (!record || record.threadId !== threadId) continue;
    return record.lane === "chat" ? "chat" : "posts";
  }
  return undefined;
}

/**
 * The thread's earliest admitted append still in the log after `floor`, or of one message
 * when `messageId` is given, or undefined. A deleted message's appends are tombstones.
 */
export function earliestAppend(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
  messageId?: string,
  floor = 0,
): Record<string, unknown> | undefined {
  return storage.db
    .prepare(
      `SELECT relay_seq, origin_id, payload_json FROM sync_relay_log INDEXED BY idx_push_message_identity
     WHERE workspace_id = ? AND json_extract(payload_json, '$.threadId') = ?
       ${messageId === undefined ? "" : "AND json_extract(payload_json, '$.messageId') = ?"}
       AND op_kind = 'chat.message.append' AND json_valid(payload_json) AND relay_admission IS NULL
       AND (settlement_admission_json IS NULL OR json_extract(settlement_admission_json, '$.status') IS NOT 'refused')
       AND relay_seq > ?
     ORDER BY relay_seq LIMIT 1`,
    )
    .get(workspaceId, threadId, ...(messageId === undefined ? [] : [messageId]), floor);
}

/**
 * The message that starts a thread: its earliest admitted message, deleted or
 * not, so a reply never takes a deleted first message's place. The push index
 * holds each thread's appends and the deleted-messages index its deleted
 * ones, so this reads one thread, not the log.
 */
export function findThreadFirstMessageId(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
): string | undefined {
  const live = earliestAppend(storage, workspaceId, threadId);
  const deleted = firstDeletedInThread(storage, workspaceId, threadId);
  if (deleted && (!live || deleted.relaySeq < Number(live.relay_seq))) return deleted.messageId;
  const messageId = live && asRecord(JSON.parse(String(live.payload_json)))?.messageId;
  return typeof messageId === "string" ? messageId : undefined;
}

/**
 * A thread's message as wake resolution reads it: its earliest admitted
 * append, when one of the owner's computers wrote it and it isn't deleted.
 * Any other message, a person's or agent's from a share, a link, a browser or
 * a personal agent, is null, so it never names an agent to wake.
 */
export function ownerComputerMessage(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
  messageId: string,
): Pick<ChatMessage, "author" | "authorUserId" | "authorAgentId"> | null {
  const row = earliestAppend(storage, workspaceId, threadId, messageId);
  if (
    !row ||
    !isOwnerLogOrigin(String(row.origin_id)) ||
    messageDeleted(storage, workspaceId, threadId, messageId)
  )
    return null;
  const payload = asRecord(JSON.parse(String(row.payload_json)));
  const kind = payload?.authorKind,
    displayName = payload?.authorDisplayName;
  if ((kind !== "human" && kind !== "agent") || typeof displayName !== "string") return null;
  return {
    author: { kind, displayName },
    ...(typeof payload?.authorUserId === "string" ? { authorUserId: payload.authorUserId } : {}),
    ...(typeof payload?.authorAgentId === "string" ? { authorAgentId: payload.authorAgentId } : {}),
  };
}

/** A Group's chat: the earliest chat-lane thread bound to it, or null before anyone chats. */
export function findChannelChatThread(
  storage: StorageContext,
  workspaceId: string,
  channelWireId: string,
): string | null {
  const rows = storage.db
    .prepare(
      `SELECT json_extract(payload_json, '$.threadId') AS thread_id FROM sync_relay_log INDEXED BY idx_sync_relay_log_thread_creates
     WHERE workspace_id = ? AND op_kind = 'chat.thread.create' AND json_valid(payload_json)
       AND json_extract(payload_json, '$.channelWireId') = ? AND json_extract(payload_json, '$.lane') = 'chat'
     ORDER BY relay_seq`,
    )
    .iterate(workspaceId, channelWireId);
  for (const row of rows) {
    const threadId = row.thread_id;
    // Only the thread's own earliest create binds it.
    if (
      typeof threadId === "string" &&
      findThreadCreateChannelWireId(storage, workspaceId, threadId) === channelWireId &&
      findThreadCreateLane(storage, workspaceId, threadId) === "chat"
    )
      return threadId;
  }
  return null;
}

export function findChannelCreateFolderPath(
  storage: StorageContext,
  workspaceId: string,
  channelWireId: string,
): string | null | undefined {
  if (!channelWireId) return undefined;
  // Canonical payload JSON sorts keys, so this exact fragment is a useful
  // pre-filter. Escaping LIKE metacharacters prevents a hostile wire id from
  // widening the scan; parsed exact equality below remains authoritative.
  const needle = `"wireId":${JSON.stringify(channelWireId)}`
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
  const rows = storage.db
    .prepare(
      `SELECT payload_json FROM sync_relay_log
         WHERE workspace_id = ? AND op_kind = 'chat.channel.create'
           AND payload_json LIKE ? ESCAPE '\\'
         ORDER BY relay_seq`,
    )
    .iterate(workspaceId, `%${needle}%`);
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const record = asRecord(payload);
    if (!record || record.wireId !== channelWireId) continue;
    return typeof record.folderPath === "string" ? record.folderPath : null;
  }
  return undefined;
}

export function findThreadCreateFileBinding(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
): ThreadFileBinding | null | undefined {
  if (!threadId) return undefined;
  for (const row of threadCreateRows(storage, workspaceId, threadId)) {
    let payload: unknown;
    try {
      payload = JSON.parse(String(row.payload_json));
    } catch {
      continue;
    }
    const record = asRecord(payload);
    if (!record || record.threadId !== threadId) continue;
    // The earliest matching op is authoritative, whatever it says. Exactly
    // one binding shape may be present: an op claiming both is malformed,
    // and reading either half of it would let a crafted create bind a
    // thread twice.
    const objectId = record.linkedObjectId;
    const path = record.linkedPath;
    const hasObject = typeof objectId === "string" && objectId.length > 0;
    const hasPath = typeof path === "string" && path.length > 0;
    if (hasObject && hasPath) return null;
    if (hasObject) return { kind: "object", objectId: objectId as string };
    if (hasPath) return { kind: "path", path: path as string };
    return null;
  }
  return undefined;
}

export function objectIdAtPath(
  storage: StorageContext,
  workspaceId: string,
  path: string,
): string | undefined {
  if (!path) return undefined;
  const row = storage.db
    .prepare(
      "SELECT object_id FROM sync_relay_object_paths \
         WHERE workspace_id = ? AND path = ? ORDER BY relay_seq DESC LIMIT 1",
    )
    .get(workspaceId, path);
  return typeof row?.object_id === "string" ? row.object_id : undefined;
}

export function objectCurrentPath(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
): string | null | undefined {
  if (!objectId) return undefined;
  const row = storage.db
    .prepare("SELECT path FROM sync_relay_object_paths WHERE workspace_id = ? AND object_id = ?")
    .get(workspaceId, objectId);
  if (row === undefined) return undefined;
  return typeof row.path === "string" && row.path.length > 0 ? row.path : null;
}

/**
 * Where the object is on main, or last was, or was in another version when main never had it. A
 * delete names no path. undefined when the relay holds no moment of the object.
 */
export function objectLastKnownPath(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
): string | undefined {
  const row = storage.db
    .prepare(
      `SELECT COALESCE(
         (SELECT path FROM sync_relay_object_paths WHERE workspace_id = ?1 AND object_id = ?2),
         (SELECT path FROM sync_relay_object_moments INDEXED BY idx_sync_relay_object_moments_latest
           WHERE workspace_id = ?1 AND version_id = 'main' AND object_id = ?2 AND path IS NOT NULL
           ORDER BY relay_seq DESC LIMIT 1),
         (SELECT path FROM sync_relay_object_moments
           WHERE workspace_id = ?1 AND object_id = ?2 AND path IS NOT NULL
           ORDER BY relay_seq DESC LIMIT 1)) AS path`,
    )
    .get(workspaceId, objectId);
  return typeof row?.path === "string" ? row.path : undefined;
}

const IS_CURRENT_FILE_SQL = `AND m.relay_seq = (
             SELECT f.state_relay_seq FROM sync_relay_current_files f
             WHERE f.workspace_id = m.workspace_id AND f.version_id = m.version_id AND f.path = m.path
           )`;

export function objectIdAtPathInVersion(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    path: string;
    orRefused?: true;
  },
): string | undefined {
  if (!input.path || !input.versionId) return undefined;
  // The object whose latest moment in this version sits at this path. A
  // moment that moved the object away leaves a newer row naming another
  // path, so that object no longer answers here — which is what makes this
  // "who is at this path now, in this version" rather than "who was ever".
  // A file that another one replaced has no newer row, so the current file decides.
  const row = storage.db
    .prepare(
      `SELECT m.object_id
         FROM sync_relay_object_moments m
         WHERE m.workspace_id = ? AND m.version_id = ? AND m.path = ?
           AND m.relay_seq = (
             SELECT MAX(latest.relay_seq)
             FROM sync_relay_object_moments latest
             WHERE latest.workspace_id = m.workspace_id
               AND latest.object_id = m.object_id
               AND latest.version_id = m.version_id
               ${input.orRefused ? "" : `AND ${notRefusedSql("latest")}`}
           )
           ${input.orRefused ? "" : IS_CURRENT_FILE_SQL}
         ORDER BY m.relay_seq DESC
         LIMIT 1`,
    )
    .get(input.workspaceId, input.versionId, input.path);
  return typeof row?.object_id === "string" ? row.object_id : undefined;
}

export function objectMoment(
  storage: StorageContext,
  input: {
    workspaceId: string;
    objectId: string;
    versionId: string;
    blobSha256?: string;
    orRefused?: true;
  },
): ObjectMomentRow | null {
  if (!input.objectId || !input.versionId) return null;
  if (input.blobSha256 !== undefined && !input.blobSha256) return null;
  const params: unknown[] = [input.workspaceId, input.objectId, input.versionId];
  if (input.blobSha256 !== undefined) params.push(input.blobSha256);
  const row = storage.db
    .prepare(
      `SELECT moment_id, version_id, path, blob_sha256, content_kind, byte_length, recorded_at_ms
         FROM sync_relay_object_moments m
         WHERE workspace_id = ? AND object_id = ? AND version_id = ?
           ${input.orRefused ? "" : `AND ${notRefusedSql("m")}`}
           ${input.blobSha256 === undefined ? "" : "AND blob_sha256 = ?"}
         ORDER BY relay_seq DESC LIMIT 1`,
    )
    .get(...params);
  return row ? rowToObjectMomentRow(row) : null;
}

const MOMENT_AUTHORS_SQL = `COALESCE(l.admitted_author_snapshot_json,
           CASE WHEN json_valid(l.payload_json) THEN json_extract(l.payload_json, '$.authors') END) AS authors,
           l.admitted_author_snapshot_json IS NOT NULL AS admitted`;

/**
 * The moment that gave the object's file on main what it holds now, with the authors its log row records. A save that
 * lost to another one is newer than it and changed nothing. `admitted` says the authors are the relay's own record of
 * who wrote it, not what the row's writer sent.
 */
export function currentMainMoment(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
): { momentId: string; path: string; authors: unknown; admitted: boolean } | null {
  const path = objectCurrentPath(storage, workspaceId, objectId);
  if (!path) return null;
  const row = storage.db
    .prepare(
      `SELECT m.moment_id, m.path, ${MOMENT_AUTHORS_SQL}
         FROM sync_relay_current_files f
         JOIN sync_relay_object_moments m
           ON m.workspace_id = f.workspace_id AND m.object_id = ? AND m.relay_seq = f.state_relay_seq
         LEFT JOIN sync_relay_log l ON l.relay_seq = m.relay_seq
         WHERE f.workspace_id = ? AND f.version_id = 'main' AND f.path = ? AND m.version_id = 'main'`,
    )
    .get(objectId, workspaceId, path);
  return row ? { ...authoredMoment(row), path } : null;
}

function authoredMoment(row: Record<string, unknown>) {
  let authors: unknown = null;
  try {
    authors = typeof row.authors === "string" ? JSON.parse(row.authors) : null;
  } catch {}
  return { momentId: String(row.moment_id), authors, admitted: row.admitted === 1 };
}

/** What a file held: where it was, and its content. */
export interface FileVersion {
  readonly path: string;
  readonly blobSha256: string;
  /** As the save that left it says. */
  readonly byteLength?: number | null;
}
const sameVersion = (a: FileVersion | null, b: FileVersion | null) =>
  a?.path === b?.path && a?.blobSha256 === b?.blobSha256;
const versionOf = (path: unknown, blobSha256: unknown): FileVersion | null =>
  typeof path === "string" && path && typeof blobSha256 === "string" && blobSha256
    ? { path, blobSha256 }
    : null;

/** The most saves one read of a file's changes looks through. */
const FILE_CHANGES_SCAN = 1000;

/**
 * Every save of the object's file on main since one of its moments, which the file held then, as `currentMainMoment`
 * answers one, newest first. Null when the object has no file on main.
 *
 * The relay refuses a save that started from something else than the file held, and the log keeps it without saying so.
 * `clashed` says one of these may have been refused, whenever `surelyTaken` can't rule it out. `before` is null when the moment isn't one of this object's since the last restore,
 * is newer than the save the file holds, or left no file. Then only the current save is answered.
 */
export function mainFileChanges(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string; since: string },
) {
  const { workspaceId, objectId } = input;
  const path = objectCurrentPath(storage, workspaceId, objectId);
  if (!path) return null;
  const current = storage.db
    .prepare(
      `SELECT f.blob_sha256, f.state_relay_seq, COALESCE(w.epoch_log_floor, 0) AS floor
         FROM sync_relay_current_files f JOIN sync_relay_workspaces w ON w.workspace_id = f.workspace_id
         WHERE f.workspace_id = ? AND f.version_id = 'main' AND f.path = ?`,
    )
    .get(workspaceId, path);
  const now = versionOf(path, current?.blob_sha256);
  if (!current || !now) return null;
  const currentSeq = Number(current.state_relay_seq);
  const floor = Number(current.floor);
  const since = storage.db
    .prepare(
      `SELECT relay_seq, path, blob_sha256, byte_length, recorded_at_ms FROM sync_relay_object_moments
         WHERE workspace_id = ? AND object_id = ? AND version_id = 'main' AND moment_id = ?
           AND relay_seq > ? AND relay_seq <= ?
         ORDER BY relay_seq DESC LIMIT 1`,
    )
    .get(workspaceId, objectId, input.since, floor, currentSeq);
  const held = versionOf(since?.path, since?.blob_sha256);
  const rows = storage.db
    .prepare(
      `SELECT m.relay_seq, m.moment_id, m.path, m.blob_sha256, m.byte_length, m.recorded_at_ms, ${MOMENT_AUTHORS_SQL},
           CASE WHEN json_valid(l.payload_json) THEN json_extract(l.payload_json, '$.payloadBeforePath') END AS before_path,
           CASE WHEN json_valid(l.payload_json) THEN json_extract(l.payload_json, '$.payloadBeforeBlobSha256') END AS before_blob,
           json_valid(l.payload_json)
             AND COALESCE(json_extract(l.payload_json, '$.beforePath'), json_extract(l.payload_json, '$.payloadBeforePath'))
               IS json_extract(l.payload_json, '$.payloadBeforePath')
             AND COALESCE(json_extract(l.payload_json, '$.path'), json_extract(l.payload_json, '$.payloadAfterPath'))
               IS json_extract(l.payload_json, '$.payloadAfterPath') AS paths_agree
         FROM sync_relay_object_moments m LEFT JOIN sync_relay_log l ON l.relay_seq = m.relay_seq
         WHERE m.workspace_id = ? AND m.object_id = ? AND m.version_id = 'main' AND m.relay_seq > ?
         ORDER BY m.relay_seq DESC LIMIT ?`,
    )
    .all(
      workspaceId,
      objectId,
      since ? Number(since.relay_seq) : currentSeq - 1,
      FILE_CHANGES_SCAN,
    );
  const currentRow = rows.find((row) => Number(row.relay_seq) === currentSeq);
  return {
    now: { ...now, byteLength: sizeOf(currentRow ?? since) },
    moments: (held ? rows : currentRow ? [currentRow] : []).map((row) => ({
      ...authoredMoment(row),
      path: typeof row.path === "string" ? row.path : null,
      recordedAtMs: Number(row.recorded_at_ms),
    })),
    clashed:
      since !== undefined &&
      held !== null &&
      !surelyTaken(storage, { workspaceId, objectId, currentSeq }, held, since, rows),
    before:
      since && held
        ? { ...held, byteLength: sizeOf(since), recordedAtMs: Number(since.recorded_at_ms) }
        : null,
  };
}

/** idx_capture_correlation includes refused writes too. The moment's own
 * admission decides the reply, regardless of how many edits followed it. */
export function mainRestoreMoment(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string; path: string; correlationId: string },
): string | null {
  const hit = storage.db
    .prepare(
      `SELECT json_extract(payload_json, '$.momentId') AS moment_id
       FROM sync_relay_log INDEXED BY idx_capture_correlation
       WHERE workspace_id = ? AND op_kind = 'moment.append' AND json_valid(payload_json)
         AND json_extract(payload_json, '$.versionId') = 'main'
         AND json_extract(payload_json, '$.operation') = 'write'
         AND json_extract(payload_json, '$.metadata.correlationId') = ?
         AND json_extract(payload_json, '$.metadata.origin') = 'restore'
         AND json_extract(payload_json, '$.objectId') = ?
         AND json_extract(payload_json, '$.path') = ?
       ORDER BY relay_seq LIMIT 1`,
    )
    .get(input.workspaceId, input.correlationId, input.objectId, input.path);
  return typeof hit?.moment_id === "string" ? hit.moment_id : null;
}

/** A refused write also enters the log. Its decision survives later edits to the same file. */
export function mainWriteStatus(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string; momentId: string; path: string },
): "taken" | "refused" | null {
  const row = storage.db
    .prepare(
      `SELECT ${notRefusedSql("m")} AS taken
     FROM sync_relay_object_moments m
     WHERE m.workspace_id = ? AND m.object_id = ? AND m.moment_id = ? AND m.version_id = 'main' AND m.path = ?
     ORDER BY m.relay_seq LIMIT 1`,
    )
    .get(input.workspaceId, input.objectId, input.momentId, input.path);
  return row ? (row.taken === 1 ? "taken" : "refused") : null;
}
/**
 * Whether the file took every one of these saves, newest first, since the one that left it at `held`. True only when
 * nothing can have come between them: each starts from what the one before left, at the path the file had all along, and
 * no other object, nor a snapshot of main, has put a file at that path since. Then the file held just that each time, and
 * the relay takes a save that starts from it and names its paths alike. The newest can also move the file, as it's the
 * one the file holds now.
 */
function surelyTaken(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string; currentSeq: number },
  held: FileVersion,
  since: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): boolean {
  if (rows.length === FILE_CHANGES_SCAN) return false;
  if (Number((rows[0] ?? since).relay_seq) !== input.currentSeq) return false;
  let at: FileVersion | null = held;
  for (const row of rows.toReversed()) {
    if (row.paths_agree !== 1 || !sameVersion(versionOf(row.before_path, row.before_blob), at))
      return false;
    at = versionOf(row.path, row.blob_sha256);
    if (at?.path !== held.path && row !== rows[0]) return false;
  }
  const sinceSeq = Number(since.relay_seq);
  return (
    storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_object_moments
           WHERE workspace_id = ?1 AND version_id = 'main' AND path = ?2 AND relay_seq > ?3 AND object_id <> ?4
         UNION ALL
         SELECT 1 FROM sync_relay_version_snapshot_blobs
           WHERE workspace_id = ?1 AND version_id = 'main' AND relay_seq > ?3
         LIMIT 1`,
      )
      .get(input.workspaceId, held.path, sinceSeq, input.objectId) === undefined
  );
}
const sizeOf = (row: Record<string, unknown> | undefined) =>
  typeof row?.byte_length === "number" ? row.byte_length : null;

export function hostedSeedSource(
  storage: Pick<SyncRelayStorage, "objectMoment" | "currentFileBlobSha256">,
  document: { workspaceId: string; objectId: string; path: string },
): ObjectMomentRow | null {
  const main = { ...document, versionId: "main" };
  const source = storage.objectMoment(main);
  return source?.path === document.path &&
    source.contentKind === "text" &&
    source.byteLength !== null &&
    source.byteLength <= LIVE_MARKDOWN_SEED_MAX_BYTES &&
    source.blobSha256 === storage.currentFileBlobSha256(main)
    ? source
    : null;
}

/** The threads on a file that reached the log before the file first arrived on main, in order. */
export function threadsBeforeFile(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
): SyncRelayLogRow[] {
  return storage.db
    .prepare(
      `SELECT * FROM sync_relay_log WHERE workspace_id = ?1 AND op_kind = 'chat.thread.create'
         AND json_valid(payload_json) AND COALESCE(json_extract(payload_json, '$.linkedObjectId'),
           json_extract(payload_json, '$.linkedPath')) = ?2
         AND relay_seq < (SELECT MIN(relay_seq) FROM sync_relay_object_places
           WHERE workspace_id = ?1 AND object_id = ?2)
         ORDER BY relay_seq`,
    )
    .all(workspaceId, objectId)
    .map(rowToLogRow);
}

// The workspace's chat.thread.create rows after `floor` that might name this threadId, in
// relay order. LIKE pre-filter on the exact JSON fragment the canonical
// (sorted-key, JSON.stringify-escaped) payload stores, wildcards escaped so
// a hostile threadId cannot widen the match; the caller's JSON.parse
// comparison makes the real decision. Iterate so callers stop the scan at the
// earliest exact create instead of reading the remaining history.
export function threadCreateRows(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
  floor = 0,
): IterableIterator<Record<string, unknown>> {
  return storage.db
    .prepare(
      `SELECT relay_seq, payload_json FROM sync_relay_log
         WHERE workspace_id = ? AND op_kind = 'chat.thread.create'
           AND json_valid(payload_json) AND json_extract(payload_json, '$.threadId') = ?
           AND relay_seq > ?
         ORDER BY relay_seq`,
    )
    .iterate(workspaceId, threadId, floor);
}
