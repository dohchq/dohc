import { layoutSourceSql } from "./layoutRevisions";
import { asRecord, validateUserWritePath } from "@dohc/workspace-core";
import type {
  SqliteDb,
  CurrentFileStateRow,
  CurrentFileStateSnapshot,
  SyncRelayLogRow,
  SyncRelayStorage,
} from "./types";
import { LINK_REVISION_SCAN_LIMIT, SHARED_BLOB_CANDIDATE_LIMIT } from "./limits";
import { rowToLogRow } from "./rows";
import { outsideCanvasListFoldersSql } from "./canvasListFolders";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import type { StorageContext } from "./context";
import type { LargeFileChange, LargeFiles } from "./largeFiles";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { parseCollectionRecordIdentity } from "@dohc/workspace-contracts/collection-values";

const RECORD_IDENTITIES_MIGRATION_ID = "current-record-identities-v1";
const RECORD_IDENTITY_INSERT_SQL = `INSERT INTO sync_relay_current_record_ids (workspace_id, version_id, path, record_id)
  VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, version_id, path) DO UPDATE SET record_id = excluded.record_id`;

function recordIdentity(content: unknown): string | null {
  if (!(content instanceof Uint8Array)) return null;
  try {
    return parseCollectionRecordIdentity(new TextDecoder().decode(content));
  } catch {
    return null;
  }
}

function initializeRecordIdentitySchema(db: SqliteDb): void {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_current_record_ids (
    workspace_id TEXT NOT NULL, version_id TEXT NOT NULL, path TEXT NOT NULL, record_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, version_id, path),
    FOREIGN KEY (workspace_id, version_id, path) REFERENCES sync_relay_current_files(workspace_id, version_id, path) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_sync_relay_current_record_ids_id ON sync_relay_current_record_ids(workspace_id, version_id, record_id);`);
  if (
    db
      .prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?")
      .get(RECORD_IDENTITIES_MIGRATION_ID)
  )
    return;
  const insert = db.prepare(RECORD_IDENTITY_INSERT_SQL);
  for (const row of db
    .prepare(`SELECT f.workspace_id, f.version_id, f.path, substr(b.content, 1, 65536) AS frontmatter
    FROM sync_relay_current_files f JOIN sync_relay_blobs b ON b.workspace_id = f.workspace_id AND b.sha256 = f.blob_sha256
    WHERE f.content_kind = 'text'`)
    .iterate()) {
    const id = String(row.path).toLowerCase().endsWith(".md")
      ? recordIdentity(row.frontmatter)
      : null;
    if (id) insert.run(String(row.workspace_id), String(row.version_id), String(row.path), id);
  }
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    RECORD_IDENTITIES_MIGRATION_ID,
    Date.now(),
  );
}

// Skip only an exact match for the engine's leading "id: rec_…" line
// (4 bytes for "---\n", 4 for "id: ", 30 for the ID and a newline).
// A missing or stale index entry and other YAML spellings still go through
// the parser. An invalid document already leaves the index untouched.
const SKIP_INDEXED_RECORDS = `
        AND NOT EXISTS (
          SELECT 1 FROM sync_relay_current_record_ids r
          WHERE r.workspace_id=f.workspace_id AND r.version_id=f.version_id AND r.path=f.path
            AND r.record_id GLOB 'rec_*'
            AND substr(b.content, 1, 39) = CAST('---\nid: ' || r.record_id || '\n' AS BLOB)
        )`;

function recordStatements(db: SqliteDb, mode: "repair" | "backfill") {
  return {
    records:
      db.prepare(`SELECT f.path, substr(b.content, 1, 65536) AS frontmatter FROM sync_relay_current_files f
      JOIN sync_relay_blobs b ON b.workspace_id=f.workspace_id AND b.sha256=f.blob_sha256
      WHERE f.workspace_id=? AND f.version_id=? AND f.path>=? AND f.path<?
        AND instr(substr(f.path,length(?)+1),'/')=0 AND f.content_kind='text' AND lower(f.path) LIKE '%.md'
        ${mode === "backfill" ? SKIP_INDEXED_RECORDS : ""}`),
    recordId: db.prepare(RECORD_IDENTITY_INSERT_SQL),
  };
}

function indexFolderRecords(
  statements: ReturnType<typeof recordStatements>,
  workspaceId: string,
  versionId: string,
  folder: string,
  start = folder,
) {
  // "/" sorts immediately before "0", including for names starting with an emoji.
  const end = `${folder.slice(0, -1)}0`;
  for (const record of statements.records.iterate(workspaceId, versionId, start, end, folder)) {
    const id = recordIdentity(record.frontmatter);
    if (id) statements.recordId.run(workspaceId, versionId, String(record.path), id);
  }
}

function repairUnicodeRecordIdentities(db: SqliteDb): void {
  const migration = "current-record-identities-unicode-v2";
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(migration))
    return;
  // Older manifest writes stopped at U+FFFF. Only revisit the missed suffix
  // of each Collection, leaving the original migration and source files alone.
  const statements = recordStatements(db, "repair");
  const manifests = db.prepare(`SELECT workspace_id, version_id, path FROM sync_relay_current_files
    WHERE path GLOB '*/collection.yaml'`);
  for (const row of manifests.iterate()) {
    const folder = String(row.path).slice(0, -"collection.yaml".length);
    indexFolderRecords(
      statements,
      String(row.workspace_id),
      String(row.version_id),
      folder,
      `${folder}\uffff`,
    );
  }
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    migration,
    Date.now(),
  );
}

const CURRENT_FILE_KEYS_MIGRATION_ID = "current-file-collision-keys-v1";
// A new fold needs a new migration id: the fill below then keys every
// current file again.
const CURRENT_FILE_KEY_INSERT_SQL = `
  INSERT INTO sync_relay_current_file_keys (workspace_id, version_id, path, collision_key)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET collision_key = excluded.collision_key
    WHERE collision_key <> excluded.collision_key`;

// Each current file's collision key, so "does the owner have this path under
// any spelling?" is an index lookup, not a scan. A row goes with its current
// file. The first start with this table fills it from the current files.
export function initializeCurrentFileKeySchema(db: SqliteDb): void {
  initializeRecordIdentitySchema(db);
  repairUnicodeRecordIdentities(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_current_file_keys (
      workspace_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      path TEXT NOT NULL,
      collision_key TEXT NOT NULL,
      PRIMARY KEY (workspace_id, version_id, path),
      FOREIGN KEY (workspace_id, version_id, path)
        REFERENCES sync_relay_current_files(workspace_id, version_id, path) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_sync_relay_current_file_keys_key
      ON sync_relay_current_file_keys(workspace_id, version_id, collision_key);
  `);
  if (
    db
      .prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?")
      .get(CURRENT_FILE_KEYS_MIGRATION_ID)
  )
    return;
  const insert = db.prepare(CURRENT_FILE_KEY_INSERT_SQL);
  for (const row of db
    .prepare("SELECT workspace_id, version_id, path FROM sync_relay_current_files")
    .iterate()) {
    const path = String(row.path);
    insert.run(String(row.workspace_id), String(row.version_id), path, pathCollisionKey(path));
  }
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    CURRENT_FILE_KEYS_MIGRATION_ID,
    Date.now(),
  );
}

