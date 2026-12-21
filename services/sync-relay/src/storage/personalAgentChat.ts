import {
  agentIdForChannelWireId,
  GENERAL_CHANNEL_WIRE_ID,
  isWorkspaceGroup,
} from "@dohc/security-contract/chat-wire-ids";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { visibleSharePath, type ShareAccess } from "@dohc/security-contract/share-selector";
import { sha256Hex } from "@dohc/workspace-core/hash";
import {
  personalAgentOrigin,
  PERSONAL_MESSAGE_ID_PREFIX,
  PERSONAL_THREAD_ID_PREFIX,
} from "../relayLogInputs";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import { pathCollisionKey } from "../pathCollisionKey";
import { MAIN_VERSION_ID, parseStoredAnyShareSelectorJson, pathLevel } from "../shareFilter";
import { workspaceFileReach } from "../workspaceReach";
import type { AgentAccessCheck } from "./agentConnections";
import type { StorageContext } from "./context";
import { validLinkDiscussionIdempotencyKey } from "./discussion";
import { linkChatBody, linkPostOps, replayedLinkPost } from "./linkChat";
import { appendLogBatchInTransaction, fetchChatMessage } from "./log";
import {
  findChannelCreateFolderPath,
  findChannelCreateKind,
  findThreadCreateChannelWireId,
} from "./objectIndex";
import {
  currentPersonalReach,
  membershipName,
  personalReachIn,
  personalReachNames,
  readPersonalAuthority,
  type PersonalConnectionRow,
  type PersonalReach,
  type PersonalReachLevel,
  type PersonalWorkspaceRole,
} from "./personalAgents";
import { nullableText, rowToLogRow } from "./rows";
import type { SyncRelayLogRow, SyncRelayStorage } from "./types";
import { workspaceUsageBytes } from "./workspaces";

// A personal agent's chat: its posts, written by the relay from the agent's
// own origin, and the reads its wait needs. Every function here checks the
// agent's authority again, at the fence epoch its request read.

/** The request's credential and the fence epoch its authentication read. */
export interface PersonalCredential {
  check: AgentAccessCheck;
  connectionId: string;
  fenceEpoch: number;
}

export interface PersonalScope {
  connection: PersonalConnectionRow;
  /** The agent's current name, which its posts show and people mention. */
  name: string;
  /** Each workspace in reach that the account owns or is an active member of, with its log head. */
  reach: (PersonalReach & { headSeq: number })[];
}

/** The agent's authority, name, and reach, read together; null once any check fails. */
export function readPersonalScope(
  storage: StorageContext,
  credential: PersonalCredential,
  nowMs: number,
): PersonalScope | null {
  return storage.readTx(() => {
    const connection = readPersonalAuthority(
      storage,
      credential.check,
      credential.fenceEpoch,
      nowMs,
    );
    if (!connection || connection.connectionId !== credential.connectionId) return null;
    const agent = storage.db
      .prepare("SELECT name FROM sync_relay_personal_agents WHERE agent_id = ?")
      .get(connection.agentId);
    const head = storage.db.prepare(
      "SELECT COALESCE(MAX(relay_seq), 0) AS head FROM sync_relay_log WHERE workspace_id = ?",
    );
    return {
      connection,
      name: String(agent?.name),
      reach: currentPersonalReach(storage, connection).map((entry) => ({
        ...entry,
        headSeq: Number(head.get(entry.workspaceId)?.head ?? 0),
      })),
    };
  });
}

export interface PersonalWorkspace {
  workspaceId: string;
  /** The owner's name for an owned workspace, the members' name for a joined one, or null when it has none. */
  name: string | null;
  /** The agent's level where no rule narrows it: the lower of its own and its person's. */
  level: PersonalReachLevel;
  role: PersonalWorkspaceRole;
}

export interface PersonalWorkspaces {
  agentId: string;
  /** The agent's current name, which its posts show and people mention. */
  name: string;
  workspaces: PersonalWorkspace[];
}

