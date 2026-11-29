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
 * The seed a lineage's base update names, when the base was written under it: the editor id, among the base's own,
 * that the named file derives. None for a base that names no seed, or one it was not written under.
 */
export function verifiedSeedClientId(
  payloadJson: string,
  document: LiveDocumentKey,
  baseClientIds: readonly number[],
): number | null {
  const { seedMomentId: moment, seedBlobSha256: blob } = JSON.parse(payloadJson) as {
    seedMomentId?: unknown;
    seedBlobSha256?: unknown;
  };
  if (
    typeof moment !== "string" ||
    moment.length < 1 ||
    Buffer.byteLength(moment) > 512 ||
    moment.includes("\0") ||
    typeof blob !== "string" ||
    !/^[0-9a-f]{64}$/.test(blob)
  )
    return null;
  return seedClientIds(document, moment, blob).find((id) => baseClientIds.includes(id)) ?? null;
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