// Where a `moment.append` payload says its object is after the op: the
// destination path of a write or a rename (a rename carries the destination in
// both `path` and `payloadAfterPath`, `crates/dohc-engine-domain/src/store/delete_rename.rs`
// `rename`), or NULL for a delete.
//
// NULL is also the answer for a moment that names an object but no readable
// path. That op moved the object somewhere this table cannot state, and a
// stale row would keep serving the object's chat at a path the relay can no
// longer prove. Unknown denies.
export function objectPathFromMomentPayload(
  payloadJson: string,
): { objectId: string; path: string | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;
  const objectId = record.objectId;
  if (typeof objectId !== "string" || objectId.length === 0) return null;
  if (record.operation === "delete") return { objectId, path: null };
  for (const field of ["path", "payloadAfterPath"] as const) {
    const value = record[field];
    if (typeof value === "string" && value.length > 0) return { objectId, path: value };
  }
  return { objectId, path: null };
}

// What one `moment.append` says about its object, in the shape the
// base rewrite reads back. The three fields the read filter already trusts —
// `objectId`, the after path, the after hash — plus the moment's own id, which
// is what `head_fast_forward` compares against on the granter's engine
// (`crates/dohc-engine-sync/src/moment_apply.rs`).
//
// A delete states a null path and a null hash. A moment the relay cannot read
// this far states nothing, and an unindexed moment simply cannot be chosen as
// a base — which fails closed, because an unresolvable base opens a conflict.
export function objectMomentFromMomentPayload(
  payloadJson: string,
): ReturnType<typeof objectMomentFromMomentValue> {
  try {
    return objectMomentFromMomentValue(JSON.parse(payloadJson));
  } catch {
    return null;
  }
}

export function objectMomentFromMomentValue(parsed: unknown): {
  objectId: string;
  momentId: string;
  versionId: string;
  deleted: boolean;
  path: string | null;
  blobSha256: string | null;
  contentKind: string | null;
  byteLength: number | null;
  recordedAtMs: number;
} | null {
  const record = asRecord(parsed);
  if (!record) return null;
  const objectId = record.objectId;
  const momentId = record.momentId;
  const versionId = record.versionId;
  const recordedAtMs = record.recordedAtMs;
  if (
    typeof objectId !== "string" ||
    objectId.length === 0 ||
    typeof momentId !== "string" ||
    momentId.length === 0 ||
    typeof versionId !== "string" ||
    versionId.length === 0 ||
    typeof recordedAtMs !== "number" ||
    !Number.isSafeInteger(recordedAtMs)
  ) {
    return null;
  }
  const deleted = record.operation === "delete";
  const path = deleted
    ? null
    : (readableString(record.path) ?? readableString(record.payloadAfterPath));
  const blobSha256 = deleted ? null : readableString(record.payloadAfterBlobSha256);
  const contentKind = deleted ? null : readableString(record.payloadAfterContentKind);
  const byteLength =
    !deleted &&
    typeof record.payloadAfterByteLength === "number" &&
    Number.isSafeInteger(record.payloadAfterByteLength)
      ? record.payloadAfterByteLength
      : null;
  return {
    objectId,
    momentId,
    versionId,
    deleted,
    path,
    blobSha256,
    contentKind,
    byteLength,
    recordedAtMs,
  };
}

export function readableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export const OBJECT_MOMENT_INSERT_SQL = `
  INSERT INTO sync_relay_object_moments (
    workspace_id, object_id, relay_seq, moment_id, version_id,
    path, blob_sha256, content_kind, byte_length, recorded_at_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(workspace_id, object_id, relay_seq) DO NOTHING`;

export const VERSION_SNAPSHOT_BLOB_INSERT_SQL = `
  INSERT INTO sync_relay_version_snapshot_blobs (
    workspace_id, relay_seq, version_id, blob_sha256
  ) VALUES (?, ?, ?, ?)
  ON CONFLICT(workspace_id, relay_seq, blob_sha256) DO NOTHING`;

type CurrentFileStatements = ReturnType<typeof currentFileStatements>;

// A current file and its collision key. Removing the file removes the key.
function putCurrentFile(
  statements: CurrentFileStatements,
  row: {
    workspaceId: string;
    versionId: string;
    path: string;
    blobSha256: string;
    contentKind: string;
    relaySeq: number;
  },
): void {
  statements.put.run(
    row.workspaceId,
    row.versionId,
    row.path,
    row.blobSha256,
    row.contentKind,
    row.relaySeq,
  );
  statements.key.run(row.workspaceId, row.versionId, row.path, pathCollisionKey(row.path));
  const schemaPath = `${row.path.slice(0, row.path.lastIndexOf("/") + 1)}collection.yaml`;
  const id =
    row.contentKind === "text" &&
    row.path.toLowerCase().endsWith(".md") &&
    statements.get.get(row.workspaceId, row.versionId, schemaPath) !== undefined
      ? recordIdentity(statements.frontmatter.get(row.workspaceId, row.blobSha256)?.frontmatter)
      : null;
  if (id) statements.recordId.run(row.workspaceId, row.versionId, row.path, id);
  else statements.removeRecordId.run(row.workspaceId, row.versionId, row.path);
  if (row.path.endsWith("/collection.yaml")) {
    const folder = row.path.slice(0, -"collection.yaml".length);
    // A manifest may arrive after its records. Read their bounded prefixes
    // once on manifest changes, never on unrelated Markdown saves.
    indexFolderRecords(statements, row.workspaceId, row.versionId, folder);
  }
}