/** The agent's current name and the workspaces it reaches, owned first, with their names; null once any check fails. */
export function readPersonalWorkspaces(
  storage: StorageContext,
  credential: PersonalCredential,
  nowMs: number,
): PersonalWorkspaces | null {
  return storage.readTx(() => {
    const connection = readPersonalAuthority(
      storage,
      credential.check,
      credential.fenceEpoch,
      nowMs,
    );
    if (!connection || connection.connectionId !== credential.connectionId) return null;
    const agent = storage.db
      .prepare("SELECT name FROM sync_relay_personal_agents WHERE agent_id = ?")
      .get(connection.agentId);
    const named = storage.db.prepare(
      "SELECT display_name FROM sync_relay_workspaces WHERE workspace_id = ?",
    );
    return {
      agentId: connection.agentId,
      name: String(agent?.name),
      workspaces: currentPersonalReach(storage, connection).map((entry) => ({
        workspaceId: entry.workspaceId,
        name: entry.owned
          ? nullableText(named.get(entry.workspaceId)?.display_name)
          : membershipName(storage, entry.workspaceId),
        level: entry.listedLevel,
        role: entry.role,
      })),
    };
  });
}

/**
 * The agent's reach in one workspace, or why it has none: not-found for a
 * workspace its reach names that the account no longer reaches, such as one
 * whose membership ended; out-of-reach for any other.
 */
export type PersonalReachRead =
  | { ok: true; reach: PersonalReach }
  | { ok: false; refusal: "out-of-reach" | "not-found" };

/** The agent's reach in one workspace, read with its authority. */
export function readPersonalReach(
  storage: StorageContext,
  credential: PersonalCredential,
  workspaceId: string,
  nowMs: number,
): PersonalReachRead {
  return storage.readTx((): PersonalReachRead => {
    const connection = readPersonalAuthority(
      storage,
      credential.check,
      credential.fenceEpoch,
      nowMs,
    );
    if (!connection || connection.connectionId !== credential.connectionId)
      return { ok: false, refusal: "out-of-reach" };
    const reach = personalReachIn(storage, connection, workspaceId);
    if (reach) return { ok: true, reach };
    return {
      ok: false,
      refusal: personalReachNames(storage, connection, workspaceId) ? "not-found" : "out-of-reach",
    };
  });
}

/** A channel's kind from its earliest create: undefined with none, null when malformed. */
export type ChannelCreateKind = ReturnType<typeof findChannelCreateKind>;

/**
 * A channel's level for the agent, or null where it reaches no such channel.
 * A Group takes the agent's capped reach. A direct message stays private to
 * its two people, so no agent reaches one. In an owned workspace General and
 * the agent's own chat take its level, and another agent's chat View. A
 * joined workspace has no other channel.
 */
export function personalChannelLevel(
  reach: PersonalReach,
  channelWireId: string,
  kind: ChannelCreateKind,
  agentId: string,
): ShareAccess | null {
  if (!kind || kind === "dm") return null;
  if (isWorkspaceGroup(channelWireId, kind)) return reach.selector.reach.groupLevel(channelWireId);
  if (!reach.owned) return null;
  return channelWireId === GENERAL_CHANNEL_WIRE_ID ||
    (kind === "agent" && agentIdForChannelWireId(channelWireId) === agentId)
    ? reach.listedLevel
    : "view";
}

/**
 * Whether a channel is a canvas's Room, a Group whose folder is a canvas
 * folder, and whether anyone else can read it now: a live grant or link,
 * an invite or a membership included, on the workspace, on the Room, or on a
 * path at, inside or holding the canvas folder, or a workspace invite link
 * that is on. A selector the relay can't read counts as shared. Null when the
 * channel is no Room.
 */
export function roomSharing(
  storage: StorageContext,
  workspaceId: string,
  channelWireId: string,
): "private" | "shared" | null {
  if (!isWorkspaceGroup(channelWireId, findChannelCreateKind(storage, workspaceId, channelWireId)))
    return null;
  const folder = CanvasFolder.safeParse(
    findChannelCreateFolderPath(storage, workspaceId, channelWireId),
  );
  if (!folder.success) return null;
  const canvas = pathCollisionKey(folder.data);
  // A path holding the canvas folder counts too, as on the desktop.
  const near = (path: string) => {
    const key = pathCollisionKey(path);
    return key === canvas || key.startsWith(`${canvas}/`) || canvas.startsWith(`${key}/`);
  };
  const inviteLinkOn = storage.db
    .prepare(
      "SELECT 1 FROM sync_relay_workspace_invite_links WHERE workspace_id = ? AND enabled = 1",
    )
    .get(workspaceId);
  if (inviteLinkOn) return "shared";
  const shared = storage.db
    .prepare(
      `SELECT DISTINCT s.selector_json FROM sync_relay_shares s
         JOIN sync_relay_share_grants g ON g.share_id = s.share_id AND g.status = 'active'
         WHERE s.workspace_id = ?`,
    )
    .all(workspaceId)
    .some((row) => {
      const selector = parseStoredAnyShareSelectorJson(String(row.selector_json));
      if (!selector || ("kind" in selector && selector.kind === "workspace")) return true;
      if ("channelWireId" in selector && selector.channelWireId === channelWireId) return true;
      return "paths" in selector && (selector.paths.length === 0 || selector.paths.some(near));
    });
  return shared ? "shared" : "private";
}

