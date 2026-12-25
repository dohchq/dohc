import { createHash } from "node:crypto";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { relayError } from "../errors";
import type { StorageContext } from "./context";
import { assertRestoredPublicationLimit } from "./accountPlans";
import { nextShareDiscussionRevision } from "./discussion";
import { insertSharedCollections } from "./sharedCollections";
import { startSharing } from "./sharedComments";
import { createShareInTransaction, revokeShareInTransaction } from "./shares";
import type { SqliteDb, SyncRelayShareGrantRow, SyncRelayShareRow } from "./types";

// A canvas share (ADR 0023) is two shares for one person, linked here: a path
// grant on the canvas folder and a chat grant on the canvas's Room. Its lists
// are Collection operation grants keyed to the canvas grant, or Document
// Collections pinned to the canvas share (`sharedCollections.ts`), so they
// follow that grant. Each step on the canvas share moves the Room grant with it, and
// none starts from the Room grant alone. One person holds at most one live
// canvas share of a canvas.

export function initializeCanvasShareSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_canvas_shares (
      share_id TEXT PRIMARY KEY REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
      chat_share_id TEXT NOT NULL UNIQUE REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_canvas_apps (
      publication_id TEXT PRIMARY KEY REFERENCES sync_relay_app_publications(publication_id) ON DELETE CASCADE,
      reference TEXT NOT NULL CHECK(length(reference)=43),
      approval_id TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_canvas_apps_reference ON sync_relay_canvas_apps(reference);
  `);
}

/** The Room level that goes with a canvas level. Posting never widens the canvas files. */
export function roomAccessFor(access: ShareAccess): "read-only" | "read-write" {
  return access === "view" ? "read-only" : "read-write";
}

/**
 * Where an invited person's list grants wait until their account claims the
 * invite. `datasetPrincipalKey` makes only hex, so no caller reaches this key.
 */
export function pendingCanvasDataKey(workspaceId: string, grantId: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["dohc-canvas-share-pending-v1", workspaceId, grantId]))
    .digest("hex");
  return `~${digest.slice(1)}`;
}

type Part = { share: SyncRelayShareRow; grant: SyncRelayShareGrantRow };

// The caller owns the relay transaction, and throws on false so nothing lands.
// `email` is the address the owner named, also when it found an account.
export function createCanvasShareInTransaction(
  storage: StorageContext,
  input: { canvas: Part; room: Part; email: string | null; collections: readonly string[] },
): boolean {
  if (!createShareInTransaction(storage, input.canvas)) return false;
  refuseSecondCanvasShare(storage, input.canvas.share.shareId, {
    userId: input.canvas.grant.principalUserId,
    email: input.email,
  });
  // Before the Room's share, whose creation pauses webhooks into what is now shared.
  insertSharedCollections(storage, input.canvas.share, input.collections);
  startSharing(storage, input.canvas.grant.grantId);
  if (!createShareInTransaction(storage, input.room)) return false;
  // One arrival notice for the canvas share, not a second for its Room.
  storage.db
    .prepare("DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = ?")
    .run(input.room.grant.grantId);
  storage.db
    .prepare("INSERT INTO sync_relay_canvas_shares VALUES (?, ?, ?)")
    .run(input.canvas.share.shareId, input.room.share.shareId, input.canvas.share.workspaceId);
  return true;
}

/** The canvas share this share is, or whose Room it is. */
export function canvasShareOf(
  storage: StorageContext,
  shareId: string,
): { roomShareId: string; part: "canvas" | "room" } | null {
  const row = storage.db
    .prepare(
      "SELECT share_id, chat_share_id FROM sync_relay_canvas_shares WHERE share_id = ? OR chat_share_id = ?",
    )
    .get(shareId, shareId);
  if (!row) return null;
  return {
    roomShareId: String(row.chat_share_id),
    part: row.share_id === shareId ? "canvas" : "room",
  };
}

/** Refuses a step that starts from a canvas share's Room. */
export function refuseRoomAlone(storage: StorageContext, shareId: string): void {
  if (canvasShareOf(storage, shareId)?.part === "room")
    throw relayError("conflict", "This Room comes with a canvas share. Change the canvas share.");
}

/** Whether another canvas share of the same canvas is live for this account or address. */
function sharedElsewhere(
  storage: StorageContext,
  shareId: string,
  recipient: { userId: string | null; email: string | null },
): boolean {
  return Boolean(
    storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_shares this
           JOIN sync_relay_shares other ON other.workspace_id = this.workspace_id
             AND other.selector_json = this.selector_json AND other.share_id <> this.share_id
           JOIN sync_relay_canvas_shares c ON c.share_id = other.share_id
           JOIN sync_relay_share_grants g ON g.share_id = other.share_id AND g.status = 'active'
           WHERE this.share_id = ?
             AND (g.principal_user_id = ? OR (g.principal_kind = 'email' AND g.principal_email = ?))
           LIMIT 1`,
      )
      .get(shareId, recipient.userId, recipient.email),
  );
}