export function currentFileStatements(db: SqliteDb) {
  return {
    ...recordStatements(db, "backfill"),
    get: db.prepare(
      `SELECT blob_sha256
       FROM sync_relay_current_files
       WHERE workspace_id = ? AND version_id = ? AND path = ?`,
    ),
    put: db.prepare(
      `INSERT INTO sync_relay_current_files (
         workspace_id, version_id, path, blob_sha256, content_kind, state_relay_seq
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, version_id, path) DO UPDATE SET
         blob_sha256 = excluded.blob_sha256,
         content_kind = excluded.content_kind,
         state_relay_seq = excluded.state_relay_seq`,
    ),
    key: db.prepare(CURRENT_FILE_KEY_INSERT_SQL),
    frontmatter: db.prepare(
      "SELECT substr(content, 1, 65536) AS frontmatter FROM sync_relay_blobs WHERE workspace_id = ? AND sha256 = ?",
    ),
    removeRecordId: db.prepare(
      "DELETE FROM sync_relay_current_record_ids WHERE workspace_id = ? AND version_id = ? AND path = ?",
    ),
    remove: db.prepare(
      `DELETE FROM sync_relay_current_files
       WHERE workspace_id = ? AND version_id = ? AND path = ?`,
    ),
    // Newest first, so a file that is here is found at once.
    ofObject: db.prepare(
      `SELECT f.path, f.blob_sha256, f.content_kind, m.moment_id, m.relay_seq
       FROM sync_relay_object_moments m
       JOIN sync_relay_current_files f INDEXED BY idx_sync_relay_current_files_path
         ON f.workspace_id = m.workspace_id AND f.version_id = m.version_id
        AND f.path = m.path AND f.state_relay_seq = m.relay_seq
       WHERE m.workspace_id = ? AND m.object_id = ? AND m.version_id = ?
       ORDER BY m.relay_seq DESC LIMIT 1`,
    ),
    // Text can be listed under two names after a late edit.
    isAt: db.prepare(
      `SELECT 1
       FROM sync_relay_current_files f
       JOIN sync_relay_object_moments m
         ON m.workspace_id = f.workspace_id AND m.version_id = f.version_id
        AND m.path = f.path AND m.relay_seq = f.state_relay_seq
       WHERE f.workspace_id = ? AND f.version_id = ? AND f.path = ? AND m.object_id = ?`,
    ),
    // What is where the version began with this file, and what put it there. The
    // file can come after changes to it, and every change follows it.
    begunWith: db.prepare(
      `SELECT f.path, f.blob_sha256, f.content_kind, 0 AS relay_seq, l.relay_seq AS begun_seq, l.payload_json
       FROM sync_relay_work_reference_snapshot_objects s
       JOIN sync_relay_current_files f INDEXED BY idx_sync_relay_current_files_path
         ON f.workspace_id = s.workspace_id AND f.version_id = s.version_id AND f.path = s.path
       JOIN sync_relay_log l
         ON l.relay_seq = f.state_relay_seq AND l.op_kind = 'version.create'
       WHERE s.workspace_id = ? AND s.object_id = ? AND s.version_id = ?`,
    ),
    follows: db.prepare(
      `SELECT json_extract(l.payload_json, '$.beforeLatestMomentId') AS before,
              json_extract(l.payload_json, '$.answersMomentId') AS answers
       FROM sync_relay_object_moments m INDEXED BY idx_sync_relay_object_moments_identity
       JOIN sync_relay_log l ON l.relay_seq = m.relay_seq
       WHERE m.workspace_id = ? AND m.object_id = ? AND m.moment_id = ? AND m.version_id = ?
         AND m.relay_seq > ?`,
    ),
  };
}

function trackedPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const validation = validateUserWritePath(value);
  if (!validation.ok || validation.normalized !== value) return null;
  return classifyEngineFilePath(validation.normalized).kind === "tracked"
    ? validation.normalized
    : null;
}

function optionalPathAliasMatches(value: unknown, expected: string | null): boolean {
  if (value === null || value === undefined) return true;
  const path = trackedPath(value);
  return path !== null && expected !== null && path === expected;
}

function digest(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : null;
}

/** The file `objectId` as a version began with it, while that is still there. */
function begunWithFile(
  statements: CurrentFileStatements,
  workspaceId: string,
  objectId: string,
  versionId: string,
  largeFiles: Pick<LargeFiles, "takenSnapshots">,
): Record<string, unknown> | undefined {
  const row = statements.begunWith.get(workspaceId, objectId, versionId);
  if (!row) return undefined;
  const payload = asRecord(JSON.parse(String(row.payload_json)));
  const files = Array.isArray(payload?.forkSnapshots) ? payload.forkSnapshots : [];
  // The first file at a name is the one that is there.
  const begunWith = largeFiles
    .takenSnapshots(Number(row.begun_seq), files)
    .map(asRecord)
    .find((file) => file !== null && file.path === row.path && file.blobSha256 === row.blob_sha256);
  return begunWith?.objectId === objectId
    ? { ...row, moment_id: begunWith.latestMomentId }
    : undefined;
}

/** The file `objectId` as it is in a version now. */
function currentFileOf(
  statements: CurrentFileStatements,
  workspaceId: string,
  objectId: string,
  versionId: string,
  largeFiles: Pick<LargeFiles, "takenSnapshots">,
): Record<string, unknown> | undefined {
  return (
    statements.ofObject.get(workspaceId, objectId, versionId) ??
    begunWithFile(statements, workspaceId, objectId, versionId, largeFiles)
  );
}

/** How far back a change to a large file may start from the file that is here. */
const MAX_CHANGES_BEHIND = 64;

/**
 * Whether a change to a large file comes after the one that made the file what
 * it is here. It can follow changes that were outdated here, and the answer to
 * a question follows both files that it is about.
 */
function comesAfter(
  statements: CurrentFileStatements,
  change: {
    workspaceId: string;
    objectId: string;
    versionId: string;
    payload: Record<string, unknown>;
    here: Record<string, unknown>;
  },
): boolean {
  const { workspaceId, objectId, versionId, payload, here } = change;
  const next = [payload.beforeLatestMomentId, payload.answersMomentId];
  const seen = new Set<string>();
  while (next.length > 0 && seen.size < MAX_CHANGES_BEHIND) {
    const momentId = readableString(next.shift());
    if (!momentId || seen.has(momentId)) continue;
    if (momentId === here.moment_id) return true;
    seen.add(momentId);
    const row = statements.follows.get(
      workspaceId,
      objectId,
      momentId,
      versionId,
      Number(here.relay_seq),
    );
    if (row) next.push(row.before, row.answers);
  }
  return false;
}

/** What main took from a moment: the path a file left, and the one the moment's file is at now. */
export type TakenOnMain = { left?: string; at?: string; objectId: string | null };

/** What main took, and for large files what differs from what the change says. A refused change took nothing. */
export type AppliedChange = { taken?: TakenOnMain; large?: LargeFileChange; refused?: true };
const REFUSED: AppliedChange = { refused: true };