/** The agent's level at a Comment's file, or null when its reach hides the file. */
export function personalFileLevel(reach: PersonalReach, file: CommentFile): ShareAccess | null {
  return reach.selector.reach.objectVisible(file.objectId)
    ? pathLevel(workspaceFileReach(reach.selector), file.filePath)
    : null;
}

// Every tracked path on main, as a file share reads it.
const MAIN_FILES = { paths: [], versionId: MAIN_VERSION_ID } as const;

// A path a Comment may name: tracked on main, and not secret by the rules the
// relay reads its own disk by. The normalized path, or null.
function commentPath(path: string): string | null {
  return classifyEngineFilePathForRead(path, process.platform).kind === "secret"
    ? null
    : visibleSharePath(MAIN_FILES, path);
}

type FileIndex = Pick<
  SyncRelayStorage,
  "findThreadCreateFileBinding" | "objectCurrentPath" | "objectIdAtPath" | "objectLastKnownPath"
>;

/** The file a Comment is on, by its object, with the path to show for it. A deleted file shows the path it last had. */
export interface CommentFile {
  objectId: string;
  filePath: string;
}

/** The file at `path` now; null for a secret or untracked path, and for a path that holds no file. */
export function currentFileAt(
  index: FileIndex,
  workspaceId: string,
  path: string,
): CommentFile | null {
  const filePath = commentPath(path);
  const objectId = filePath === null ? undefined : index.objectIdAtPath(workspaceId, filePath);
  return filePath !== null && objectId !== undefined ? { objectId, filePath } : null;
}

/**
 * The file a Comment thread is on, by the binding its first create names. A
 * file in the workspace shows its current path, and a deleted one the path
 * the relay's log last gave it. null for a thread on no file, a file whose
 * current or last path is secret or untracked, and a file the relay never
 * placed. A thread bound by a path follows no file, so it counts only while a
 * file is at that path.
 */
export function commentFileOf(
  index: FileIndex,
  workspaceId: string,
  threadId: string,
): CommentFile | null {
  const binding = index.findThreadCreateFileBinding(workspaceId, threadId);
  if (!binding) return null;
  if (binding.kind === "path") return currentFileAt(index, workspaceId, binding.path);
  const { objectId } = binding;
  const current = index.objectCurrentPath(workspaceId, objectId);
  const path =
    typeof current === "string" ? current : index.objectLastKnownPath(workspaceId, objectId);
  const filePath = path === undefined ? null : commentPath(path);
  return filePath === null ? null : { objectId, filePath };
}

export type PersonalChatTarget =
  | { channelWireId: string }
  | { threadId: string }
  | { filePath: string };

// Where a post goes in the workspace, with the agent's level there: a
// channel, by its wire id or one of its threads, a current file by its path,
// or a Comment thread on a current or deleted file. null for anywhere else.
function postPlace(
  storage: StorageContext,
  reach: PersonalReach,
  target: PersonalChatTarget,
  agentId: string,
): (({ channelWireId: string } | CommentFile) & { level: ShareAccess | null }) | null {
  const { workspaceId } = reach;
  const atFile = (file: CommentFile | null) =>
    file && { ...file, level: personalFileLevel(reach, file) };
  if ("filePath" in target) return atFile(currentFileAt(storage, workspaceId, target.filePath));
  const channelWireId =
    "threadId" in target
      ? findThreadCreateChannelWireId(storage, workspaceId, target.threadId)
      : target.channelWireId;
  if (channelWireId === null && "threadId" in target)
    return atFile(commentFileOf(storage, workspaceId, target.threadId));
  if (typeof channelWireId !== "string") return null;
  return {
    channelWireId,
    level: personalChannelLevel(
      reach,
      channelWireId,
      findChannelCreateKind(storage, reach.workspaceId, channelWireId),
      agentId,
    ),
  };
}

