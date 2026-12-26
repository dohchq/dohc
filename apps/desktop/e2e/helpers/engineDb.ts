import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  parseLiveObjectBinding,
  type LiveObjectBinding,
} from "@dohc/live-session-contract/live-object-binding";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";

// `node:sqlite` reports every sqlite failure as `code: "ERR_SQLITE_ERROR"` and
// carries the real result code in `errcode`, so an absent engine.db arrives as
// SQLITE_CANTOPEN (14), not as ENOENT. ENOENT stays for a filesystem-level
// failure raised before sqlite sees the path.
const SQLITE_CANTOPEN = 14;

// Poll only on open failures. Query errors and malformed rows must reach the test.
export function withReadOnlyDb<T>(path: string, fn: (db: DatabaseSync) => T): T | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    if ((error as { errcode?: unknown } | undefined)?.errcode === SQLITE_CANTOPEN) return null;
    throw error;
  }
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// Tables and columns read by these helpers and the Versions checks.
const SCHEMA_READ_HERE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["moments", ["path", "moment_order", "payload_after_blob_sha256", "payload_after_content_kind"]],
  ["blobs", ["sha256", "text"]],
  [
    "snapshots",
    ["workspace_id", "version_id", "object_id", "path", "blob_sha256", "binary_sha256"],
  ],
  [
    "ydoc_updates",
    ["workspace_id", "version_id", "object_id", "seq", "actor_origin_id", "actor_kind"],
  ],
  ["ydoc_docs", ["workspace_id", "version_id", "object_id", "lineage_claim_status"]],
  [
    "ydoc_owner_bindings",
    [
      "workspace_id",
      "main_version_id",
      "object_id",
      "lineage_claim_id",
      "binding_json",
      "relay_database_namespace",
      "binding_revision",
      "accepted_cursor",
    ],
  ],
  ["binary_blobs", ["sha256", "bytes"]],
];

// Presence is the read gate. The engine ships one transactional migration
// (`v2-baseline` in crates/dohc-engine-storage/src/migration.rs): its DDL and
// its `engine_migrations` row commit together, so a read-only connection sees
// the names above only after the schema is complete. A store whose ledger has
// that row settled but is missing a name is a defect and throws; a store still
// short of it may be migrating and polls. An empty ledger settles nothing.
const BASELINE_MIGRATION_ID = "v2-baseline";