/**
 * The changes to files that the current files refused: the log keeps one that starts from something
 * else than the file held, or that finds its new name in use, but it changed nothing. Written with
 * the change itself, as no later state tells. A change from before this table has no row here.
 */
export function initializeRefusedChanges(db: SqliteDb): void {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_refused_changes (
    relay_seq INTEGER PRIMARY KEY REFERENCES sync_relay_log(relay_seq) ON DELETE CASCADE
  ) STRICT`);
  // Earlier servers kept them for large files only.
  const earlier = "sync_relay_large_file_outdated_ops";
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(earlier))
    db.exec(`INSERT OR IGNORE INTO sync_relay_refused_changes SELECT relay_seq FROM ${earlier};
      DROP TABLE ${earlier}`);
}

export const REFUSED_CHANGE_INSERT_SQL = "INSERT INTO sync_relay_refused_changes VALUES (?)";

/** Leaves the refused changes out of a query over a table of moments. */
export const notRefusedSql = (moments: string) =>
  `${moments}.relay_seq NOT IN (SELECT relay_seq FROM sync_relay_refused_changes)`;

/** Whether the current files refused the change at `relaySeq`. A share's reader is never told of one. */
export function refusedChange({ db }: Pick<StorageContext, "db">, relaySeq: number): boolean {
  const row = db.prepare("SELECT 1 FROM sync_relay_refused_changes WHERE relay_seq = ?");
  return row.get(relaySeq) !== undefined;
}

/**
 * Folds one op into the current files.
 *
 * For a file that was ever large, a change takes effect only when it follows
 * the one that is current here, so the file never has two names. A version takes
 * such a file it began with once.
 */
export function applyCurrentFileOp(
  statements: CurrentFileStatements,
  workspaceId: string,
  opKind: string,
  payloadJson: string,
  relaySeq: number,
  largeFiles: Pick<LargeFiles, "wasLarge" | "beginsWith" | "holdsAny" | "takenSnapshots">,
  replacesStoredFile: () => boolean = () => false,
): AppliedChange | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return;
  }
  const payload = asRecord(parsed);
  if (!payload) return;

  if (opKind === "version.create") {
    const versionId = readableString(payload.versionId);
    if (!versionId) return;
    const forkSnapshots = Array.isArray(payload.forkSnapshots) ? payload.forkSnapshots : [];
    const leftOut: number[] = [];
    for (const [ordinal, rawSnapshot] of forkSnapshots.entries()) {
      const snapshot = asRecord(rawSnapshot);
      if (!snapshot || snapshot.forkBaseOnly === true) continue;
      const path = trackedPath(snapshot.path);
      const blobSha256 = digest(snapshot.blobSha256);
      const held = path === null ? undefined : statements.get.get(workspaceId, versionId, path);
      const isFree = path !== null && blobSha256 !== null && held === undefined;
      const objectId = readableString(snapshot.objectId);
      if (objectId !== null && largeFiles.wasLarge(workspaceId, objectId)) {
        if (
          !isFree ||
          !largeFiles.beginsWith({ workspaceId, versionId, objectId, path, relaySeq })
        ) {
          leftOut.push(ordinal);
          continue;
        }
      }
      if (!isFree) {
        // The version keeps the file that has the name, so shares must not show this
        // one there. Homes without large files keep what they had.
        if (held && largeFiles.holdsAny(workspaceId)) leftOut.push(ordinal);
        continue;
      }
      putCurrentFile(statements, {
        workspaceId,
        versionId,
        path,
        blobSha256,
        contentKind: snapshot.contentKind === "binary" ? "binary" : "text",
        relaySeq,
      });
    }
    return leftOut.length > 0 ? { large: { leftOut } } : undefined;
  }

  if (opKind !== "moment.append") return;
  const versionId = readableString(payload.versionId);
  if (!versionId) return;
  const objectId = readableString(payload.objectId);
  const taken = (change: { left?: string; at?: string }): AppliedChange | undefined =>
    versionId === "main" ? { taken: { ...change, objectId } } : undefined;
  const isTracked = objectId !== null && largeFiles.wasLarge(workspaceId, objectId);
  const operation = payload.operation;
  if (operation !== "write" && operation !== "rename" && operation !== "delete") return REFUSED;
  const hasNoBefore =
    (payload.payloadBeforePath === null || payload.payloadBeforePath === undefined) &&
    (payload.payloadBeforeBlobSha256 === null || payload.payloadBeforeBlobSha256 === undefined);
  const beforePath = trackedPath(payload.payloadBeforePath);
  const beforeBlobSha256 = digest(payload.payloadBeforeBlobSha256);
  const before =
    beforePath && beforeBlobSha256 ? { path: beforePath, blobSha256: beforeBlobSha256 } : null;
  if (!hasNoBefore && !before) return REFUSED;
  if (!optionalPathAliasMatches(payload.beforePath, before?.path ?? null)) return REFUSED;

  if (isTracked) {
    // No computer can take a change without these, and none could be found again.
    if (!objectMomentFromMomentValue(payload)) return REFUSED;
    const here = currentFileOf(statements, workspaceId, objectId, versionId, largeFiles);
    // Another file at the name it starts from is not the file it is about.
    const startsAtAnother =
      before &&
      before.path !== here?.path &&
      statements.get.get(workspaceId, versionId, before.path) &&
      !statements.isAt.get(workspaceId, versionId, before.path, objectId) &&
      begunWithFile(statements, workspaceId, objectId, versionId, largeFiles)?.path !== before.path;
    if (!here && startsAtAnother) return REFUSED;
    // Text is never large, also where another version has the file large, so it
    // goes by the rules for any note.
    const isText = here?.content_kind === "text" && payload.payloadAfterContentKind === "text";
    const differs = here && (before?.path !== here.path || before?.blobSha256 !== here.blob_sha256);
    // A note never follows a change that was refused here, unless it is an answer.
    const isNote =
      isText && payload.payloadBeforeContentKind !== "binary" && !payload.answersMomentId;
    const follows =
      differs &&
      !isNote &&
      comesAfter(statements, { workspaceId, objectId, versionId, payload, here });
    if (differs && !follows && (!isText || startsAtAnother)) return REFUSED;
    if (here && follows) {
      const replaced = { path: String(here.path), sha256: String(here.blob_sha256) };
      const to = operation === "delete" ? null : trackedPath(payload.payloadAfterPath);
      const blobSha256 = digest(payload.payloadAfterBlobSha256);
      if (operation !== "delete") {
        if (!to || !blobSha256 || !optionalPathAliasMatches(payload.path, to)) return REFUSED;
        if (to !== replaced.path && statements.get.get(workspaceId, versionId, to)) return REFUSED;
      }
      statements.remove.run(workspaceId, versionId, replaced.path);
      if (to && blobSha256)
        putCurrentFile(statements, {
          workspaceId,
          versionId,
          path: to,
          blobSha256,
          contentKind: payload.payloadAfterContentKind === "binary" ? "binary" : "text",
          relaySeq,
        });
      return { ...taken({ left: replaced.path, at: to ?? undefined }), large: replaced };
    }
  }

  if (operation === "delete") {
    if (!before) return REFUSED;
    if (
      !optionalPathAliasMatches(payload.path, before.path) ||
      !optionalPathAliasMatches(payload.payloadAfterPath, before.path)
    ) {
      return REFUSED;
    }
    const current = statements.get.get(workspaceId, versionId, before.path);
    if (current?.blob_sha256 !== before.blobSha256) return REFUSED;
    statements.remove.run(workspaceId, versionId, before.path);
    return taken({ left: before.path });
  }

  // A name dohc keeps no file under, such as .env, is refused too. No computer takes such a change either.
  const afterPath = trackedPath(payload.payloadAfterPath);
  const afterBlobSha256 = digest(payload.payloadAfterBlobSha256);
  if (!afterPath || !afterBlobSha256) return REFUSED;
  if (!optionalPathAliasMatches(payload.path, afterPath)) return REFUSED;
  if (before && before.path !== afterPath && operation !== "rename") return REFUSED;
  let left: string | undefined;
  if (!before) {
    if (statements.get.get(workspaceId, versionId, afterPath) !== undefined) return REFUSED;
  } else {
    const current = statements.get.get(workspaceId, versionId, before.path);
    if (current !== undefined) {
      if (
        current.blob_sha256 !== before.blobSha256 &&
        !(
          operation === "write" &&
          versionId === "main" &&
          before.path === afterPath &&
          payload.payloadAfterContentKind !== "binary" &&
          replacesStoredFile()
        )
      )
        return REFUSED;
      if (
        before.path !== afterPath &&
        statements.get.get(workspaceId, versionId, afterPath) !== undefined
      ) {
        return REFUSED;
      }
      if (before.path !== afterPath) {
        statements.remove.run(workspaceId, versionId, before.path);
        left = before.path;
      }
    } else if (statements.get.get(workspaceId, versionId, afterPath) !== undefined) {
      return REFUSED;
    }
  }
  putCurrentFile(statements, {
    workspaceId,
    versionId,
    path: afterPath,
    blobSha256: afterBlobSha256,
    contentKind: payload.payloadAfterContentKind === "binary" ? "binary" : "text",
    relaySeq,
  });
  return taken({ left, at: afterPath });
}

function currentFileSelectorClause(
  selectorPaths: readonly string[],
  column = "path",
): {
  sql: string;
  params: string[];
} {
  if (selectorPaths.length === 0) return { sql: "", params: [] };
  const params: string[] = [];
  const ranges = selectorPaths.map((root) => {
    const descendantPrefix = `${root}/`;
    // Normalized roots never end in slash. Under SQLite binary collation,
    // replacing the descendant slash (0x2f) with `0` (0x30) is the exact
    // exclusive upper bound, including descendants that start with a
    // supplementary Unicode code point.
    params.push(root, descendantPrefix, `${root}0`);
    return `(${column} = ? OR (${column} >= ? AND ${column} < ?))`;
  });
  return { sql: ` AND (${ranges.join(" OR ")})`, params };
}

export function currentFileStateQuery(
  selectorPaths: readonly string[],
  pastCursor = false,
): {
  sql: string;
  selectorParams: string[];
} {
  const selector = currentFileSelectorClause(selectorPaths);
  const files = `SELECT path, blob_sha256, content_kind
       FROM sync_relay_current_files INDEXED BY idx_sync_relay_current_files_path
       WHERE workspace_id = ? AND version_id = ?
         AND state_relay_seq > ? AND state_relay_seq <= ?`;
  // Without statistics SQLite can walk the whole version for the OR. A single
  // root and its descendants are disjoint, so seek each separately, skipping
  // siblings like x-old between x and x/. Keep the cursor seek on later pages.
  const selected =
    selectorPaths.length === 1 && !pastCursor
      ? `WITH files AS NOT MATERIALIZED (${files})
         SELECT * FROM files WHERE path = ?
         UNION ALL
         SELECT * FROM files WHERE path >= ? AND path < ?`
      : `${files}${selector.sql}${pastCursor ? " AND path > ?" : ""}`;
  return { sql: `${selected} ORDER BY path LIMIT ?`, selectorParams: selector.params };
}

const BLOB_BYTE_LENGTH_PAGE = 16;

export function currentFileBlobByteLengthQuery(
  selectorPaths: readonly string[],
  pastCursor = false,
): {
  sql: string;
  selectorParams: string[];
} {
  const selector = currentFileSelectorClause(selectorPaths);
  const after = pastCursor ? " AND sync_relay_current_files.path > ?" : "";
  return {
    sql: `SELECT sync_relay_current_files.path, CAST(blob.byte_length AS TEXT) AS byte_length
       FROM sync_relay_current_files INDEXED BY idx_sync_relay_current_files_blob
       JOIN sync_relay_blobs AS blob
         ON blob.workspace_id = sync_relay_current_files.workspace_id
        AND blob.sha256 = sync_relay_current_files.blob_sha256
       WHERE sync_relay_current_files.workspace_id = ?
         AND sync_relay_current_files.version_id = ?
         AND sync_relay_current_files.blob_sha256 = ?
         AND sync_relay_current_files.state_relay_seq > ?${selector.sql}${after}
       -- A share link reads one page, so its cost and timing stay the same however
       -- many hidden folder markers share these bytes. A member's agent pages on.
       ORDER BY sync_relay_current_files.path
       LIMIT ${BLOB_BYTE_LENGTH_PAGE}`,
    selectorParams: selector.params,
  };
}

// The log rows that produced `sha256` for objects still in the share, newest
// first: per object, its latest moment with this content above the epoch floor
// at a selected path, kept only when the object's latest moment in the version
// is the current file at a selected path. The scan keeps at most
// LINK_REVISION_SCAN_LIMIT moments with this content and source kind. It can
// pass other kinds on the way. Check membership before capping the result.
export function listLinkRevisionLogRows(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    selectorPaths: readonly string[];
    sha256: string;
    epochLogFloor: number;
    source?: import("../sharedLayout").BlobSource;
    // Leave list folders out before the limit, for a share that leaves them out.
    outsideCanvasLists?: true;
  },
): SyncRelayLogRow[] {
  const outsideLists = input.outsideCanvasLists
    ? ` AND ${outsideCanvasListFoldersSql("current_file.path", "current_file.workspace_id")}`
    : "";
  const revisionSelector = currentFileSelectorClause(input.selectorPaths, "scanned.path");
  const currentSelector = currentFileSelectorClause(input.selectorPaths, "current_file.path");
  const latest = (column: "path" | "relay_seq") =>
    `(SELECT latest.${column}
        FROM sync_relay_object_moments AS latest
          INDEXED BY idx_sync_relay_object_moments_latest
        WHERE latest.workspace_id = ? AND latest.version_id = ?
          AND latest.object_id = revisions.object_id
          AND ${notRefusedSql("latest")}
        ORDER BY latest.relay_seq DESC
        LIMIT 1)`;
  return storage.db
    .prepare(
      `WITH scanned AS MATERIALIZED (
           SELECT object_id, relay_seq, path
           FROM sync_relay_object_moments AS m
             INDEXED BY idx_sync_relay_object_moments_blob_lookup
           WHERE workspace_id = ? AND version_id = ? AND blob_sha256 = ?
             AND ${notRefusedSql("m")}
           ${layoutSourceSql("m", input.source)}
           LIMIT ?
         ),
         revisions AS (
           SELECT scanned.object_id, MAX(scanned.relay_seq) AS relay_seq
           FROM scanned
           WHERE scanned.relay_seq > ?${revisionSelector.sql}
           GROUP BY scanned.object_id
         ),
         placed AS MATERIALIZED (
           SELECT revisions.relay_seq,
                  ${latest("path")} AS latest_path,
                  ${latest("relay_seq")} AS latest_relay_seq
           FROM revisions
         )
         SELECT l.workspace_id, l.origin_id, l.origin_seq, l.op_kind,
                l.payload_json, l.recorded_at_ms, l.relay_seq, l.admitted_author_snapshot_json
         FROM placed
         JOIN sync_relay_current_files AS current_file
           ON current_file.workspace_id = ?
          AND current_file.version_id = ?
          AND current_file.path = placed.latest_path
          AND current_file.state_relay_seq = placed.latest_relay_seq
         JOIN sync_relay_log l ON l.relay_seq = placed.relay_seq
         WHERE current_file.state_relay_seq > ?${currentSelector.sql}${outsideLists}
         ORDER BY placed.relay_seq DESC
         LIMIT ?`,
    )
    .all(
      input.workspaceId,
      input.versionId,
      input.sha256,
      LINK_REVISION_SCAN_LIMIT,
      input.epochLogFloor,
      ...revisionSelector.params,
      input.workspaceId,
      input.versionId,
      input.workspaceId,
      input.versionId,
      input.workspaceId,
      input.versionId,
      input.epochLogFloor,
      ...currentSelector.params,
      SHARED_BLOB_CANDIDATE_LIMIT,
    )
    .map(rowToLogRow);
}

// The bytes of `sha256` when the object is in the share now: its latest moment
// in this version is the current file at a selected path, set above the epoch
// floor. A delete, a move out of the selector, or another object taking the
// path leaves no answer.
export function currentObjectBlobByteLength(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    selectorPaths: readonly string[];
    objectId: string;
    sha256: string;
    epochLogFloor: number;
  },
): number | null {
  const selector = currentFileSelectorClause(input.selectorPaths);
  const latest = (column: "path" | "relay_seq") =>
    `(SELECT latest.${column}
        FROM sync_relay_object_moments AS latest
          INDEXED BY idx_sync_relay_object_moments_latest
        WHERE latest.workspace_id = ? AND latest.version_id = ? AND latest.object_id = ?
          AND ${notRefusedSql("latest")}
        ORDER BY latest.relay_seq DESC
        LIMIT 1)`;
  const row = storage.db
    .prepare(
      `SELECT CAST(blob.byte_length AS TEXT) AS byte_length
         FROM sync_relay_current_files
         JOIN sync_relay_blobs AS blob
           ON blob.workspace_id = sync_relay_current_files.workspace_id
          AND blob.sha256 = ?
         WHERE sync_relay_current_files.workspace_id = ?
           AND sync_relay_current_files.version_id = ?
           AND sync_relay_current_files.path = ${latest("path")}
           AND sync_relay_current_files.state_relay_seq = ${latest("relay_seq")}
           AND sync_relay_current_files.state_relay_seq > ?${selector.sql}
         LIMIT 1`,
    )
    .get(
      input.sha256,
      input.workspaceId,
      input.versionId,
      input.workspaceId,
      input.versionId,
      input.objectId,
      input.workspaceId,
      input.versionId,
      input.objectId,
      input.epochLogFloor,
      ...selector.params,
    );
  return row && typeof row.byte_length === "string" ? Number(row.byte_length) : null;
}

// The paths of the object's moments in this version after `afterRelaySeq`,
// newest first, at most `limit` of them. A delete answers null.
export function laterObjectMomentPaths(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    objectId: string;
    afterRelaySeq: number;
    limit: number;
  },
): Array<string | null> {
  return storage.db
    .prepare(
      `SELECT later.path
         FROM sync_relay_object_moments AS later
           INDEXED BY idx_sync_relay_object_moments_latest
         WHERE later.workspace_id = ? AND later.version_id = ? AND later.object_id = ?
           AND later.relay_seq > ? AND ${notRefusedSql("later")}
         ORDER BY later.relay_seq DESC
         LIMIT ?`,
    )
    .all(input.workspaceId, input.versionId, input.objectId, input.afterRelaySeq, input.limit)
    .map((row) => (typeof row.path === "string" ? row.path : null));
}

// Where main has each object: written only when the relay's files take a change to it. The guard
// keeps an out-of-order writer from moving a file back to a place it left.
export const OBJECT_PATH_UPSERT_SQL = `
  INSERT INTO sync_relay_object_paths (workspace_id, object_id, path, relay_seq)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(workspace_id, object_id) DO UPDATE
    SET path = excluded.path, relay_seq = excluded.relay_seq
    WHERE excluded.relay_seq > sync_relay_object_paths.relay_seq`;
// A file main has seen, for the lists of a home's files. It has no place until main takes a change.
export const OBJECT_SEEN_SQL = `
  INSERT INTO sync_relay_object_paths (workspace_id, object_id, path, relay_seq)
  VALUES (?, ?, NULL, 0) ON CONFLICT DO NOTHING`;
// Main holds one file at a path, or none, so whatever else had its place there gives it up.
export const OBJECT_PATH_LEFT_SQL =
  "UPDATE sync_relay_object_paths SET path = NULL WHERE workspace_id = ? AND path = ? AND object_id IS NOT ?";

const OBJECT_PLACES_MIGRATION_ID = "object-places-from-main-v1";
/**
 * Once: earlier servers also wrote other versions' paths and changes main didn't take. A file whose newest
 * change on main isn't a current file may have left, so it has no place until main takes its next one.
 */
export function rebuildObjectPlaces(db: SqliteDb): void {
  const done = db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?");
  if (done.get(OBJECT_PLACES_MIGRATION_ID)) return;
  db.exec(`UPDATE sync_relay_object_paths SET path = NULL;
    INSERT INTO sync_relay_object_paths (workspace_id, object_id, path, relay_seq)
      SELECT f.workspace_id, m.object_id, f.path, f.state_relay_seq
      FROM sync_relay_current_files f CROSS JOIN sync_relay_object_moments m
        INDEXED BY idx_sync_relay_object_moments_path ON m.workspace_id = f.workspace_id
          AND m.version_id = f.version_id AND m.path = f.path AND m.relay_seq = f.state_relay_seq
      WHERE f.version_id = 'main' AND NOT EXISTS (
        SELECT 1 FROM sync_relay_object_moments newer INDEXED BY idx_sync_relay_object_moments_latest
        WHERE newer.workspace_id = m.workspace_id AND newer.version_id = 'main'
          AND newer.object_id = m.object_id AND newer.relay_seq > m.relay_seq)
      ON CONFLICT(workspace_id, object_id) DO UPDATE
        SET path = excluded.path, relay_seq = excluded.relay_seq;`);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    OBJECT_PLACES_MIGRATION_ID,
    Date.now(),
  );
}

export function readCurrentFileState(
  storage: StorageContext,
  input: Parameters<SyncRelayStorage["readCurrentFileState"]>[0],
): CurrentFileStateSnapshot {
  if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
    throw new Error("current file limit must be a positive safe integer");
  }
  return storage.readShareTx(() => {
    const workspace = storage.db
      .prepare(
        `SELECT COALESCE(epoch_log_floor, 0) AS epoch_log_floor
           FROM sync_relay_workspaces
           WHERE workspace_id = ?`,
      )
      .get(input.workspaceId);
    const cursor = storage.db
      .prepare(
        `SELECT relay_seq
           FROM sync_relay_log INDEXED BY idx_sync_relay_log_page
           WHERE workspace_id = ?
           ORDER BY relay_seq DESC
           LIMIT 1`,
      )
      .get(input.workspaceId);
    const epochLogFloor = Number(workspace?.epoch_log_floor ?? 0);
    const nextCursor = Number(cursor?.relay_seq ?? 0);
    const files: CurrentFileStateSnapshot["files"] = [];
    let tooMany = false;
    for (let afterPath: string | undefined; ;) {
      const query = currentFileStateQuery(input.selectorPaths, afterPath !== undefined);
      const rows = storage.db
        .prepare(query.sql)
        .all(
          input.workspaceId,
          input.versionId,
          epochLogFloor,
          nextCursor,
          ...query.selectorParams,
          ...(afterPath === undefined ? [] : [afterPath]),
          input.limit + 1,
        );
      for (const row of rows) {
        const contentKind = row.content_kind === "binary" ? "binary" : "text";
        if (input.visible && !input.visible(String(row.path), String(row.blob_sha256), contentKind))
          continue;
        if (files.length === input.limit) {
          tooMany = true;
          break;
        }
        files.push({
          path: String(row.path),
          blobSha256: String(row.blob_sha256),
          contentKind,
        });
      }
      if (tooMany || !input.visible || rows.length <= input.limit) break;
      afterPath = String(rows.at(-1)!.path);
    }
    return { files, nextCursor, epochLogFloor, tooMany };
  });
}

export function currentFileBlobByteLength(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    selectorPaths: readonly string[];
    sha256: string;
    epochLogFloor: number;
    /** Admits the bytes only through a file at a path this passes. */
    visible?: (path: string) => boolean;
    /**
     * Pages past every file `visible` refuses, for a reach that hides whole
     * folders. Without it the search reads one page.
     */
    pastHidden?: true;
  },
): number | null {
  for (let afterPath: string | undefined; ;) {
    const query = currentFileBlobByteLengthQuery(input.selectorPaths, afterPath !== undefined);
    const rows = storage.db
      .prepare(query.sql)
      .all(
        input.workspaceId,
        input.versionId,
        input.sha256,
        input.epochLogFloor,
        ...query.selectorParams,
        ...(afterPath === undefined ? [] : [afterPath]),
      );
    const row = rows.find((candidate) => !input.visible || input.visible(String(candidate.path)));
    if (row) return typeof row.byte_length === "string" ? Number(row.byte_length) : null;
    if (!input.pastHidden || rows.length < BLOB_BYTE_LENGTH_PAGE) return null;
    afterPath = String(rows.at(-1)!.path);
  }
}

export function currentFileBlobContentKind(
  storage: StorageContext,
  input: Parameters<typeof currentFileBlobByteLength>[1],
): "text" | "binary" | null {
  const { workspaceId, versionId, sha256, epochLogFloor, visible, pastHidden } = input;
  const { sql, params } = currentFileSelectorClause(input.selectorPaths);
  const base = [workspaceId, versionId, sha256, epochLogFloor, ...params];
  let kind: "text" | null = null;
  for (let after: string | undefined; ;) {
    const rows = storage.db
      .prepare(
        `SELECT path, content_kind FROM sync_relay_current_files INDEXED BY idx_sync_relay_current_files_blob WHERE workspace_id = ? AND version_id = ? AND blob_sha256 = ? AND state_relay_seq > ?${sql}${after === undefined ? "" : " AND path > ?"} ORDER BY path LIMIT ${BLOB_BYTE_LENGTH_PAGE}`,
      )
      .all(...(after === undefined ? base : [...base, after]));
    for (const row of rows) {
      if (visible && !visible(String(row.path))) continue;
      if (row.content_kind === "binary") return "binary";
      kind = "text";
    }
    if (!pastHidden || rows.length < BLOB_BYTE_LENGTH_PAGE) return kind;
    after = String(rows.at(-1)!.path);
  }
}

export function currentObjectPath(
  storage: StorageContext,
  input: { workspaceId: string; versionId: string; objectId: string },
): string | null {
  const row = storage.db
    .prepare(
      `SELECT current.path FROM sync_relay_current_files current
     JOIN sync_relay_object_moments moment
       ON moment.workspace_id = current.workspace_id AND moment.version_id = current.version_id
      AND moment.path = current.path AND moment.relay_seq = current.state_relay_seq
     WHERE moment.workspace_id = ? AND moment.version_id = ? AND moment.object_id = ?
       AND moment.relay_seq = (SELECT MAX(latest.relay_seq) FROM sync_relay_object_moments latest
         WHERE latest.workspace_id = moment.workspace_id AND latest.version_id = moment.version_id AND latest.object_id = moment.object_id
           AND ${notRefusedSql("latest")})
       AND current.state_relay_seq > ?`,
    )
    .get(
      input.workspaceId,
      input.versionId,
      input.objectId,
      storage.getEpochLogFloor(input.workspaceId),
    );
  return typeof row?.path === "string" ? row.path : null;
}

/**
 * A page of the current files under `selectorPaths` holding `sha256`, in path
 * order after `afterPath`, each with the log row that produced it.
 */
export function listCurrentFileLogRowsByBlob(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    selectorPaths: readonly string[];
    sha256: string;
    afterPath?: string;
  },
): Array<{ path: string; row: SyncRelayLogRow }> {
  const selector = currentFileSelectorClause(input.selectorPaths, "f.path");
  const after = input.afterPath === undefined ? "" : " AND f.path > ?";
  return storage.db
    .prepare(
      `SELECT f.path AS file_path, l.workspace_id, l.origin_id, l.origin_seq, l.op_kind,
              l.payload_json, l.recorded_at_ms, l.relay_seq, l.admitted_author_snapshot_json
       FROM sync_relay_current_files f INDEXED BY idx_sync_relay_current_files_blob
       JOIN sync_relay_log l ON l.relay_seq = f.state_relay_seq
       WHERE f.workspace_id = ? AND f.version_id = ? AND f.blob_sha256 = ?${selector.sql}${after}
       ORDER BY f.path
       LIMIT ?`,
    )
    .all(
      input.workspaceId,
      input.versionId,
      input.sha256,
      ...selector.params,
      ...(input.afterPath === undefined ? [] : [input.afterPath]),
      SHARED_BLOB_CANDIDATE_LIMIT,
    )
    .map((row) => ({ path: String(row.file_path), row: rowToLogRow(row) }));
}

/** Whether any file stored here is this object's. */
export function hasCurrentFile(
  storage: StorageContext,
  input: { workspaceId: string; versionId: string; objectId: string },
): boolean {
  return (
    storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_object_moments moment INDEXED BY idx_sync_relay_object_moments_latest
         JOIN sync_relay_current_files current
           ON current.workspace_id = moment.workspace_id AND current.version_id = moment.version_id
          AND current.path = moment.path AND current.state_relay_seq = moment.relay_seq
         WHERE moment.workspace_id = ? AND moment.version_id = ? AND moment.object_id = ? LIMIT 1`,
      )
      .get(input.workspaceId, input.versionId, input.objectId) !== undefined
  );
}