/** A post's place is a channel, or for a Comment no channel and the file's current or last path. Exactly one is null. */
export type AppendPersonalChatPostResult =
  | {
      ok: true;
      replayed: boolean;
      channelWireId: string | null;
      filePath: string | null;
      row: SyncRelayLogRow;
    }
  | {
      ok: false;
      reason:
        | "invalid-input"
        | "not-authorized"
        | "out-of-reach"
        | "not-found"
        | "read-only"
        | "room-shared"
        | "idempotency-conflict"
        | "workspace-quota";
    };

/**
 * Posts one message as a personal agent where its reach holds Comment, in a
 * workspace its account owns or is a member of. The relay writes the operations from the
 * agent's own origin, naming the account, the agent, its current name, and
 * the connection the access token names. The caller names only the
 * workspace, where the post goes, the body, and a retry key: a channel for a
 * new thread, a thread to reply in, or a file's path for a new Comment. The
 * connection, the account's fence, the reach, and ownership are read again
 * inside the transaction that writes the post, with the clock read there too.
 * A thread resolves only through its create in the workspace's log, and a
 * new Comment's file only through the log's current files. The post lands
 * only where `personalChannelLevel` or `personalFileLevel` gives Comment: a
 * Group, in an owned workspace General or the agent's own DM, or a Comment
 * on a reached file whose current or last path isn't secret.
 */
export function appendPersonalChatPost(
  storage: StorageContext,
  input: PersonalCredential & {
    /** The relay's clock, read inside the write. */
    now: () => number;
    workspaceId: string;
    target: PersonalChatTarget;
    body: string;
    idempotencyKey: string;
    /** The person's display name, or null when the relay found none. */
    person: string | null;
  },
): AppendPersonalChatPostResult {
  const body = linkChatBody(input.body);
  const { target } = input;
  const replyTo = "threadId" in target ? target.threadId : null;
  const named =
    "threadId" in target
      ? target.threadId
      : "channelWireId" in target
        ? target.channelWireId
        : target.filePath;
  if (
    body === null ||
    !validLinkDiscussionIdempotencyKey(input.idempotencyKey) ||
    !named ||
    !named.isWellFormed()
  ) {
    return { ok: false, reason: "invalid-input" };
  }
  const { workspaceId } = input;
  return storage.tx((): AppendPersonalChatPostResult => {
    const createdAtMs = Math.trunc(input.now());
    const connection = readPersonalAuthority(storage, input.check, input.fenceEpoch, createdAtMs);
    if (!connection || connection.connectionId !== input.connectionId)
      return { ok: false, reason: "not-authorized" };
    const reach = personalReachIn(storage, connection, workspaceId);
    if (!reach)
      return {
        ok: false,
        reason: personalReachNames(storage, connection, workspaceId) ? "not-found" : "out-of-reach",
      };
    const place = postPlace(storage, reach, target, connection.agentId);
    if (!place || place.level === null) return { ok: false, reason: "not-found" };
    if (place.level === "view") return { ok: false, reason: "read-only" };
    const channelWireId = "channelWireId" in place ? place.channelWireId : null;
    const filePath = "channelWireId" in place ? null : place.filePath;
    const key = sha256Hex(JSON.stringify([connection.agentId, input.idempotencyKey]));
    const originId = personalAgentOrigin(connection.agentId);
    const messageId = `${PERSONAL_MESSAGE_ID_PREFIX}${key}`;
    const threadId = replyTo ?? `${PERSONAL_THREAD_ID_PREFIX}${key}`;
    const replay = replayedLinkPost(storage, workspaceId, { originId, messageId, threadId }, body);
    if (replay) {
      // A retry that started a thread names the same channel, or the same file, again.
      const samePlace =
        "channelWireId" in place
          ? findThreadCreateChannelWireId(storage, workspaceId, threadId) === place.channelWireId
          : commentFileOf(storage, workspaceId, threadId)?.objectId === place.objectId;
      return replay === "conflict" || !samePlace
        ? { ok: false, reason: "idempotency-conflict" }
        : { ok: true, replayed: true, channelWireId, filePath, row: replay };
    }
    // The agent takes no part in a Room others can read.
    if (channelWireId !== null && roomSharing(storage, workspaceId, channelWireId) === "shared")
      return { ok: false, reason: "room-shared" };
    const agent = storage.db
      .prepare("SELECT name FROM sync_relay_personal_agents WHERE agent_id = ?")
      .get(connection.agentId);
    const ops = linkPostOps(storage, {
      workspaceId,
      originId,
      messageId,
      threadId,
      createThread: replyTo === null,
      body,
      createdAtMs,
      place:
        "channelWireId" in place
          ? { channelWireId: place.channelWireId }
          : { linkedObjectId: place.objectId, linkedPathHint: place.filePath },
      author: {
        authorKind: "agent",
        authorDisplayName: String(agent?.name),
        authorUserId: connection.ownerUserId,
        authorAgentId: connection.agentId,
        agentConnectionId: connection.connectionId,
        ...(input.person === null ? {} : { authorOwnerDisplayName: input.person }),
      },
    });
    const addedBytes = ops.reduce((bytes, op) => bytes + Buffer.byteLength(op.payloadJson), 0);
    if (
      workspaceUsageBytes(storage, workspaceId) + addedBytes >
      storage.options.workspaceQuotaBytes
    ) {
      return { ok: false, reason: "workspace-quota" };
    }
    appendLogBatchInTransaction(storage, { workspaceId, originId, ops });
    storage.db
      .prepare(`INSERT OR IGNORE INTO sync_relay_personal_agent_threads (agent_id, workspace_id, thread_id)
      VALUES (?, ?, ?)`)
      .run(connection.agentId, workspaceId, threadId);
    storage.db
      .prepare(`UPDATE sync_relay_personal_agents SET last_action_at_ms = MAX(COALESCE(last_action_at_ms, 0), ?)
      WHERE agent_id = ?`)
      .run(createdAtMs, connection.agentId);
    const row = fetchChatMessage(storage, { workspaceId, originId, messageId });
    if (!row) throw new Error("appended personal agent post is missing");
    return { ok: true, replayed: false, channelWireId, filePath, row };
  });
}

