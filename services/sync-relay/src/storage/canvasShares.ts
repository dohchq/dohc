import { createHash } from "node:crypto";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import { relayError } from "../errors";
import type { StorageContext } from "./context";
import {
  createShareInTransaction,
  revokeShareGrantInTransaction,
  revokeShareInTransaction,
} from "./shares";
import type { SqliteDb, SyncRelayShareGrantRow, SyncRelayShareRow } from "./types";

// A canvas share (ADR 0023) is two shares for one person, linked here: a path
// grant on the canvas folder and a chat grant on the canvas's Room. Its lists
// are Collection operation grants keyed to the canvas grant, so they follow
// that grant. Each step on the canvas share moves the Room grant with it, and
// none starts from the Room grant alone.

export function initializeCanvasShareSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_canvas_shares (
      share_id TEXT PRIMARY KEY REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
      chat_share_id TEXT NOT NULL UNIQUE REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      canvas_folder TEXT NOT NULL,
      channel_wire_id TEXT NOT NULL
    ) STRICT;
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
export function createCanvasShareInTransaction(
  storage: StorageContext,
  input: { canvas: Part; room: Part; canvasFolder: string; channelWireId: string },
): boolean {
  if (!createShareInTransaction(storage, input.canvas)) return false;
  if (!createShareInTransaction(storage, input.room)) return false;
  // One arrival notice for the canvas share, not a second for its Room.
  storage.db
    .prepare("DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = ?")
    .run(input.room.grant.grantId);
  storage.db
    .prepare("INSERT INTO sync_relay_canvas_shares VALUES (?, ?, ?, ?, ?)")
    .run(
      input.canvas.share.shareId,
      input.room.share.shareId,
      input.canvas.share.workspaceId,
      input.canvasFolder,
      input.channelWireId,
    );
  return true;
}

/** The canvas share this share is, or whose Room it is. */
export function canvasShareOf(
  storage: StorageContext,
  shareId: string,
): { shareId: string; roomShareId: string; part: "canvas" | "room" } | null {
  const row = storage.db
    .prepare(
      "SELECT share_id, chat_share_id FROM sync_relay_canvas_shares WHERE share_id = ? OR chat_share_id = ?",
    )
    .get(shareId, shareId);
  if (!row) return null;
  return {
    shareId: String(row.share_id),
    roomShareId: String(row.chat_share_id),
    part: row.share_id === shareId ? "canvas" : "room",
  };
}

/** Refuses a step that starts from a canvas share's Room. */
export function refuseRoomAlone(storage: StorageContext, shareId: string): void {
  if (canvasShareOf(storage, shareId)?.part === "room")
    throw relayError("conflict", "This Room comes with a canvas share. Change the canvas share.");
}

export function retuneCanvasRoom(storage: StorageContext, shareId: string, access: ShareAccess) {
  const link = canvasShareOf(storage, shareId);
  if (link?.part !== "canvas") return;
  const room = roomAccessFor(access);
  storage.db
    .prepare(
      `UPDATE sync_relay_share_grants SET access = ?, generation = generation + 1
         WHERE share_id = ? AND status = 'active' AND access <> ?`,
    )
    .run(room, link.roomShareId, room);
}

/** Ends the Room grant once the canvas share holds no active grant. */
export function endCanvasRoom(storage: StorageContext, shareId: string, nowMs: number): void {
  const link = canvasShareOf(storage, shareId);
  if (link?.part !== "canvas" || activeGrant(storage, shareId)) return;
  revokeShareInTransaction(storage, link.roomShareId, nowMs);
}

/** After Undo, the Room grant comes back at the restored canvas grant's level. */
export function restoreCanvasRoom(storage: StorageContext, shareId: string): void {
  const link = canvasShareOf(storage, shareId);
  const canvas = link?.part === "canvas" ? activeGrant(storage, shareId) : undefined;
  if (!link || !canvas) return;
  storage.db
    .prepare(
      `UPDATE sync_relay_share_grants
         SET status = 'active', revoked_at_ms = NULL, generation = generation + 1, access = ?
         WHERE share_id = ? AND status = 'revoked'`,
    )
    .run(roomAccessFor(String(canvas.access) as ShareAccess), link.roomShareId);
}

/** A recipient leaving the canvas share leaves its Room, and its list with it. */
export function leaveCanvasRoom(
  storage: StorageContext,
  shareId: string,
  userId: string,
  nowMs: number,
): void {
  const link = canvasShareOf(storage, shareId);
  if (link?.part !== "canvas") return;
  const held = storage.db
    .prepare(
      `SELECT grant_id FROM sync_relay_share_grants
         WHERE share_id = ? AND principal_kind = 'user' AND principal_user_id = ? AND status = 'active'`,
    )
    .all(link.roomShareId, userId);
  for (const row of held)
    revokeShareGrantInTransaction(storage, {
      shareId: link.roomShareId,
      grantId: String(row.grant_id),
      revokedAtMs: nowMs,
    });
  const ended = storage.db
    .prepare(
      `SELECT MAX(revoked_at_ms) AS at FROM sync_relay_share_grants
         WHERE share_id = ? AND principal_kind = 'user' AND principal_user_id = ?`,
    )
    .get(link.roomShareId, userId);
  if (ended?.at === null || ended?.at === undefined) return;
  storage.db
    .prepare(
      `INSERT INTO sync_relay_share_departures (share_id, recipient_user_id, left_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT (share_id, recipient_user_id) DO UPDATE SET left_at_ms = excluded.left_at_ms`,
    )
    .run(link.roomShareId, userId, Math.max(Math.trunc(nowMs), Number(ended.at)));
}

/** Moves an invite's waiting list grants to the account claiming it. Runs before the claim. */
export function claimCanvasDataGrants(storage: StorageContext, email: string, userId: string) {
  const grants = storage.db
    .prepare(
      `SELECT g.grant_id, c.workspace_id FROM sync_relay_share_grants g
         JOIN sync_relay_canvas_shares c ON c.share_id = g.share_id
         WHERE g.principal_kind = 'email' AND g.principal_email = ? AND g.status = 'active'`,
    )
    .all(email);
  const hosted = storage.db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dohc_dataset_data_grants'",
    )
    .get();
  if (!grants.length || !hosted) return;
  const move = storage.db.prepare(
    "UPDATE dohc_dataset_data_grants SET principal_key = ? WHERE workspace_id = ? AND principal_key = ?",
  );
  for (const row of grants) {
    const workspaceId = String(row.workspace_id),
      grantId = String(row.grant_id);
    move.run(
      datasetPrincipalKey(workspaceId, grantId, userId),
      workspaceId,
      pendingCanvasDataKey(workspaceId, grantId),
    );
  }
}

function activeGrant(storage: StorageContext, shareId: string) {
  return storage.db
    .prepare(
      `SELECT access FROM sync_relay_share_grants
         WHERE share_id = ? AND status = 'active' AND revoked_at_ms IS NULL LIMIT 1`,
    )
    .get(shareId);
}
