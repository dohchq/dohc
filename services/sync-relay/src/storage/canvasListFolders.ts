import { canvasListFolderOf } from "../canvasPaths";
import type { SqliteDb } from "./types";

// A list folder inside a canvas folder that holds, or once held on main, a
// list's dataset.json or collection.yaml. A share of the canvas leaves these
// folders out (ADR 0023). "Once held" keeps a list moved out of the canvas
// from showing its earlier files as history.

export const CANVAS_LIST_FOLDER_INSERT_SQL = `INSERT INTO sync_relay_canvas_list_folders
  (workspace_id, folder) VALUES (?, ?) ON CONFLICT (workspace_id, folder) DO NOTHING`;

export function readCanvasListFolders(db: SqliteDb, workspaceId: string): string[] {
  return db
    .prepare("SELECT folder FROM sync_relay_canvas_list_folders WHERE workspace_id = ?")
    .all(workspaceId)
    .map((row) => String(row.folder));
}

// A condition that leaves out paths in the workspace's list folders, so a
// lookup's limit counts only files a share that leaves lists out can show.
// ASCII case folds as the share filter's does; the filter still judges each row.
export function outsideCanvasListFoldersSql(path: string, workspaceId: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM sync_relay_canvas_list_folders hidden
    WHERE hidden.workspace_id = ${workspaceId}
      AND (${path} = hidden.folder COLLATE NOCASE
        OR substr(${path}, 1, length(hidden.folder) + 1) = (hidden.folder || '/') COLLATE NOCASE)
  )`;
}

const CANVAS_LIST_FOLDERS_MIGRATION_ID = "canvas-list-folders-v1";

// A moment landing on main records its folder (storage/log.ts). The first
// start with this table records every folder main's moments already name.
export function initializeCanvasListFolderSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_canvas_list_folders (
      workspace_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      PRIMARY KEY (workspace_id, folder),
      FOREIGN KEY (workspace_id)
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE
    ) STRICT;
  `);
  if (
    db
      .prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?")
      .get(CANVAS_LIST_FOLDERS_MIGRATION_ID)
  )
    return;
  const insert = db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL);
  for (const row of db
    .prepare(
      `SELECT DISTINCT workspace_id, path FROM sync_relay_object_moments
       WHERE version_id = 'main' AND path LIKE 'canvas-%'
         AND (path LIKE '%/dataset.json' OR path LIKE '%/collection.yaml')`,
    )
    .iterate()) {
    const folder = canvasListFolderOf(String(row.path));
    if (folder) insert.run(String(row.workspace_id), folder);
  }
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    CANVAS_LIST_FOLDERS_MIGRATION_ID,
    Date.now(),
  );
}