/** Whether the agent posted in this thread of the workspace. */
export function personalAgentPostedIn(
  storage: StorageContext,
  input: {
    agentId: string;
    workspaceId: string;
    threadId: string;
  },
): boolean {
  return (
    storage.db
      .prepare(`SELECT 1 FROM sync_relay_personal_agent_threads
    WHERE agent_id = ? AND workspace_id = ? AND thread_id = ?`)
      .get(input.agentId, input.workspaceId, input.threadId) !== undefined
  );
}

export interface PersonalWaitWindow {
  /** The chat messages among the rows read, in log order. */
  messages: SyncRelayLogRow[];
  /** The last row read, or `afterSeq` when none was. */
  edgeSeq: number;
  rows: number;
  bytes: number;
}

/**
 * The rows after `afterSeq`, up to `maxRows` and `maxBytes` of payload, as a
 * wait scans them. The first row of a scan is read whatever its size, so a
 * scan always moves; `firstOfScan` says this window starts one. Only the chat
 * messages among the rows are read in full.
 */
export function readPersonalWaitWindow(
  storage: StorageContext,
  input: {
    workspaceId: string;
    afterSeq: number;
    maxRows: number;
    maxBytes: number;
    firstOfScan: boolean;
  },
): PersonalWaitWindow {
  return storage.readTx(() => {
    let rows = 0;
    let bytes = 0;
    let edgeSeq = input.afterSeq;
    const coordinates = storage.db
      .prepare(`SELECT relay_seq, octet_length(payload_json) AS payload_bytes FROM sync_relay_log
      WHERE workspace_id = ? AND relay_seq > ? ORDER BY relay_seq LIMIT ?`)
      .iterate(input.workspaceId, input.afterSeq, Math.max(0, input.maxRows));
    for (const row of coordinates) {
      const size = Number(row.payload_bytes);
      if ((rows > 0 || !input.firstOfScan) && bytes + size > input.maxBytes) break;
      rows++;
      bytes += size;
      edgeSeq = Number(row.relay_seq);
    }
    const messages =
      rows === 0
        ? []
        : storage.db
            .prepare(`SELECT * FROM sync_relay_log
      WHERE workspace_id = ? AND relay_seq > ? AND relay_seq <= ? AND op_kind = 'chat.message.append'
      ORDER BY relay_seq`)
            .all(input.workspaceId, input.afterSeq, edgeSeq)
            .map(rowToLogRow);
    return { messages, edgeSeq, rows, bytes };
  });
}
