import { createHash } from "node:crypto";
import {
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENT_REMOVED_BODY,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  DIRECT_PAGE_MAX,
  directAttachmentSummary,
  directMessagePreview,
  isSafeRasterImage,
  SAFE_RASTER_IMAGE_MIME_TYPES,
  type DirectAttachment,
  type DirectConversation,
  type DirectMemberPick,
  type DirectMessage,
  type DirectPerson,
} from "@dohc/security-contract/direct-messages";
import { accountIsFenced } from "./accountDeletion";
import { bindTo, type Bound, type StorageContext } from "./context";
import { recordDirectPushDeliveries } from "./pushDeliveries";
import type { SqliteDb } from "./types";
import { workspaceRoleOf } from "./workspaceMembers";

// Direct messages between workspace members.
//
// A conversation is between two accounts on this relay and belongs to no
// workspace. `people_key` is the pair, as a sorted JSON array, so two people
// have one conversation. A person reaches a conversation only through their
// `direct_people` row; a workspace membership matters only when someone picks
// a person from its member list.
//
// A block refuses the blocked person's sends to the blocker. Nothing is hidden.

/**
 * Direct messages, as `storage.directMessages`. Each change runs in a write
 * transaction of its own. A change to a conversation bumps the revision of
 * each person whose view of it changes; the routes wake their waits. Reads
 * open no write transaction.
 */
export interface DirectMessages {
  readonly resolvePick: Bound<typeof resolveDirectPick>;
  readonly findConversation: Bound<typeof findDirectConversation>;
  readonly person: Bound<typeof directPerson>;
  readonly admitAttachmentUpload: Bound<typeof admitDirectAttachmentUpload>;
  readonly stageAttachment: Bound<typeof stageDirectAttachment>;
  readonly send: Bound<typeof sendDirectMessage>;
  readonly listConversations: Bound<typeof listDirectConversations>;
  readonly readMessages: Bound<typeof readDirectMessages>;
  readonly readAttachment: Bound<typeof readDirectAttachment>;
  readonly deleteAttachment: Bound<typeof deleteDirectAttachment>;
  readonly markRead: Bound<typeof markDirectRead>;
  readonly setBlock: Bound<typeof setDirectBlock>;
  readonly revision: Bound<typeof directRevision>;
}

export function createDirectMessages(storage: StorageContext): DirectMessages {
  const bind = bindTo(storage);
  return {
    resolvePick: bind(resolveDirectPick),
    findConversation: bind(findDirectConversation),
    person: bind(directPerson),
    admitAttachmentUpload: bind(admitDirectAttachmentUpload),
    stageAttachment: bind(stageDirectAttachment),
    send: bind(sendDirectMessage),
    listConversations: bind(listDirectConversations),
    readMessages: bind(readDirectMessages),
    readAttachment: bind(readDirectAttachment),
    deleteAttachment: bind(deleteDirectAttachment),
    markRead: bind(markDirectRead),
    setBlock: bind(setDirectBlock),
    revision: bind(directRevision),
  };
}

const MARKER = "direct-messages-v1";
const MARKER_V2 = "direct-messages-v2";
const CONVERSATIONS = "sync_relay_direct_conversations";
const PEOPLE = "sync_relay_direct_people";
const MESSAGES = "sync_relay_direct_messages";
const BLOCKS = "sync_relay_direct_blocks";
const REVISIONS = "sync_relay_direct_revisions";
const USAGE = "sync_relay_direct_usage";
const ATTACHMENTS = "sync_relay_direct_attachments";
const ATTACHMENT_USAGE = "sync_relay_direct_attachment_usage";
const ATTACHMENT_RECEIPTS = "sync_relay_direct_message_attachment_receipts";
const UPLOAD_EVENTS = "sync_relay_direct_upload_events";

// Direct messages belong to no workspace, so no workspace quota bounds them.
// These bound one account instead, inside the send's transaction.
export const DIRECT_SEND_RATE_LIMIT = 30;
export const DIRECT_SEND_RATE_WINDOW_MS = 60_000;
export const DIRECT_NEW_CONVERSATION_LIMIT = 50;
export const DIRECT_NEW_CONVERSATION_WINDOW_MS = 24 * 60 * 60_000;
export const DIRECT_STORED_BYTES_LIMIT = 64 * 1024 * 1024;
/** What one message costs beyond its words: its row and index entries. */
export const DIRECT_MESSAGE_ROW_BYTES = 256;
/** Separate attachment storage cap per account, so files never lock out text DMs. */
export const DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES = 256 * 1024 * 1024;
/** How long an unattached staged upload lives before lazy expiry sweep deletes it. */
export const DIRECT_ATTACHMENT_STAGE_TTL_MS = 24 * 60 * 60_000;
export const DIRECT_ATTACHMENT_STAGED_MAX_COUNT = 20;
export const DIRECT_ATTACHMENT_STAGED_MAX_BYTES = 50 * 1024 * 1024;
export const DIRECT_ATTACHMENT_UPLOAD_RATE_LIMIT = 30;
export const DIRECT_ATTACHMENT_UPLOAD_RATE_WINDOW_MS = 60_000;
const EXPIRED_STAGE_SWEEP_BATCH = 128;