function refuseSecondCanvasShare(
  storage: StorageContext,
  shareId: string,
  recipient: { userId: string | null; email: string | null },
): void {
  if (sharedElsewhere(storage, shareId, recipient))
    throw relayError(
      "conflict",
      "This canvas is already shared with this person. Change its level instead.",
    );
}

export function retuneCanvasRoom(storage: StorageContext, shareId: string, access: ShareAccess) {
  const link = canvasShareOf(storage, shareId);
  if (link?.part !== "canvas") return;
  const room = roomAccessFor(access);
  renewCanvasApps(storage, shareId);
  const changed = storage.db
    .prepare(
      `UPDATE sync_relay_share_grants SET access = ?, generation = generation + 1
         WHERE share_id = ? AND status = 'active' AND access <> ?`,
    )
    .run(room, link.roomShareId, room);
  // Room readers and composers pick up the new level on their next look.
  if (Number(changed.changes ?? 0) > 0) nextShareDiscussionRevision(storage, link.roomShareId);
}

/** Ends the Room grant once the canvas share holds no active grant. */
export function endCanvasRoom(storage: StorageContext, shareId: string, nowMs: number): void {
  const link = canvasShareOf(storage, shareId);
  if (link?.part !== "canvas" || activeGrant(storage, shareId)) return;
  revokeShareInTransaction(storage, link.roomShareId, nowMs);
}

// Reissue the existing approval for the new level in this same transaction. The
// grant generation is also part of each launch, so old launches cannot follow.
function renewCanvasApps(storage: StorageContext, shareId: string) {
  return storage.db
    .prepare(`UPDATE sync_relay_app_publications AS p SET grant_generation=(
    SELECT generation FROM sync_relay_share_grants WHERE grant_id=p.grant_id)
    WHERE share_id=? AND active=1 AND publication_id IN (SELECT publication_id FROM sync_relay_canvas_apps)`)
    .run(shareId).changes;
}

/**
 * After Undo, the Room grant comes back at the restored canvas grant's level.
 * Nobody ends or leaves the Room alone, so it ended with that canvas grant.
 * Undo never makes a second live canvas share of one canvas for one person.
 */
export function restoreCanvasRoom(
  storage: StorageContext,
  shareId: string,
  lookedUp?: { userId: string | null; email: string | null },
): void {
  const link = canvasShareOf(storage, shareId);
  const canvas = link?.part === "canvas" ? activeGrant(storage, shareId) : undefined;
  if (!link || !canvas) return;
  if (renewCanvasApps(storage, shareId))
    assertRestoredPublicationLimit(storage, storage.getShare(shareId)!.granterUserId);
  refuseSecondCanvasShare(storage, shareId, {
    userId:
      canvas.principal_user_id === null
        ? (lookedUp?.userId ?? null)
        : String(canvas.principal_user_id),
    email:
      canvas.principal_email === null ? (lookedUp?.email ?? null) : String(canvas.principal_email),
  });
  storage.db
    .prepare(
      `UPDATE sync_relay_share_grants
         SET status = 'active', revoked_at_ms = NULL, generation = generation + 1, access = ?
         WHERE share_id = ? AND status = 'revoked'`,
    )
    .run(roomAccessFor(String(canvas.access) as ShareAccess), link.roomShareId);
}