/** Whether the log row at `relaySeq` produced the current file at `path`. */
export function isCurrentFileState(
  storage: StorageContext,
  input: { workspaceId: string; versionId: string; path: string; relaySeq: number },
): boolean {
  return (
    storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_current_files INDEXED BY idx_sync_relay_current_files_path
         WHERE workspace_id = ? AND version_id = ? AND path = ? AND state_relay_seq = ?`,
      )
      .get(input.workspaceId, input.versionId, input.path, input.relaySeq) !== undefined
  );
}

export function currentObjectFile(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    objectId: string;
    epochLogFloor: number;
    inPlace?: boolean;
  },
): CurrentFileStateRow | null | "reset" {
  const params = [input.workspaceId, input.versionId, input.objectId, input.epochLogFloor];
  const rows = storage.db
    .prepare(
      `WITH moments AS MATERIALIZED (
       SELECT workspace_id, version_id, path, relay_seq
       FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_latest
       WHERE workspace_id = ? AND version_id = ? AND object_id = ? AND relay_seq > ? AND ${notRefusedSql("m")}
       ORDER BY relay_seq DESC LIMIT 32
     )
     SELECT current.path, current.blob_sha256, current.content_kind, moment.relay_seq, moment.path AS moment_path,
       (SELECT MIN(relay_seq) FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_latest
        WHERE workspace_id = ? AND version_id = ? AND object_id = ? AND relay_seq > ? AND ${notRefusedSql("m")}) AS oldest_relay_seq
     FROM moments moment LEFT JOIN sync_relay_current_files current
       ON moment.workspace_id = current.workspace_id AND moment.version_id = current.version_id
      AND moment.path = current.path AND moment.relay_seq = current.state_relay_seq
     ORDER BY moment.relay_seq DESC`,
    )
    .all(...params, ...params);
  const at = rows.findIndex((candidate) => typeof candidate.path === "string"),
    row = rows[at];
  // A path's row is the last change taken there, so later moments at that same path were all refused.
  // One that names another path, or none, may have moved or deleted the file.
  if (row && input.inPlace && rows.slice(0, at).some((later) => later.moment_path !== row.path))
    return null;
  if (row)
    return {
      path: String(row.path),
      blobSha256: String(row.blob_sha256),
      contentKind: row.content_kind === "binary" ? "binary" : "text",
    };
  const last = rows.at(-1);
  return last && Number(last.relay_seq) > Number(last.oldest_relay_seq) ? "reset" : null;
}

export function currentFileBlobSha256(
  storage: StorageContext,
  input: { workspaceId: string; versionId: string; path: string },
): string | undefined {
  const row = storage.db
    .prepare(
      "SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id = ? AND version_id = ? AND path = ?",
    )
    .get(input.workspaceId, input.versionId, input.path);
  return typeof row?.blob_sha256 === "string" ? row.blob_sha256 : undefined;
}

export function currentFileObjectId(
  storage: StorageContext,
  input: {
    workspaceId: string;
    versionId: string;
    path: string;
  },
): string | undefined {
  const row = storage.db
    .prepare(
      `SELECT moment.object_id FROM sync_relay_current_files current
     JOIN sync_relay_object_moments moment INDEXED BY idx_sync_relay_object_moments_path
       ON moment.workspace_id = current.workspace_id AND moment.version_id = current.version_id
      AND moment.path = current.path AND moment.relay_seq = current.state_relay_seq
     WHERE current.workspace_id = ? AND current.version_id = ? AND current.path = ?`,
    )
    .get(input.workspaceId, input.versionId, input.path);
  return typeof row?.object_id === "string" ? row.object_id : undefined;
}