const SCHEMA = {
  [CONVERSATIONS]: `CREATE TABLE ${CONVERSATIONS} (
  conversation_id TEXT PRIMARY KEY CHECK (length(conversation_id) BETWEEN 1 AND 128),
  people_key TEXT NOT NULL UNIQUE CHECK (json_valid(people_key) AND json_type(people_key) = 'array' AND json_array_length(people_key) = 2),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
) STRICT`,
  [PEOPLE]: `CREATE TABLE ${PEOPLE} (
  conversation_id TEXT NOT NULL REFERENCES ${CONVERSATIONS}(conversation_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  read_seq INTEGER NOT NULL DEFAULT 0 CHECK (read_seq >= 0),
  PRIMARY KEY (conversation_id, user_id)
) STRICT, WITHOUT ROWID`,
  idx_sync_relay_direct_people_account: `CREATE INDEX idx_sync_relay_direct_people_account ON ${PEOPLE}(user_id)`,
  [MESSAGES]: `CREATE TABLE ${MESSAGES} (
  conversation_id TEXT NOT NULL REFERENCES ${CONVERSATIONS}(conversation_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  message_id TEXT NOT NULL CHECK (length(message_id) BETWEEN 1 AND 128),
  author_user_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  PRIMARY KEY (conversation_id, seq),
  UNIQUE (conversation_id, message_id)
) STRICT`,
  idx_sync_relay_direct_messages_author: `CREATE INDEX idx_sync_relay_direct_messages_author ON ${MESSAGES}(author_user_id, created_at_ms)`,
  // The new-conversation count reads only first messages. Through the author
  // index it would visit every message the account sent that day.
  idx_sync_relay_direct_messages_started: `CREATE INDEX idx_sync_relay_direct_messages_started ON ${MESSAGES}(author_user_id, created_at_ms) WHERE seq = 1`,
  [BLOCKS]: `CREATE TABLE ${BLOCKS} (
  blocker_user_id TEXT NOT NULL,
  blocked_user_id TEXT NOT NULL CHECK (blocked_user_id <> blocker_user_id),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  PRIMARY KEY (blocker_user_id, blocked_user_id)
) STRICT, WITHOUT ROWID`,
  [REVISIONS]: `CREATE TABLE ${REVISIONS} (
  user_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1)
) STRICT, WITHOUT ROWID`,
  [USAGE]: `CREATE TABLE ${USAGE} (
  user_id TEXT PRIMARY KEY,
  stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0)
) STRICT, WITHOUT ROWID`,
} as const;

const SCHEMA_V2 = {
  [ATTACHMENTS]: `CREATE TABLE ${ATTACHMENTS} (
  attachment_id TEXT PRIMARY KEY CHECK (length(attachment_id) BETWEEN 1 AND 128),
  uploader_user_id TEXT NOT NULL,
  conversation_id TEXT,
  message_seq INTEGER,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL CHECK (length(mime_type) BETWEEN 3 AND 127),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND ${DIRECT_ATTACHMENT_MAX_BYTES}),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  previewable INTEGER NOT NULL CHECK (previewable IN (0, 1)),
  content BLOB NOT NULL CHECK (length(content) = byte_length),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms INTEGER CHECK (expires_at_ms IS NULL OR expires_at_ms >= 0),
  CHECK (
    (conversation_id IS NULL AND message_seq IS NULL AND expires_at_ms IS NOT NULL)
    OR
    (conversation_id IS NOT NULL AND message_seq IS NOT NULL AND message_seq >= 1 AND expires_at_ms IS NULL)
  ),
  FOREIGN KEY (conversation_id, message_seq)
    REFERENCES ${MESSAGES}(conversation_id, seq) ON DELETE CASCADE
) STRICT`,
  idx_sync_relay_direct_attachments_message: `CREATE INDEX idx_sync_relay_direct_attachments_message ON ${ATTACHMENTS}(conversation_id, message_seq, position) WHERE conversation_id IS NOT NULL`,
  idx_sync_relay_direct_attachments_staged_uploader: `CREATE INDEX idx_sync_relay_direct_attachments_staged_uploader ON ${ATTACHMENTS}(uploader_user_id, created_at_ms) WHERE conversation_id IS NULL`,
  idx_sync_relay_direct_attachments_staged_expiry: `CREATE INDEX idx_sync_relay_direct_attachments_staged_expiry ON ${ATTACHMENTS}(expires_at_ms) WHERE conversation_id IS NULL`,
  [ATTACHMENT_USAGE]: `CREATE TABLE ${ATTACHMENT_USAGE} (user_id TEXT PRIMARY KEY, stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0)) STRICT, WITHOUT ROWID`,
  [ATTACHMENT_RECEIPTS]: `CREATE TABLE ${ATTACHMENT_RECEIPTS} (
  conversation_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL CHECK (message_seq >= 1),
  attachment_ids_json TEXT NOT NULL CHECK (json_valid(attachment_ids_json) AND json_type(attachment_ids_json) = 'array'),
  PRIMARY KEY (conversation_id, message_seq),
  FOREIGN KEY (conversation_id, message_seq) REFERENCES ${MESSAGES}(conversation_id, seq) ON DELETE CASCADE
) STRICT, WITHOUT ROWID`,
  [UPLOAD_EVENTS]: `CREATE TABLE ${UPLOAD_EVENTS} (
  event_id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT`,
  idx_sync_relay_direct_upload_events_user: `CREATE INDEX idx_sync_relay_direct_upload_events_user ON ${UPLOAD_EVENTS}(user_id, created_at_ms)`,
} as const;

