import type { SqliteDb, SyncRelayStorage } from "./types";
import { authorityInteger } from "./liveDocumentAuthority";

// SQLite's data_version observes other connections. total_changes covers local
// DML, including rollbacks; schema_version covers local schema changes.
export function sqliteReadRevision(db: SqliteDb) {
  const statement = db.prepare(
    "SELECT data_version,total_changes() AS changes,(SELECT schema_version FROM pragma_schema_version) AS schema_version FROM pragma_data_version",
  );
  return () => {
    const row = statement.get()!;
    return {
      dataVersion: authorityInteger(row.data_version),
      changes: authorityInteger(row.changes),
      schemaVersion: authorityInteger(row.schema_version),
    };
  };
}

export function captureSqliteReadRevisionMatches(db: SqliteDb): () => boolean {
  const read = sqliteReadRevision(db);
  const before = read();
  return () => {
    const after = read();
    return (
      before.dataVersion === after.dataVersion &&
      before.changes === after.changes &&
      before.schemaVersion === after.schemaVersion
    );
  };
}

export function captureLiveHostRevision(storage: SyncRelayStorage): () => boolean {
  try {
    const matches = storage.captureReadRevisionMatches();
    return () => {
      try {
        return matches();
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

export function captureSqliteReadRevision(db: SqliteDb): () => void {
  const matches = captureSqliteReadRevisionMatches(db);
  return () => {
    if (!matches()) throw new Error("Relay evidence changed during validation.");
  };
}