function schemaSettled(db: DatabaseSync): boolean {
  const ledger = db.prepare("SELECT name FROM pragma_table_info('engine_migrations')").all();
  if (ledger.length === 0) return false;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM engine_migrations
       WHERE id = ? AND completed_at IS NOT NULL`,
    )
    .get(BASELINE_MIGRATION_ID) as { n: number } | undefined;
  return Number(row?.n ?? 0) === 1;
}

// Which of the names above this store does not have.
function missingSchemaNames(db: DatabaseSync): string[] {
  const missing: string[] = [];
  for (const [table, columns] of SCHEMA_READ_HERE) {
    const present = new Set(
      db
        .prepare("SELECT name FROM pragma_table_info(?)")
        .all(table)
        .map((row) => String(row.name)),
    );
    if (present.size === 0) {
      missing.push(table);
      continue;
    }
    for (const column of columns) if (!present.has(column)) missing.push(`${table}.${column}`);
  }
  return missing;
}

export function withEngineDb<T>(rootPath: string, fn: (db: DatabaseSync) => T): T | null {
  return withReadOnlyDb(join(rootPath, ".dohc/engine/engine.db"), (db) => {
    if (missingSchemaNames(db).length === 0) return fn(db);
    if (!schemaSettled(db)) return null;
    // Every read above is its own snapshot, so the daemon can commit the rest
    // of the chain between them and leave "name absent" and "ledger finished"
    // describing two different instants. Settling is final, so re-reading the
    // names after the ledger is the whole guard: still absent now means never.
    const missing = missingSchemaNames(db);
    if (missing.length === 0) return fn(db);
    // Absent after settling is a defect, and it says which name and where the
    // ledger stopped. Returning "not ready" instead would leave the gate shut
    // forever, every helper would answer 0/[]/false, and the `toBe(0)` and
    // `toEqual([])` call sites would pass on nothing — the shape this file
    // exists to remove.
    throw new Error(
      `engine.db has no ${missing.join(", ")}, and its migration ledger has settled ` +
        `${BASELINE_MIGRATION_ID}: these e2e readers query a schema the engine no longer has.`,
    );
  });
}

export function ydocUpdateCount(rootPath: string): number {
  return (
    withEngineDb(rootPath, (db) => {
      const row = db.prepare("SELECT COUNT(*) AS n FROM ydoc_updates").get() as
        | { n: number }
        | undefined;
      return Number(row?.n ?? 0);
    }) ?? 0
  );
}

export interface OwnerEnrollment {
  binding: LiveObjectBinding;
  relayDatabaseNamespace: string;
  revision: number;
  acceptedCursor: number;
}

/** The owner's persisted row for this exact object and lineage, including an older restore fence while enrollment catches up. */
export function ownerEnrollment(
  rootPath: string,
  expected: LiveObjectBinding,
): OwnerEnrollment | null {
  return withEngineDb(rootPath, (db) => {
    const row = db
      .prepare(
        `SELECT binding_json, relay_database_namespace, binding_revision, accepted_cursor
       FROM ydoc_owner_bindings
       WHERE workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?`,
      )
      .get(
        expected.workspaceId,
        expected.mainVersionId,
        expected.objectId,
        expected.lineageClaimId,
      );
    if (!row) return null;
    if (typeof row.binding_json !== "string")
      throw new Error("Owner enrollment binding is not JSON text.");
    const binding = parseLiveObjectBinding(JSON.parse(row.binding_json));
    const relayDatabaseNamespace = parseLiveUpdateIdentifier(
      row.relay_database_namespace,
      "relayDatabaseNamespace",
    );
    const revision = row.binding_revision;
    const acceptedCursor = row.accepted_cursor;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Owner enrollment revision must be a positive safe integer.");
    }
    if (
      typeof acceptedCursor !== "number" ||
      !Number.isSafeInteger(acceptedCursor) ||
      acceptedCursor < 0
    ) {
      throw new Error("Owner enrollment cursor must be a nonnegative safe integer.");
    }
    return { binding, relayDatabaseNamespace, revision, acceptedCursor };
  });
}

// Who each journaled Y.Doc update is recorded under.
export function ydocUpdateAuthors(
  rootPath: string,
): Array<{ actorOriginId: string | null; actorKind: string | null }> {
  return (
    withEngineDb(rootPath, (db) =>
      db
        .prepare("SELECT actor_origin_id, actor_kind FROM ydoc_updates")
        .all()
        .map((row) => ({
          actorOriginId: row.actor_origin_id === null ? null : String(row.actor_origin_id),
          actorKind: row.actor_kind === null ? null : String(row.actor_kind),
        })),
    ) ?? []
  );
}

// A binary moment has no text blob. A missing blob on a text moment must fail
// the test instead of silently reducing the count of settle moments.
export function momentTextsForPath(rootPath: string, path: string): string[] {
  return (
    withEngineDb(rootPath, (db) => {
      const rows = db
        .prepare(
          `SELECT m.payload_after_blob_sha256 AS sha, b.text AS text
       FROM moments m
       LEFT JOIN blobs b ON b.sha256 = m.payload_after_blob_sha256
       WHERE m.payload_after_blob_sha256 IS NOT NULL
         AND m.payload_after_content_kind IS NOT 'binary'
         AND m.path = ?
       ORDER BY m.moment_order`,
        )
        .all(path);
      return rows.map((row) => {
        if (typeof row.text !== "string") {
          throw new Error(
            `engine moment ${path} carries text payload ${String(row.sha)}, ` +
              "but blobs holds no row for that digest: the moments->blobs join is " +
              "wrong or the store is corrupt.",
          );
        }
        return row.text;
      });
    }) ?? []
  );
}

// Does the engine still hold a HEAD for this path in the active version? A
// retirement (deleteIfTracked) removes the snapshot row, so this goes false
// the moment a reconcile pass decides the path is no longer engine-ownable.
export function textFileTrackedByEngine(rootPath: string, path: string): boolean {
  return (
    withEngineDb(rootPath, (db) => {
      // No join on active_versions: that table only gains a row once a
      // version is explicitly switched, so joining it reports "untracked"
      // for every ordinary single-version workspace.
      const row = db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE path = ?").get(path) as
        | { n: number }
        | undefined;
      return Number(row?.n ?? 0) > 0;
    }) ?? false
  );
}

// Whether the Y.Doc lineage of the file at `path` has claimed a replicated
// base ("exact"), has not ("unclaimed"), or does not exist (null).
export function ydocLineageClaimStatus(rootPath: string, path: string): string | null {
  return withEngineDb(rootPath, (db) => {
    const row = db
      .prepare(
        `SELECT d.lineage_claim_status AS status FROM ydoc_docs d JOIN snapshots s
         ON s.workspace_id=d.workspace_id AND s.version_id=d.version_id AND s.object_id=d.object_id
         WHERE s.path = ?`,
      )
      .get(path) as { status: string } | undefined;
    return row?.status ?? null;
  });
}