/** The person a canvas share is for, by account or by a pending invite's email. */
export function canvasShareRecipient(storage: StorageContext, shareId: string) {
  return canvasShareOf(storage, shareId)?.part === "canvas"
    ? namedShareRecipient(storage, shareId)
    : null;
}

/** The person a share was made for, by account or by a pending invite's email. */
export function namedShareRecipient(
  storage: StorageContext,
  shareId: string,
): { userId: string | null; email: string | null } | null {
  const row = storage.db
    .prepare(
      `SELECT principal_user_id, principal_email FROM sync_relay_share_grants
         WHERE share_id = ? AND parent_grant_id IS NULL AND principal_kind IN ('user', 'email')
         ORDER BY created_at_ms, grant_id LIMIT 1`,
    )
    .get(shareId);
  if (!row) return null;
  return {
    userId: row.principal_user_id === null ? null : String(row.principal_user_id),
    email: row.principal_email === null ? null : String(row.principal_email),
  };
}

/** Whether a list grant's key belongs to a canvas share. Only the owner changes those. */
export function isCanvasDataKey(
  storage: StorageContext,
  workspaceId: string,
  principalKey: string,
): boolean {
  return storage.db
    .prepare(
      `SELECT g.grant_id, g.principal_user_id FROM sync_relay_share_grants g
         JOIN sync_relay_canvas_shares c ON c.share_id = g.share_id
         WHERE c.workspace_id = ?`,
    )
    .all(workspaceId)
    .some(
      (row) =>
        pendingCanvasDataKey(workspaceId, String(row.grant_id)) === principalKey ||
        (row.principal_user_id !== null &&
          datasetPrincipalKey(workspaceId, String(row.grant_id), String(row.principal_user_id)) ===
            principalKey),
    );
}

/**
 * Moves an invite's waiting list grants to the account claiming it. Runs
 * before the claim. An invite to a canvas the account already holds ends, so
 * the account keeps one live canvas share of it.
 */
export function claimCanvasDataGrants(
  storage: StorageContext,
  email: string,
  userId: string,
  nowMs: number,
) {
  const pairs: { shareId: string; roomShareId: string; workspaceId: string }[] = [];
  const grants = storage.db
    .prepare(
      `SELECT g.share_id, g.grant_id, c.workspace_id, c.chat_share_id FROM sync_relay_share_grants g
         JOIN sync_relay_canvas_shares c ON c.share_id = g.share_id
         WHERE g.principal_kind = 'email' AND g.principal_email = ? AND g.status = 'active'`,
    )
    .all(email);
  const hosted = storage.db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dohc_dataset_data_grants'",
    )
    .get();
  const move = hosted
    ? storage.db.prepare(
        "UPDATE dohc_dataset_data_grants SET principal_key = ? WHERE workspace_id = ? AND principal_key = ?",
      )
    : null;
  for (const row of grants) {
    const shareId = String(row.share_id),
      workspaceId = String(row.workspace_id),
      grantId = String(row.grant_id);
    if (sharedElsewhere(storage, shareId, { userId, email: null })) {
      revokeShareInTransaction(storage, shareId, nowMs);
      revokeShareInTransaction(storage, String(row.chat_share_id), nowMs);
      continue;
    }
    move?.run(
      datasetPrincipalKey(workspaceId, grantId, userId),
      workspaceId,
      pendingCanvasDataKey(workspaceId, grantId),
    );
    pairs.push({ shareId, roomShareId: String(row.chat_share_id), workspaceId });
  }
  return pairs;
}

function activeGrant(storage: StorageContext, shareId: string) {
  return storage.db
    .prepare(
      `SELECT access, principal_user_id, principal_email FROM sync_relay_share_grants
         WHERE share_id = ? AND status = 'active' AND revoked_at_ms IS NULL LIMIT 1`,
    )
    .get(shareId);
}
