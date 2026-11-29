import { createHash } from "node:crypto";
import type { LiveDocumentKey } from "@dohc/live-session-contract/live-update-admission";
import type { SqliteDb } from "./types";

export const ORDINARY_ACTIVATION_BASES = "sync_relay_live_document_ordinary_bases";
const marker = "ordinary-live-baseline-v1";
const schema = `CREATE TABLE ${ORDINARY_ACTIVATION_BASES} (
  workspace_id TEXT NOT NULL,
  main_version_id TEXT NOT NULL CHECK (main_version_id='main'),
  object_id TEXT NOT NULL,
  lineage_claim_id TEXT NOT NULL,
  base_relay_seq INTEGER NOT NULL CHECK (base_relay_seq BETWEEN 1 AND 9007199254740991),
  base_origin_id TEXT NOT NULL,
  base_origin_seq INTEGER NOT NULL CHECK (base_origin_seq BETWEEN 0 AND 9007199254740991),
  replication_epoch TEXT NOT NULL,
  stream_identity TEXT NOT NULL,
  current_path TEXT NOT NULL,
  projected_sha256 TEXT NOT NULL CHECK (length(projected_sha256)=64 AND projected_sha256 NOT GLOB '*[^0-9a-f]*'),
  projected_byte_length INTEGER NOT NULL CHECK (projected_byte_length BETWEEN 0 AND 2097152),
  accounted_bytes INTEGER NOT NULL CHECK (accounted_bytes BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (workspace_id,main_version_id,object_id,lineage_claim_id),
  FOREIGN KEY (workspace_id,main_version_id,object_id,lineage_claim_id)
    REFERENCES sync_relay_live_documents(workspace_id,main_version_id,object_id,lineage_claim_id) ON DELETE CASCADE
) STRICT`;
export const ORDINARY_ACTIVATION_SEEDS = "sync_relay_live_document_ordinary_seeds";
const seedSchema = `CREATE TABLE ${ORDINARY_ACTIVATION_SEEDS} (
  workspace_id TEXT NOT NULL,
  main_version_id TEXT NOT NULL CHECK (main_version_id='main'),
  object_id TEXT NOT NULL,
  lineage_claim_id TEXT NOT NULL,
  seed_client_id INTEGER NOT NULL CHECK (seed_client_id BETWEEN 1 AND 4294967295),
  PRIMARY KEY (workspace_id,main_version_id,object_id,lineage_claim_id),
  FOREIGN KEY (workspace_id,main_version_id,object_id,lineage_claim_id)
    REFERENCES sync_relay_live_documents(workspace_id,main_version_id,object_id,lineage_claim_id) ON DELETE CASCADE
) STRICT`;
function initializeTable(db: SqliteDb, marker: string, table: string, sql: string) {
  const marked = db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(marker);
  const row = db.prepare("SELECT type,sql FROM sqlite_schema WHERE name=?").get(table);
  if (!marked) {
    if (row) throw new Error(`Unmarked ${table} exists.`);
    db.exec(sql);
  } else if (
    !row ||
    row.type !== "table" ||
    typeof row.sql !== "string" ||
    row.sql.replace(/\s+/g, " ").trim() !== sql.replace(/\s+/g, " ").trim()
  )
    throw new Error(`${table} is damaged.`);
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all();
  if (
    indexes.length !== 1 ||
    indexes[0]!.unique !== 1 ||
    indexes[0]!.partial !== 0 ||
    indexes[0]!.origin !== "pk" ||
    db.prepare(`PRAGMA foreign_key_check(${table})`).all().length ||
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name=?").get(table)
  )
    throw new Error(`${table} constraints are damaged.`);
  if (!marked)
    db.prepare("INSERT INTO sync_relay_migrations(migration_id,completed_at_ms) VALUES (?,?)").run(
      marker,
      Date.now(),
    );
}
export function initializeOrdinaryActivationBasis(db: SqliteDb) {
  initializeTable(db, marker, ORDINARY_ACTIVATION_BASES, schema);
  initializeTable(db, "ordinary-live-seed-v1", ORDINARY_ACTIVATION_SEEDS, seedSchema);
  const backfill = "ordinary-live-seed-backfill-v1";
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(backfill)) return;
  backfillOrdinarySeeds(db);
  db.prepare("INSERT INTO sync_relay_migrations(migration_id,completed_at_ms) VALUES (?,?)").run(
    backfill,
    Date.now(),
  );
}