const normalize = (sql: string) => sql.trim().replace(/\s+/gu, " ");

function assertSchema(db: SqliteDb, schema: Record<string, string>): void {
  for (const [name, sql] of Object.entries(schema)) {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name);
    if (typeof row?.sql !== "string" || normalize(row.sql) !== normalize(sql))
      throw new Error("direct message schema is missing or damaged");
  }
}

export function initializeDirectMessageSchema(db: SqliteDb): void {
  for (const [marker, schema] of [
    [MARKER, SCHEMA],
    [MARKER_V2, SCHEMA_V2],
  ] as const) {
    if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(marker)) {
      assertSchema(db, schema);
      continue;
    }
    for (const name of Object.keys(schema)) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name))
        throw new Error("unmarked direct message schema already exists");
    }
    for (const sql of Object.values(schema)) db.exec(sql);
    assertSchema(db, schema);
    db.prepare(
      "INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)",
    ).run(marker, Date.now());
  }
}

export type DirectLimitRefusal<R extends string> = {
  ok: false;
  reason: R;
  limit: number;
  used: number;
  unit: string;
};

export type DirectStageAttachmentOutcome =
  | { ok: true; attachment: DirectAttachment }
  | { ok: false; reason: "not_found" }
  | DirectLimitRefusal<"staged_limit_reached" | "attachment_limit_reached">;

export type DirectSendOutcome =
  | { ok: true; conversationId: string; seq: number; wake: string[] }
  | {
      ok: false;
      reason:
        | "not_found"
        | "blocked"
        | "message_id_taken"
        | "rate_limited"
        | "limit_reached"
        | "invalid_attachments";
    }
  | DirectLimitRefusal<"attachment_limit_reached">;

const peopleKey = (a: string, b: string) => JSON.stringify([a, b].sort());

function nameOf(storage: StorageContext, userId: string): string | null {
  const row = storage.db
    .prepare("SELECT display_name FROM sync_relay_account_names WHERE user_id = ?")
    .get(userId);
  return row ? String(row.display_name) : null;
}

function isPerson(storage: StorageContext, conversationId: string, userId: string): boolean {
  return !!storage.db
    .prepare(`SELECT 1 FROM ${PEOPLE} WHERE conversation_id = ? AND user_id = ?`)
    .get(conversationId, userId);
}

/** The other person in the pair. The pair is fixed at creation, so a deleted account keeps its place. */
function otherOf(peopleKeyJson: unknown, viewerUserId: string): string {
  const pair = JSON.parse(String(peopleKeyJson)) as [string, string];
  return pair[0] === viewerUserId ? pair[1] : pair[0];
}

function conversationOther(
  storage: StorageContext,
  conversationId: string,
  viewerUserId: string,
): string | null {
  const row = storage.db
    .prepare(`SELECT people_key FROM ${CONVERSATIONS} WHERE conversation_id = ?`)
    .get(conversationId);
  return row ? otherOf(row.people_key, viewerUserId) : null;
}

function blocks(storage: StorageContext, blocker: string, blocked: string): boolean {
  return !!storage.db
    .prepare(`SELECT 1 FROM ${BLOCKS} WHERE blocker_user_id = ? AND blocked_user_id = ?`)
    .get(blocker, blocked);
}

function bump(storage: StorageContext, userIds: readonly string[]): void {
  const statement = storage.db.prepare(`INSERT INTO ${REVISIONS} (user_id, revision) VALUES (?, 1)
    ON CONFLICT(user_id) DO UPDATE SET revision = revision + 1`);
  for (const userId of userIds) statement.run(userId);
}

function directRevision(storage: StorageContext, userId: string): number {
  const row = storage.db.prepare(`SELECT revision FROM ${REVISIONS} WHERE user_id = ?`).get(userId);
  return row ? Number(row.revision) : 0;
}

/**
 * The account behind a person picked from a member list. Null unless the
 * caller is in that workspace now and the pick is its owner or a current
 * member there other than the caller.
 */
function resolveDirectPick(
  storage: StorageContext,
  callerUserId: string,
  pick: DirectMemberPick,
): string | null {
  return storage.readTx(() => {
    if (
      accountIsFenced(storage, callerUserId) ||
      !workspaceRoleOf(storage, pick.workspaceId, callerUserId)
    )
      return null;
    const userId =
      pick.memberId === "owner"
        ? storage.db
            .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?")
            .get(pick.workspaceId)?.owner_user_id
        : storage.db
            .prepare(
              `SELECT user_id FROM sync_relay_workspace_members WHERE workspace_id = ? AND member_id = ? AND state = 'active'`,
            )
            .get(pick.workspaceId, pick.memberId)?.user_id;
    if (typeof userId !== "string" || userId === callerUserId) return null;
    const role = workspaceRoleOf(storage, pick.workspaceId, userId);
    return role && role.memberId === pick.memberId ? userId : null;
  });
}

