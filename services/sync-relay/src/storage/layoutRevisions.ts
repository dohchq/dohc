import { isCanvasLayoutPath } from "../canvasPaths";
import type { BlobSource } from "../sharedLayout";
import type { SqliteDb } from "./types";

// A rename or fork preserves the file's identity and bytes. A separate
// object with the same bytes, even at the same path, has its own history.
export function recordLayout(
  db: SqliteDb,
  workspaceId: string,
  file: {
    path: unknown;
    blobSha256: unknown;
    objectId: unknown;
  },
) {
  if (
    typeof file.path !== "string" ||
    !isCanvasLayoutPath(file.path) ||
    typeof file.blobSha256 !== "string" ||
    typeof file.objectId !== "string"
  )
    return;
  db.prepare(
    "INSERT OR IGNORE INTO sync_relay_layout_revisions (workspace_id, blob_sha256, object_id) VALUES (?,?,?)",
  ).run(workspaceId, file.blobSha256, file.objectId);
}

export function recordLayoutSnapshots(db: SqliteDb, workspaceId: string, payloadJson: string) {
  const forkSnapshots: unknown = JSON.parse(payloadJson)?.forkSnapshots;
  if (Array.isArray(forkSnapshots))
    for (const file of forkSnapshots) {
      if (file && typeof file === "object") recordLayout(db, workspaceId, file);
    }
}

// Filter before the history scan and candidate limits. Otherwise repeated
// copies of an ordinary file can displace the only matching layout, or vice versa.
export function layoutSourceSql(alias: string, source?: BlobSource) {
  if (!source || source === "owner") return "";
  return ` AND ${source === "ordinary" ? "NOT " : ""}EXISTS (
    SELECT 1 FROM sync_relay_layout_revisions r WHERE r.workspace_id=${alias}.workspace_id
      AND r.blob_sha256=${alias}.blob_sha256 AND r.object_id=${alias}.object_id)`;
}

export function initializeLayoutRevisions(db: SqliteDb) {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_layout_revisions (
    workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
    blob_sha256 TEXT NOT NULL, object_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, blob_sha256, object_id)
  ) STRICT;`);
  const migration = "canvas-layout-revisions-v1";
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(migration)) return;
  for (const row of db
    .prepare(`SELECT workspace_id, path, blob_sha256, object_id FROM sync_relay_object_moments
      WHERE path IS NOT NULL AND blob_sha256 IS NOT NULL`)
    .iterate()) {
    recordLayout(db, String(row.workspace_id), {
      path: row.path,
      blobSha256: row.blob_sha256,
      objectId: row.object_id,
    });
  }
  for (const row of db
    .prepare("SELECT workspace_id, payload_json FROM sync_relay_log WHERE op_kind='version.create'")
    .iterate()) {
    recordLayoutSnapshots(db, String(row.workspace_id), String(row.payload_json));
  }
  db.prepare("INSERT INTO sync_relay_migrations (migration_id,completed_at_ms) VALUES (?,?)").run(
    migration,
    Date.now(),
  );
}