/** The editor ids a note's base is written under when its owner seeded it from a file, one per note format. */
export function seedClientIds(document: LiveDocumentKey, momentId: string, blobSha256: string) {
  return ["dohc:ydoc-seed-client:v1", "dohc:ydoc-seed-client:v1-format2"].map((domain) => {
    const hash = createHash("sha256").update(domain);
    for (const field of [
      document.workspaceId,
      document.mainVersionId,
      document.objectId,
      "richdoc",
      momentId,
      blobSha256,
    ]) {
      const bytes = Buffer.from(field),
        length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(bytes.length));
      hash.update(length).update(bytes);
    }
    return Math.max(1, hash.digest().readUInt32BE(0));
  });
}
/**
 * The seed a lineage's base update was written under: the editor id, among the base's own, that a file derives. The
 * file is the one the base names, else one of the note's files this relay holds, because a base that an older engine
 * or sync enrolment wrote names none. None for a conflict resolve, or a base written under no such file.
 */
export function baseSeedClientId(
  db: SqliteDb,
  document: LiveDocumentKey,
  base: { opKind: unknown; payloadJson: string | null },
  baseClientIds: readonly number[],
): number | null {
  if (base.opKind === "conflict.resolve") return null;
  const seeded = (moment: unknown, blob: unknown) =>
    typeof moment === "string" &&
    moment.length > 0 &&
    Buffer.byteLength(moment) <= 512 &&
    !moment.includes("\0") &&
    typeof blob === "string" &&
    /^[0-9a-f]{64}$/.test(blob)
      ? (seedClientIds(document, moment, blob).find((id) => baseClientIds.includes(id)) ?? null)
      : null;
  const named = JSON.parse(base.payloadJson ?? "{}") as {
    seedMomentId?: unknown;
    seedBlobSha256?: unknown;
  };
  const found = seeded(named.seedMomentId, named.seedBlobSha256);
  if (found !== null) return found;
  for (const row of db
    .prepare(
      `SELECT moment_id,blob_sha256 FROM sync_relay_object_moments WHERE workspace_id=? AND object_id=? AND version_id=?
       AND content_kind='text' AND blob_sha256 IS NOT NULL ORDER BY relay_seq DESC`,
    )
    .iterate(document.workspaceId, document.objectId, document.mainVersionId)) {
    const id = seeded(row.moment_id, row.blob_sha256);
    if (id !== null) return id;
  }
  return null;
}
/** The row that keeps a note's seed, and the bytes it is charged. */
export function ordinarySeedRow(document: LiveDocumentKey, seedClientId: number) {
  const { workspaceId, mainVersionId, objectId, lineageClaimId } = document;
  const values = [workspaceId, mainVersionId, objectId, lineageClaimId, seedClientId];
  return { values, charge: Buffer.byteLength(JSON.stringify(values)) };
}
export const ORDINARY_SEED_INSERT = `INSERT INTO ${ORDINARY_ACTIVATION_SEEDS} (workspace_id,main_version_id,object_id,lineage_claim_id,seed_client_id) VALUES (?,?,?,?,?)`;
/** Gives each note made live through ordinary activation with no seed the seed its base was written under, charged as registration charges it. */
function backfillOrdinarySeeds(db: SqliteDb) {
  const where = "workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?";
  const notes = db
    .prepare(
      `SELECT b.workspace_id AS workspaceId,b.main_version_id AS mainVersionId,b.object_id AS objectId,b.lineage_claim_id AS lineageClaimId,
       l.op_kind AS opKind,l.payload_json AS payloadJson FROM ${ORDINARY_ACTIVATION_BASES} b
       LEFT JOIN sync_relay_log l ON l.workspace_id=b.workspace_id AND l.relay_seq=b.base_relay_seq
       WHERE NOT EXISTS (SELECT 1 FROM ${ORDINARY_ACTIVATION_SEEDS} s WHERE s.workspace_id=b.workspace_id
         AND s.main_version_id=b.main_version_id AND s.object_id=b.object_id AND s.lineage_claim_id=b.lineage_claim_id)`,
    )
    .all() as unknown as (LiveDocumentKey & { opKind: unknown; payloadJson: string | null })[];
  for (const { opKind, payloadJson, ...document } of notes) {
    const key = [
      document.workspaceId,
      document.mainVersionId,
      document.objectId,
      document.lineageClaimId,
    ];
    const baseClientIds = db
      .prepare(
        `SELECT DISTINCT client_id FROM sync_relay_live_document_baseline_ranges WHERE ${where}`,
      )
      .all(...key)
      .map((row) => Number(row.client_id));
    const seed = baseSeedClientId(db, document, { opKind, payloadJson }, baseClientIds);
    if (seed === null) continue;
    const { values, charge } = ordinarySeedRow(document, seed);
    db.prepare(ORDINARY_SEED_INSERT).run(...values);
    db.prepare(
      `UPDATE ${ORDINARY_ACTIVATION_BASES} SET accounted_bytes=accounted_bytes+? WHERE ${where}`,
    ).run(charge, ...key);
    db.prepare(
      "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+? WHERE workspace_id=?",
    ).run(charge, document.workspaceId);
  }
}

