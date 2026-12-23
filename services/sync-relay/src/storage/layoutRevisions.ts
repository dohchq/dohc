import { isCanvasLayoutPath } from "../canvasPaths";
import { readsAsLayout, type BlobSource } from "../sharedLayout";
import { reusePreparedStatements } from "./preparedStatements";
import type { SqliteDb } from "./types";

/** Whether the file has been a canvas layout, wherever it is now. */
export const wasLayout = (db: SqliteDb, workspaceId: string, objectId: string) =>
  !!db
    .prepare(
      "SELECT 1 FROM sync_relay_layout_revisions WHERE workspace_id=? AND object_id=? LIMIT 1",
    )
    .get(workspaceId, objectId);

// A stored revision always has its bytes. Treat one without them as a layout.
function storedLayout(db: SqliteDb, workspaceId: string, sha256: string) {
  const content = db
    .prepare("SELECT content FROM sync_relay_blobs WHERE workspace_id=? AND sha256=?")
    .get(workspaceId, sha256)?.content;
  return !(content instanceof Uint8Array) || readsAsLayout(content);
}

// A rename or fork preserves the file's identity, so a layout stays one through
// later edits at any path, until it is rewritten as something else. A separate
// object with the same bytes, even at the same path, has its own history.
function recordLayout(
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
    typeof file.blobSha256 !== "string" ||
    typeof file.objectId !== "string"
  )
    return;
  if (
    !isCanvasLayoutPath(file.path) &&
    !(wasLayout(db, workspaceId, file.objectId) && storedLayout(db, workspaceId, file.blobSha256))
  )
    return;
  db.prepare(
    "INSERT OR IGNORE INTO sync_relay_layout_revisions (workspace_id, blob_sha256, object_id) VALUES (?,?,?)",
  ).run(workspaceId, file.blobSha256, file.objectId);
}

/** Records a change's own revision and the earlier side it names, which may have no revision of its own. */
export function recordMomentLayouts(
  db: SqliteDb,
  workspaceId: string,
  after: Parameters<typeof recordLayout>[2],
  payloadJson: string,
) {
  const payload = JSON.parse(payloadJson);
  recordLayout(db, workspaceId, {
    path: payload.payloadBeforePath,
    blobSha256: payload.payloadBeforeBlobSha256,
    objectId: payload.beforeObjectId ?? payload.objectId,
  });
  recordLayout(db, workspaceId, after);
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

export function initializeLayoutRevisions(raw: SqliteDb) {
  // These steps ask the same questions of every stored revision.
  const db = reusePreparedStatements(raw);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_layout_revisions (
    workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
    blob_sha256 TEXT NOT NULL, object_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, blob_sha256, object_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_sync_relay_layout_revisions_object
    ON sync_relay_layout_revisions(workspace_id, object_id);`);
  once(db, "canvas-layout-revisions-v1", () => recordLayoutPaths(db));
  once(db, "canvas-layout-revisions-v2", () => recordLaterRevisions(db));
}

function once(db: SqliteDb, migration: string, run: () => void) {
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(migration)) return;
  run();
  db.prepare("INSERT INTO sync_relay_migrations (migration_id,completed_at_ms) VALUES (?,?)").run(
    migration,
    Date.now(),
  );
}

function recordLayoutPaths(db: SqliteDb) {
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
  recordForkedLayouts(db);
}

// Every file that has been a layout is known by now, so one pass is enough.
function recordLaterRevisions(db: SqliteDb) {
  const changes = db.prepare(`SELECT m.path, m.blob_sha256, l.payload_json
    FROM sync_relay_object_moments m JOIN sync_relay_log l ON l.relay_seq=m.relay_seq
    WHERE m.workspace_id=? AND m.object_id=?`);
  for (const file of db
    .prepare("SELECT DISTINCT workspace_id, object_id FROM sync_relay_layout_revisions")
    .all())
    for (const row of changes.all(String(file.workspace_id), String(file.object_id)))
      recordMomentLayouts(
        db,
        String(file.workspace_id),
        { path: row.path, blobSha256: row.blob_sha256, objectId: file.object_id },
        String(row.payload_json),
      );
  recordForkedLayouts(db);
}

function recordForkedLayouts(db: SqliteDb) {
  for (const row of db
    .prepare("SELECT workspace_id, payload_json FROM sync_relay_log WHERE op_kind='version.create'")
    .iterate()) {
    recordLayoutSnapshots(db, String(row.workspace_id), String(row.payload_json));
  }
}