/** The conversation the caller already has with this person, if any. */
function findDirectConversation(
  storage: StorageContext,
  callerUserId: string,
  otherUserId: string,
): string | null {
  const row = storage.db
    .prepare(`SELECT conversation_id FROM ${CONVERSATIONS} WHERE people_key = ?`)
    .get(peopleKey(callerUserId, otherUserId));
  const conversationId = row ? String(row.conversation_id) : null;
  return conversationId && isPerson(storage, conversationId, callerUserId) ? conversationId : null;
}

function directPerson(storage: StorageContext, viewerUserId: string, userId: string): DirectPerson {
  return {
    personId: userId,
    name: nameOf(storage, userId),
    blocked: blocks(storage, viewerUserId, userId),
  };
}

/**
 * Reserves one upload rate-limit slot before reading the request body. Kept
 * in its own event table so deleting staged uploads never refunds slots.
 */
function admitDirectAttachmentUpload(
  storage: StorageContext,
  callerUserId: string,
  nowMs: number,
): "ok" | "not_found" | "rate_limited" {
  return storage.tx(() => {
    if (accountIsFenced(storage, callerUserId)) return "not_found";
    const cutoff = nowMs - DIRECT_ATTACHMENT_UPLOAD_RATE_WINDOW_MS;
    storage.db
      .prepare(`DELETE FROM ${UPLOAD_EVENTS} WHERE user_id = ? AND created_at_ms <= ?`)
      .run(callerUserId, cutoff);
    const recent = Number(
      storage.db
        .prepare(
          `SELECT count(*) AS n FROM ${UPLOAD_EVENTS} WHERE user_id = ? AND created_at_ms > ?`,
        )
        .get(callerUserId, cutoff)!.n,
    );
    if (recent >= DIRECT_ATTACHMENT_UPLOAD_RATE_LIMIT) return "rate_limited";
    storage.db
      .prepare(`INSERT INTO ${UPLOAD_EVENTS} (user_id, created_at_ms) VALUES (?, ?)`)
      .run(callerUserId, nowMs);
    return "ok";
  });
}

function attachmentFromRow(row: Record<string, unknown>): DirectAttachment {
  return {
    attachmentId: String(row.attachment_id),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    byteLength: Number(row.byte_length),
    sha256: String(row.sha256),
    previewable: Number(row.previewable) === 1,
  };
}

const ATTACHMENT_COLS = "attachment_id, filename, mime_type, byte_length, sha256, previewable";

function attachmentsForMessage(
  storage: StorageContext,
  conversationId: string,
  seq: number,
): DirectAttachment[] {
  return storage.db
    .prepare(
      `SELECT ${ATTACHMENT_COLS} FROM ${ATTACHMENTS} WHERE conversation_id = ? AND message_seq = ? ORDER BY position, attachment_id`,
    )
    .all(conversationId, seq)
    .map(attachmentFromRow);
}

function attachmentUsageOf(storage: StorageContext, userId: string): number {
  return Number(
    storage.db.prepare(`SELECT stored_bytes FROM ${ATTACHMENT_USAGE} WHERE user_id = ?`).get(userId)
      ?.stored_bytes ?? 0,
  );
}

const limitHit = <R extends "staged_limit_reached" | "attachment_limit_reached">(
  reason: R,
  limit: number,
  used: number,
  unit: string,
) => ({ ok: false as const, reason, limit, used, unit });