export function readOrdinaryActivationBasis(
  db: SqliteDb,
  document: {
    workspaceId: string;
    mainVersionId: string;
    objectId: string;
    lineageClaimId: string;
  },
) {
  return db
    .prepare(
      `SELECT * FROM ${ORDINARY_ACTIVATION_BASES} WHERE workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?`,
    )
    .get(document.workspaceId, document.mainVersionId, document.objectId, document.lineageClaimId);
}

interface AnchorPayload {
  versionId?: unknown;
  objectId?: unknown;
  contentKind?: unknown;
  isBaseState?: unknown;
  lineageClaimId?: unknown;
  updateBlobSha256?: unknown;
  targetVersionId?: unknown;
  transition?: { result?: { present?: unknown; objectId?: unknown; pathRef?: number } };
  lineageTransition?: {
    successor?: {
      contentKind?: unknown;
      lineageClaimId?: unknown;
      updateBlobSha256?: unknown;
      epochTag?: unknown;
    };
  } | null;
}
/** Whether a log row began this lineage: its base-state update, or the conflict resolve that installed it. */
export function beginsLineage(
  opKind: unknown,
  payloadJson: string,
  document: { mainVersionId: string; objectId: string; lineageClaimId: string },
  lineageEpoch?: string | null,
): boolean {
  const payload = JSON.parse(payloadJson) as AnchorPayload;
  const lineage = document.lineageClaimId;
  if (opKind === "ydoc.update")
    return (
      payload.versionId === document.mainVersionId &&
      payload.objectId === document.objectId &&
      payload.contentKind === "richdoc" &&
      payload.isBaseState === true &&
      payload.lineageClaimId === lineage &&
      payload.updateBlobSha256 === lineage &&
      !lineageEpoch
    );
  const result = payload.transition?.result;
  const successor = payload.lineageTransition?.successor;
  return (
    opKind === "conflict.resolve" &&
    payload.targetVersionId === document.mainVersionId &&
    result?.present === true &&
    result.objectId === document.objectId &&
    typeof result.pathRef === "number" &&
    successor?.contentKind === "richdoc" &&
    successor.lineageClaimId === lineage &&
    successor.updateBlobSha256 === lineage &&
    (lineageEpoch === undefined || successor.epochTag === lineageEpoch)
  );
}
