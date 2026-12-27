import { createRequire } from "node:module";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

/**
 * Gives each file whose moments a test wrote by hand its current file, as the relay does when it takes
 * a change. Such moments often have no log row, so this checks no foreign keys.
 */
export function seedCurrentFiles(path: string): void {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    db.exec(`BEGIN IMMEDIATE;
      DELETE FROM sync_relay_current_files AS f WHERE NOT EXISTS (
        SELECT 1 FROM sync_relay_object_moments m WHERE m.workspace_id = f.workspace_id
          AND m.version_id = f.version_id AND m.path = f.path AND m.relay_seq = f.state_relay_seq);
      INSERT OR REPLACE INTO sync_relay_current_files
        SELECT workspace_id, version_id, path, blob_sha256, content_kind, relay_seq
        FROM sync_relay_object_moments m
        WHERE path IS NOT NULL AND blob_sha256 IS NOT NULL AND content_kind IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM sync_relay_object_moments later
            WHERE later.workspace_id = m.workspace_id AND later.version_id = m.version_id
              AND later.object_id = m.object_id AND later.relay_seq > m.relay_seq)
        ORDER BY relay_seq;
      COMMIT`);
  } finally {
    db.close();
  }
}