/** Stages one uploaded file for a future direct message, sweeping expired rows and verifying raster magic bytes. */
function stageDirectAttachment(
  storage: StorageContext,
  input: {
    callerUserId: string;
    filename: string;
    mimeType: string;
    content: Uint8Array;
    nowMs: number;
    newId: () => string;
  },
): DirectStageAttachmentOutcome {
  return storage.tx((): DirectStageAttachmentOutcome => {
    const caller = input.callerUserId;
    if (accountIsFenced(storage, caller)) return { ok: false, reason: "not_found" };
    const byteLength = input.content.byteLength;
    storage.db
      .prepare(
        `DELETE FROM ${ATTACHMENTS} WHERE uploader_user_id = ? AND conversation_id IS NULL AND expires_at_ms <= ?`,
      )
      .run(caller, input.nowMs);
    storage.db
      .prepare(
        `DELETE FROM ${ATTACHMENTS} WHERE attachment_id IN (SELECT attachment_id FROM ${ATTACHMENTS} WHERE conversation_id IS NULL AND expires_at_ms <= ? LIMIT ?)`,
      )
      .run(input.nowMs, EXPIRED_STAGE_SWEEP_BATCH);
    const staged = storage.db
      .prepare(
        `SELECT count(*) AS n, coalesce(sum(byte_length), 0) AS bytes FROM ${ATTACHMENTS} WHERE uploader_user_id = ? AND conversation_id IS NULL`,
      )
      .get(caller)!;
    if (Number(staged.n) >= DIRECT_ATTACHMENT_STAGED_MAX_COUNT)
      return limitHit(
        "staged_limit_reached",
        DIRECT_ATTACHMENT_STAGED_MAX_COUNT,
        Number(staged.n) + 1,
        "pending attachments",
      );
    if (Number(staged.bytes) + byteLength > DIRECT_ATTACHMENT_STAGED_MAX_BYTES)
      return limitHit(
        "staged_limit_reached",
        DIRECT_ATTACHMENT_STAGED_MAX_BYTES,
        Number(staged.bytes) + byteLength,
        "bytes",
      );
    const stored = attachmentUsageOf(storage, caller);
    if (stored + byteLength > DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES)
      return limitHit(
        "attachment_limit_reached",
        DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES,
        stored + byteLength,
        "bytes",
      );
    const sha256 = createHash("sha256").update(input.content).digest("hex");
    const claimedRaster = SAFE_RASTER_IMAGE_MIME_TYPES.has(input.mimeType);
    const previewable = isSafeRasterImage(input.mimeType, input.content);
    const mimeType = claimedRaster && !previewable ? "application/octet-stream" : input.mimeType;
    const attachmentId = input.newId();
    storage.db
      .prepare(
        `INSERT INTO ${ATTACHMENTS} (attachment_id, uploader_user_id, conversation_id, message_seq, position, filename, mime_type, byte_length, sha256, previewable, content, created_at_ms, expires_at_ms) VALUES (?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attachmentId,
        caller,
        input.filename,
        mimeType,
        byteLength,
        sha256,
        previewable ? 1 : 0,
        input.content,
        input.nowMs,
        input.nowMs + DIRECT_ATTACHMENT_STAGE_TTL_MS,
      );
    return {
      ok: true,
      attachment: {
        attachmentId,
        filename: input.filename,
        mimeType,
        byteLength,
        sha256,
        previewable,
      },
    };
  });
}

/**
 * Stores one message and atomically binds any staged `attachmentIds`. With
 * `personId` it finds or creates the pair's conversation. A retried `messageId`
 * with the same author, body, and exact ordered `attachmentIds` answers its
 * first seq without re-checking staged state or double-charging quota.
 */
function sendDirectMessage(
  storage: StorageContext,
  input: {
    callerUserId: string;
    target: { conversationId: string } | { personId: string };
    messageId: string;
    body: string;
    attachmentIds?: readonly string[];
    nowMs: number;
    newId: () => string;
  },
): DirectSendOutcome {
  return storage.tx((): DirectSendOutcome => {
    const caller = input.callerUserId;
    if (accountIsFenced(storage, caller)) return { ok: false, reason: "not_found" };
    const attachmentIds = input.attachmentIds ?? [];
    if (
      attachmentIds.length > DIRECT_ATTACHMENTS_MAX_PER_MESSAGE ||
      new Set(attachmentIds).size !== attachmentIds.length ||
      (attachmentIds.length === 0 && input.body.trim() === "")
    )
      return { ok: false, reason: "invalid_attachments" };
    let conversationId: string | null;
    let other: string;
    if ("conversationId" in input.target) {
      conversationId = input.target.conversationId;
      const found = isPerson(storage, conversationId, caller)
        ? conversationOther(storage, conversationId, caller)
        : null;
      if (found === null) return { ok: false, reason: "not_found" };
      other = found;
    } else {
      other = input.target.personId;
      if (other === caller) return { ok: false, reason: "not_found" };
      const existing = storage.db
        .prepare(`SELECT conversation_id FROM ${CONVERSATIONS} WHERE people_key = ?`)
        .get(peopleKey(caller, other));
      conversationId = existing ? String(existing.conversation_id) : null;
      if (conversationId !== null && !isPerson(storage, conversationId, caller))
        return { ok: false, reason: "not_found" };
    }
    if (conversationId !== null) {
      const retried = storage.db
        .prepare(
          `SELECT seq, author_user_id, body FROM ${MESSAGES} WHERE conversation_id = ? AND message_id = ?`,
        )
        .get(conversationId, input.messageId);
      if (retried) {
        const receipt = storage.db
          .prepare(
            `SELECT attachment_ids_json FROM ${ATTACHMENT_RECEIPTS} WHERE conversation_id = ? AND message_seq = ?`,
          )
          .get(conversationId, Number(retried.seq));
        const committedIds = receipt ? String(receipt.attachment_ids_json) : "[]";
        return retried.author_user_id === caller &&
          retried.body === input.body &&
          committedIds === JSON.stringify(attachmentIds)
          ? { ok: true, conversationId, seq: Number(retried.seq), wake: [] }
          : { ok: false, reason: "message_id_taken" };
      }
      // A deleted account leaves its conversations.
      if (!isPerson(storage, conversationId, other)) return { ok: false, reason: "not_found" };
    }
    // An account being deleted keeps its rows until the purge, but reads nothing new.
    if (accountIsFenced(storage, other)) return { ok: false, reason: "not_found" };
    if (blocks(storage, other, caller)) return { ok: false, reason: "blocked" };
    // Every limit is checked before anything is written, so a refusal leaves no empty conversation.
    const sentSince = (windowMs: number, firstOnly: boolean) =>
      Number(
        storage.db
          .prepare(
            `SELECT count(*) AS n FROM ${MESSAGES} WHERE author_user_id = ? AND created_at_ms > ?${firstOnly ? " AND seq = 1" : ""}`,
          )
          .get(caller, input.nowMs - windowMs)!.n,
      );
    if (sentSince(DIRECT_SEND_RATE_WINDOW_MS, false) >= DIRECT_SEND_RATE_LIMIT)
      return { ok: false, reason: "rate_limited" };
    if (
      conversationId === null &&
      sentSince(DIRECT_NEW_CONVERSATION_WINDOW_MS, true) >= DIRECT_NEW_CONVERSATION_LIMIT
    )
      return { ok: false, reason: "rate_limited" };
    const bytes = Buffer.byteLength(input.body) + DIRECT_MESSAGE_ROW_BYTES;
    const stored = Number(
      storage.db.prepare(`SELECT stored_bytes FROM ${USAGE} WHERE user_id = ?`).get(caller)
        ?.stored_bytes ?? 0,
    );
    if (stored + bytes > DIRECT_STORED_BYTES_LIMIT) return { ok: false, reason: "limit_reached" };
    let attachmentBytes = 0;
    if (attachmentIds.length > 0) {
      const lookup = storage.db.prepare(
        `SELECT uploader_user_id, conversation_id, byte_length, expires_at_ms FROM ${ATTACHMENTS} WHERE attachment_id = ?`,
      );
      for (const attachmentId of attachmentIds) {
        const staged = lookup.get(attachmentId);
        if (
          !staged ||
          staged.uploader_user_id !== caller ||
          staged.conversation_id !== null ||
          Number(staged.expires_at_ms) <= input.nowMs
        )
          return { ok: false, reason: "not_found" };
        attachmentBytes += Number(staged.byte_length);
      }
      const storedAtt = attachmentUsageOf(storage, caller);
      if (storedAtt + attachmentBytes > DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES)
        return limitHit(
          "attachment_limit_reached",
          DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES,
          storedAtt + attachmentBytes,
          "bytes",
        );
    }

    if (conversationId === null) {
      conversationId = input.newId();
      storage.db
        .prepare(
          `INSERT INTO ${CONVERSATIONS} (conversation_id, people_key, created_at_ms) VALUES (?, ?, ?)`,
        )
        .run(conversationId, peopleKey(caller, other), input.nowMs);
      const person = storage.db.prepare(
        `INSERT INTO ${PEOPLE} (conversation_id, user_id) VALUES (?, ?)`,
      );
      person.run(conversationId, caller);
      person.run(conversationId, other);
    }
    const id = conversationId;
    const seq = Number(
      storage.db
        .prepare(
          `UPDATE ${CONVERSATIONS} SET last_seq = last_seq + 1 WHERE conversation_id = ? RETURNING last_seq`,
        )
        .get(id)!.last_seq,
    );
    storage.db
      .prepare(
        `INSERT INTO ${MESSAGES} (conversation_id, seq, message_id, author_user_id, body, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, seq, input.messageId, caller, input.body, input.nowMs);
    storage.db
      .prepare(
        `INSERT INTO ${USAGE} (user_id, stored_bytes) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET stored_bytes = stored_bytes + excluded.stored_bytes`,
      )
      .run(caller, bytes);
    if (attachmentIds.length > 0) {
      const bind = storage.db.prepare(
        `UPDATE ${ATTACHMENTS} SET conversation_id = ?, message_seq = ?, position = ?, expires_at_ms = NULL WHERE attachment_id = ? AND uploader_user_id = ? AND conversation_id IS NULL`,
      );
      attachmentIds.forEach((attachmentId, position) =>
        bind.run(id, seq, position, attachmentId, caller),
      );
      storage.db
        .prepare(
          `INSERT INTO ${ATTACHMENT_RECEIPTS} (conversation_id, message_seq, attachment_ids_json) VALUES (?, ?, ?)`,
        )
        .run(id, seq, JSON.stringify(attachmentIds));
      storage.db
        .prepare(
          `INSERT INTO ${ATTACHMENT_USAGE} (user_id, stored_bytes) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET stored_bytes = stored_bytes + excluded.stored_bytes`,
        )
        .run(caller, attachmentBytes);
    }
    // The sender's read mark stays: a message the other person sent just before may not have reached them.
    const wake = [caller, other];
    bump(storage, wake);
    recordDirectPushDeliveries(storage, {
      conversationId: id,
      seq,
      messageId: input.messageId,
      senderUserId: caller,
      recipientUserId: other,
      nowMs: input.nowMs,
    });
    return { ok: true, conversationId: id, seq, wake };
  });
}

/** One unread direct message for APNs push delivery, checked against current membership, block, and read mark. */
export function readDirectPushMessage(
  storage: StorageContext,
  conversationId: string,
  seq: number,
  recipientUserId: string,
): {
  conversationId: string;
  seq: number;
  messageId: string;
  authorUserId: string;
  body: string;
} | null {
  if (accountIsFenced(storage, recipientUserId)) return null;
  const member = storage.db
    .prepare(`SELECT read_seq FROM ${PEOPLE} WHERE conversation_id = ? AND user_id = ?`)
    .get(conversationId, recipientUserId);
  if (!member || Number(member.read_seq) >= seq) return null;
  const row = storage.db
    .prepare(
      `SELECT message_id, author_user_id, body FROM ${MESSAGES} WHERE conversation_id = ? AND seq = ?`,
    )
    .get(conversationId, seq);
  if (!row) return null;
  const authorUserId = String(row.author_user_id);
  if (
    authorUserId === recipientUserId ||
    accountIsFenced(storage, authorUserId) ||
    !isPerson(storage, conversationId, authorUserId) ||
    blocks(storage, recipientUserId, authorUserId)
  )
    return null;
  return {
    conversationId,
    seq,
    messageId: String(row.message_id),
    authorUserId,
    body: String(row.body),
  };
}

function messageRow(
  storage: StorageContext,
  row: Record<string, unknown>,
  preview: boolean,
  attachments: DirectAttachment[],
): DirectMessage {
  const body = String(row.body);
  const authorId = String(row.author_user_id);
  const displayBody = preview
    ? directMessagePreview({ body, attachments })
    : body.trim() !== ""
      ? body
      : directAttachmentSummary(attachments) || DIRECT_ATTACHMENT_REMOVED_BODY;
  return {
    seq: Number(row.seq),
    messageId: String(row.message_id),
    authorId,
    authorName: nameOf(storage, authorId),
    body: displayBody,
    createdAtMs: Number(row.created_at_ms),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/** The viewer's conversations, newest message first. */
function listDirectConversations(
  storage: StorageContext,
  viewerUserId: string,
): { revision: number; conversations: DirectConversation[] } {
  return storage.readTx(() => {
    if (accountIsFenced(storage, viewerUserId)) return { revision: 0, conversations: [] };
    const rows = storage.db
      .prepare(
        `SELECT c.people_key, m.*,
         (SELECT count(*) FROM ${MESSAGES} u WHERE u.conversation_id = c.conversation_id AND u.seq > p.read_seq
            AND u.author_user_id <> p.user_id) AS unread
       FROM ${PEOPLE} p
       JOIN ${CONVERSATIONS} c ON c.conversation_id = p.conversation_id
       JOIN ${MESSAGES} m ON m.conversation_id = c.conversation_id AND m.seq = c.last_seq
       WHERE p.user_id = ? ORDER BY m.created_at_ms DESC, c.conversation_id`,
      )
      .all(viewerUserId);
    const conversations = rows.map((row): DirectConversation => {
      const conversationId = String(row.conversation_id);
      return {
        conversationId,
        person: directPerson(storage, viewerUserId, otherOf(row.people_key, viewerUserId)),
        last: messageRow(
          storage,
          row,
          true,
          attachmentsForMessage(storage, conversationId, Number(row.seq)),
        ),
        unread: Number(row.unread),
      };
    });
    return { revision: directRevision(storage, viewerUserId), conversations };
  });
}

/** One page of messages, oldest first. `before` pages back through history; `after` reads what is new. */
function readDirectMessages(
  storage: StorageContext,
  viewerUserId: string,
  conversationId: string,
  page: {
    after?: number;
    before?: number;
    limit: number;
  },
): { messages: DirectMessage[]; more: boolean } | null {
  return storage.readTx(() => {
    if (accountIsFenced(storage, viewerUserId) || !isPerson(storage, conversationId, viewerUserId))
      return null;
    const limit = Math.max(1, Math.min(DIRECT_PAGE_MAX, page.limit));
    const raw =
      page.after !== undefined
        ? storage.db
            .prepare(
              `SELECT * FROM ${MESSAGES} WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
            )
            .all(conversationId, page.after, limit + 1)
        : storage.db
            .prepare(
              `SELECT * FROM ${MESSAGES} WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
            )
            .all(conversationId, page.before ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const ordered = page.after !== undefined ? raw.slice(0, limit) : raw.slice(0, limit).reverse();
    const bySeq = new Map<number, DirectAttachment[]>();
    if (ordered.length > 0) {
      for (const entry of storage.db
        .prepare(
          `SELECT message_seq, ${ATTACHMENT_COLS} FROM ${ATTACHMENTS} WHERE conversation_id = ? AND message_seq BETWEEN ? AND ? ORDER BY message_seq, position, attachment_id`,
        )
        .all(conversationId, Number(ordered[0]!.seq), Number(ordered[ordered.length - 1]!.seq))) {
        const seq = Number(entry.message_seq);
        const list = bySeq.get(seq) ?? [];
        list.push(attachmentFromRow(entry));
        bySeq.set(seq, list);
      }
    }
    return {
      messages: ordered.map((row) =>
        messageRow(storage, row, false, bySeq.get(Number(row.seq)) ?? []),
      ),
      more: raw.length > limit,
    };
  });
}

function readDirectAttachment(
  storage: StorageContext,
  viewerUserId: string,
  conversationId: string,
  attachmentId: string,
  includeContent = false,
): { attachment: DirectAttachment; content?: Uint8Array } | null {
  return storage.readTx(() => {
    if (accountIsFenced(storage, viewerUserId) || !isPerson(storage, conversationId, viewerUserId))
      return null;
    const cols = includeContent ? `${ATTACHMENT_COLS}, content` : ATTACHMENT_COLS;
    const row = storage.db
      .prepare(`SELECT ${cols} FROM ${ATTACHMENTS} WHERE attachment_id = ? AND conversation_id = ?`)
      .get(attachmentId, conversationId);
    if (!row) return null;
    const attachment = attachmentFromRow(row);
    if (!includeContent) return { attachment };
    return row.content instanceof Uint8Array && row.content.byteLength === attachment.byteLength
      ? { attachment, content: row.content }
      : null;
  });
}

/** Deletes a bound attachment (reclaiming quota and bumping both participants) or a staged upload of the caller. */
function deleteDirectAttachment(
  storage: StorageContext,
  input: { callerUserId: string; attachmentId: string; conversationId?: string },
): { ok: true; wake: string[] } | { ok: false; reason: "not_found" } {
  return storage.tx(() => {
    const { callerUserId, attachmentId, conversationId } = input;
    if (accountIsFenced(storage, callerUserId)) return { ok: false, reason: "not_found" };
    if (conversationId === undefined) {
      const removed = storage.db
        .prepare(
          `DELETE FROM ${ATTACHMENTS} WHERE attachment_id = ? AND uploader_user_id = ? AND conversation_id IS NULL`,
        )
        .run(attachmentId, callerUserId);
      return Number(removed.changes) > 0
        ? { ok: true, wake: [] }
        : { ok: false, reason: "not_found" };
    }
    if (!isPerson(storage, conversationId, callerUserId)) return { ok: false, reason: "not_found" };
    const removed = storage.db
      .prepare(
        `DELETE FROM ${ATTACHMENTS} WHERE attachment_id = ? AND conversation_id = ? AND uploader_user_id = ? RETURNING byte_length`,
      )
      .get(attachmentId, conversationId, callerUserId);
    if (!removed) return { ok: false, reason: "not_found" };
    storage.db
      .prepare(
        `UPDATE ${ATTACHMENT_USAGE} SET stored_bytes = max(0, stored_bytes - ?) WHERE user_id = ?`,
      )
      .run(Number(removed.byte_length), callerUserId);
    const other = conversationOther(storage, conversationId, callerUserId);
    const wake =
      other && isPerson(storage, conversationId, other) ? [callerUserId, other] : [callerUserId];
    bump(storage, wake);
    return { ok: true, wake };
  });
}

/** Moves the viewer's read mark forward, never back. False when the viewer is not in the conversation. */
function markDirectRead(
  storage: StorageContext,
  viewerUserId: string,
  conversationId: string,
  seq: number,
): boolean {
  return storage.tx(() => {
    if (accountIsFenced(storage, viewerUserId) || !isPerson(storage, conversationId, viewerUserId))
      return false;
    const changed = storage.db
      .prepare(`UPDATE ${PEOPLE} SET read_seq = min(?, (SELECT last_seq FROM ${CONVERSATIONS} WHERE conversation_id = ?))
      WHERE conversation_id = ? AND user_id = ? AND read_seq < ?`)
      .run(seq, conversationId, conversationId, viewerUserId, seq);
    if (Number(changed.changes) > 0) bump(storage, [viewerUserId]);
    return true;
  });
}

/** Blocks or unblocks the other person in this conversation. False when the viewer is not in it. */
function setDirectBlock(
  storage: StorageContext,
  input: { viewerUserId: string; conversationId: string; blocked: boolean; nowMs: number },
): boolean {
  return storage.tx(() => {
    const { viewerUserId, conversationId } = input;
    if (accountIsFenced(storage, viewerUserId) || !isPerson(storage, conversationId, viewerUserId))
      return false;
    const other = conversationOther(storage, conversationId, viewerUserId)!;
    if (input.blocked) {
      storage.db
        .prepare(
          `INSERT INTO ${BLOCKS} (blocker_user_id, blocked_user_id, created_at_ms) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(viewerUserId, other, input.nowMs);
    } else {
      storage.db
        .prepare(`DELETE FROM ${BLOCKS} WHERE blocker_user_id = ? AND blocked_user_id = ?`)
        .run(viewerUserId, other);
    }
    bump(storage, [viewerUserId]);
    return true;
  });
}

/** Account deletion: drops conversations nobody holds any more. Their messages and attachments go with them. */
export function dropUnheldDirectConversations(storage: StorageContext): void {
  const unheldFilter = `NOT EXISTS (SELECT 1 FROM ${PEOPLE} p WHERE p.conversation_id = ${CONVERSATIONS}.conversation_id)`;
  for (const row of storage.db
    .prepare(
      `SELECT uploader_user_id, sum(byte_length) AS bytes FROM ${ATTACHMENTS} WHERE conversation_id IN (SELECT conversation_id FROM ${CONVERSATIONS} WHERE ${unheldFilter}) GROUP BY uploader_user_id`,
    )
    .all()) {
    storage.db
      .prepare(
        `UPDATE ${ATTACHMENT_USAGE} SET stored_bytes = max(0, stored_bytes - ?) WHERE user_id = ?`,
      )
      .run(Number(row.bytes), String(row.uploader_user_id));
  }
  storage.db.prepare(`DELETE FROM ${CONVERSATIONS} WHERE ${unheldFilter}`).run();
}
