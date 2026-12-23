import {
  LAST_SEEN_FUTURE_SKEW_MS,
  compactLastSeenCursor,
  mergeLastSeenCursors,
  parseWorkspaceLastSeenCursor,
  type WorkspaceLastSeenCursor,
} from "@dohc/workspace-contracts/last-seen";
import { endCopyReasonInTransaction } from "./automationWorkspaces";
import type { StorageContext } from "./context";
import type { SqliteDb } from "./types";
import { ownsWorkspace } from "./workspaceOwner";

// "Show on phone" is on for every workspace until its owner turns it off, so
// only the workspaces someone hid have a row. The owner's row hides the
// workspace on the owner's phones and ends the server copy's account reason. A
// workspace that changes owner shows on the new owner's phone until they hide it.
export function initializeAccountWorkspaceSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_phone_hidden_workspaces (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      owner_user_id TEXT NOT NULL CHECK (length(owner_user_id) BETWEEN 1 AND 256),
      PRIMARY KEY (workspace_id, owner_user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_workspace_last_seen (
      user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 256),
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      workspace_seen_at_ms INTEGER NOT NULL CHECK (workspace_seen_at_ms >= 0),
      objects_json TEXT NOT NULL CHECK (json_valid(objects_json)),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (user_id, workspace_id)
    ) STRICT;
  `);
}

export type PhoneRole = "owner";

/** One workspace the account owns, as it lists it. */
export interface AccountWorkspace {
  workspaceId: string;
  /** The name its owner's computer last sent, or null before one did. */
  name: string | null;
  /** It has a sync identity, so the server can make a copy of it. */
  canOpen: boolean;
  showOnPhone: boolean;
  role: PhoneRole;
}

const HIDDEN =
  "SELECT 1 FROM sync_relay_phone_hidden_workspaces WHERE workspace_id = ? AND owner_user_id = ?";

/** The workspaces this account owns, by workspace ID. */
export function listAccountWorkspaces(storage: StorageContext, userId: string): AccountWorkspace[] {
  return storage.readTx(() => {
    const owned = storage.db
      .prepare(
        `SELECT w.workspace_id, w.display_name, w.replication_epoch IS NOT NULL AS can_open
     FROM sync_relay_workspaces w WHERE w.owner_user_id = ?
     AND NOT EXISTS (SELECT 1 FROM sync_relay_intake_scopes i WHERE i.workspace_id = w.workspace_id) ORDER BY w.workspace_id`,
      )
      .all(userId)
      .map((row) => ({
        workspaceId: String(row.workspace_id),
        name: row.display_name === null ? null : String(row.display_name),
        canOpen: Boolean(row.can_open),
        role: "owner" as PhoneRole,
      }));
    return owned.map((row) => ({
      ...row,
      showOnPhone: showsOnPhone(storage, userId, row.workspaceId),
    }));
  });
}

/**
 * Ends the account's reason for every copy whose workspace its owner hid from
 * the phone, or whose workspace the account it was made for no longer owns.
 * Other copies keep the reason and
 * leave on their usual schedule.
 */
export function endAccountReasonsOfHiddenOrDisownedCopies(storage: StorageContext): void {
  storage.tx(() => {
    storage.db
      .prepare(
        `DELETE FROM sync_relay_automation_workspace_reasons WHERE reason = 'account' AND workspace_id IN (
         SELECT a.workspace_id FROM sync_relay_automation_workspaces a
         JOIN sync_relay_workspaces w ON w.workspace_id = a.workspace_id
         WHERE w.owner_user_id IS NOT a.owner_user_id OR EXISTS (SELECT 1 FROM sync_relay_phone_hidden_workspaces h
           WHERE h.workspace_id = a.workspace_id AND h.owner_user_id = a.owner_user_id))`,
      )
      .run();
  });
}

/** Whether this person left "Show on phone" on for the workspace. It says nothing about whether they reach it. */
export function showsOnPhone(
  storage: StorageContext,
  userId: string,
  workspaceId: string,
): boolean {
  return storage.db.prepare(HIDDEN).get(workspaceId, userId) === undefined;
}

/** "owner" for a workspace the person owns that shows on their phone, or null. */
export function phoneRole(
  storage: StorageContext,
  userId: string,
  workspaceId: string,
): PhoneRole | null {
  return ownsWorkspace(storage, workspaceId, userId) && showsOnPhone(storage, userId, workspaceId)
    ? "owner"
    : null;
}

/**
 * Sets "Show on phone" for a workspace the person owns. Turning it off ends
 * the account's reason for the server's copy, which then goes once its open
 * visits end, unless automations still keep it. Returns false, and changes
 * nothing, when the person doesn't own the workspace.
 */
export function setShowOnPhone(
  storage: StorageContext,
  input: { userId: string; workspaceId: string; showOnPhone: boolean },
): boolean {
  return storage.tx(() => {
    if (!ownsWorkspace(storage, input.workspaceId, input.userId)) return false;
    if (input.showOnPhone) {
      storage.db
        .prepare(
          "DELETE FROM sync_relay_phone_hidden_workspaces WHERE workspace_id = ? AND owner_user_id = ?",
        )
        .run(input.workspaceId, input.userId);
    } else {
      storage.db
        .prepare(
          "INSERT OR IGNORE INTO sync_relay_phone_hidden_workspaces (workspace_id, owner_user_id) VALUES (?, ?)",
        )
        .run(input.workspaceId, input.userId);
      endCopyReasonInTransaction(storage, input.workspaceId, "account");
    }
    return true;
  });
}

function readStoredLastSeenRow(
  storage: StorageContext,
  userId: string,
  workspaceId: string,
): WorkspaceLastSeenCursor | null {
  const row = storage.db
    .prepare(
      "SELECT workspace_seen_at_ms, objects_json FROM sync_relay_workspace_last_seen WHERE user_id = ? AND workspace_id = ?",
    )
    .get(userId, workspaceId);
  if (!row) return null;
  let parsedObjects: unknown = {};
  try {
    parsedObjects = JSON.parse(String(row.objects_json));
  } catch {
    parsedObjects = {};
  }
  const parsed = parseWorkspaceLastSeenCursor({
    version: 1,
    workspaceSeenAtMs: Number(row.workspace_seen_at_ms),
    objects: parsedObjects,
  });
  return parsed.ok ? parsed.cursor : compactLastSeenCursor(Number(row.workspace_seen_at_ms), []);
}

export function getWorkspaceLastSeen(
  storage: StorageContext,
  input: { userId: string; workspaceId: string },
): { found: false } | { found: true; cursor: WorkspaceLastSeenCursor | null } {
  return storage.readTx(() => {
    if (!ownsWorkspace(storage, input.workspaceId, input.userId)) return { found: false };
    return {
      found: true,
      cursor: readStoredLastSeenRow(storage, input.userId, input.workspaceId),
    };
  });
}

export function mergeWorkspaceLastSeen(
  storage: StorageContext,
  input: {
    userId: string;
    workspaceId: string;
    cursor: WorkspaceLastSeenCursor;
    nowMs: number;
  },
): WorkspaceLastSeenCursor | null {
  return storage.tx(() => {
    if (!ownsWorkspace(storage, input.workspaceId, input.userId)) return null;
    const nowMs = Math.max(0, Math.trunc(input.nowMs));
    const maxAtMs = nowMs + LAST_SEEN_FUTURE_SKEW_MS;
    const existing = readStoredLastSeenRow(storage, input.userId, input.workspaceId);
    const merged = mergeLastSeenCursors(existing, input.cursor, maxAtMs)!;
    storage.db
      .prepare(
        `INSERT INTO sync_relay_workspace_last_seen
           (user_id, workspace_id, workspace_seen_at_ms, objects_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, workspace_id) DO UPDATE SET
           workspace_seen_at_ms = excluded.workspace_seen_at_ms,
           objects_json = excluded.objects_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        input.userId,
        input.workspaceId,
        merged.workspaceSeenAtMs,
        JSON.stringify(merged.objects),
        nowMs,
      );
    return merged;
  });
}
