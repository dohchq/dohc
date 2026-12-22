import { Layout } from "@dohc/workspace-contracts/canvas";
import { asRecord } from "@dohc/workspace-core";
import { decodeWorkTarget, type WorkTarget } from "@dohc/workspace-engine-client/daemon";
import type { StorageContext } from "./context";
import { channelCreateKind } from "./objectIndex";

/**
 * Each canvas folder's current layout file on main, by folder, or null past `limit` files.
 * A folder whose name only looks like a canvas's counts toward the limit and is left out.
 */
export function currentLayoutFiles(
  storage: StorageContext,
  workspaceId: string,
  epochLogFloor: number,
  limit: number,
): { id: string; path: string; blobSha256: string; byteLength: number }[] | null {
  const rows = storage.db
    .prepare(
      `SELECT f.path, f.blob_sha256, b.byte_length
         FROM sync_relay_current_files f INDEXED BY idx_sync_relay_current_files_path
         JOIN sync_relay_blobs b ON b.workspace_id = f.workspace_id AND b.sha256 = f.blob_sha256
        WHERE f.workspace_id = ? AND f.version_id = 'main' AND f.state_relay_seq > ?
          AND f.path >= 'canvas-' AND f.path < 'canvas.'
          AND f.path GLOB 'canvas-????????-????-????-????-????????????/canvas.dohc.json'
        ORDER BY f.path LIMIT ?`,
    )
    .all(workspaceId, epochLogFloor, limit + 1);
  if (rows.length > limit) return null;
  return rows.flatMap((row) => {
    const path = String(row.path),
      id = path.slice("canvas-".length, path.indexOf("/"));
    return Layout.shape.id.safeParse(id).success
      ? [{ id, path, blobSha256: String(row.blob_sha256), byteLength: Number(row.byte_length) }]
      : [];
  });
}

/** What each of the workspace's own references names. Whether that work is there or readable is the caller's to check. */
export function workTargets(
  storage: StorageContext,
  workspaceId: string,
  references: readonly string[],
): Map<string, WorkTarget> {
  const targets = new Map<string, WorkTarget>();
  for (const row of storage.db
    .prepare(
      `SELECT reference, target_json FROM sync_relay_work_references
        WHERE workspace_id = ? AND reference IN (SELECT value FROM json_each(?))`,
    )
    .all(workspaceId, JSON.stringify(references)))
    targets.set(String(row.reference), decodeWorkTarget(JSON.parse(String(row.target_json))));
  return targets;
}

/** A file on main as the link reads serve it: nothing at or under the epoch floor. */
export function currentMainFile(
  storage: StorageContext,
  workspaceId: string,
  path: string,
  epochLogFloor: number,
): { blobSha256: string; contentKind: "text" | "binary" } | null {
  const row = storage.db
    .prepare(
      `SELECT blob_sha256, content_kind FROM sync_relay_current_files
        WHERE workspace_id = ? AND version_id = 'main' AND path = ? AND state_relay_seq > ?`,
    )
    .get(workspaceId, path, epochLogFloor);
  return row
    ? {
        blobSha256: String(row.blob_sha256),
        contentKind: row.content_kind === "binary" ? "binary" : "text",
      }
    : null;
}

/** One channel's folder, lane, kind and creation time, from its earliest create. */
export function channelFolder(storage: StorageContext, workspaceId: string, channelWireId: string) {
  const row = storage.db
    .prepare(
      `SELECT payload_json FROM sync_relay_log INDEXED BY idx_sync_relay_work_reference_chat_wires
        WHERE workspace_id = ? AND op_kind = 'chat.channel.create'
          AND json_extract(payload_json, '$.wireId') = ?
        ORDER BY relay_seq LIMIT 1`,
    )
    .get(workspaceId, channelWireId);
  const record = row && asRecord(JSON.parse(String(row.payload_json)));
  if (!record) return null;
  return {
    folderPath: typeof record.folderPath === "string" ? record.folderPath : null,
    type: record.type,
    kind: channelCreateKind(record, channelWireId),
    createdAtMs: typeof record.createdAtMs === "number" ? record.createdAtMs : 0,
  };
}
