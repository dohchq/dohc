import type { LiveDocumentKey } from "@dohc/live-session-contract/live-update-admission";
import { reshapedSeedClientId, seedClientId } from "@dohc/live-session-contract/seed-client";
import * as Y from "yjs";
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
export const ORDINARY_SEED_CLAIMS = "sync_relay_live_document_ordinary_seed_claims";
const claimSchema = `CREATE TABLE ${ORDINARY_SEED_CLAIMS} (
  workspace_id TEXT NOT NULL,
  main_version_id TEXT NOT NULL CHECK (main_version_id='main'),
  object_id TEXT NOT NULL,
  lineage_claim_id TEXT NOT NULL,
  seed_client_id INTEGER NOT NULL CHECK (seed_client_id BETWEEN 1 AND 4294967295),
  PRIMARY KEY (workspace_id,main_version_id,object_id,lineage_claim_id)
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
  initializeTable(db, "ordinary-live-seed-claim-v1", ORDINARY_SEED_CLAIMS, claimSchema);
  const backfill = "ordinary-live-seed-backfill-v1";
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id=?").get(backfill)) return;
  backfillOrdinarySeeds(db);
  db.prepare("INSERT INTO sync_relay_migrations(migration_id,completed_at_ms) VALUES (?,?)").run(
    backfill,
    Date.now(),
  );
}

/**
 * The editor ids a note's base is written under when its owner seeded it from a file: one per note format, and the
 * format-2 one for a file whose import stores a link's short spelling.
 */
export function seedClientIds(document: LiveDocumentKey, momentId: string, blobSha256: string) {
  const fields = [
    document.workspaceId,
    document.mainVersionId,
    document.objectId,
    "richdoc",
    momentId,
    blobSha256,
  ];
  return [seedClientId(fields, 1), seedClientId(fields, 2), reshapedSeedClientId(fields)];
}
/** The editor id among `baseClientIds` that the file version `moment` with bytes `blob` seeds, in either note format. */
function namedSeedClientId(
  document: LiveDocumentKey,
  moment: unknown,
  blob: unknown,
  baseClientIds: readonly number[],
): number | null {
  return typeof moment === "string" &&
    moment.length > 0 &&
    Buffer.byteLength(moment) <= 512 &&
    !moment.includes("\0") &&
    typeof blob === "string" &&
    /^[0-9a-f]{64}$/.test(blob)
    ? (seedClientIds(document, moment, blob).find((id) => baseClientIds.includes(id)) ?? null)
    : null;
}
/**
 * The seed a lineage's base update was written under: the editor id, among the base's own, that a file derives. The
 * file is the one the base names, else the one its owner claimed, else one of the note's files this relay holds, because
 * a base that an older engine or sync enrolment wrote names none. None for a conflict resolve, or a base written under
 * no such file.
 */
export function baseSeedClientId(
  db: SqliteDb,
  document: LiveDocumentKey,
  base: { opKind: unknown; payloadJson: string | null },
  baseClientIds: readonly number[],
): number | null {
  if (base.opKind === "conflict.resolve") return null;
  const named = JSON.parse(base.payloadJson ?? "{}") as {
    seedMomentId?: unknown;
    seedBlobSha256?: unknown;
  };
  const seeded = (moment: unknown, blob: unknown) =>
    namedSeedClientId(document, moment, blob, baseClientIds);
  const found = seeded(named.seedMomentId, named.seedBlobSha256);
  if (found !== null) return found;
  const claimed = db
    .prepare(`SELECT seed_client_id FROM ${ORDINARY_SEED_CLAIMS} WHERE ${NOTE_WHERE}`)
    .get(...noteKey(document))?.seed_client_id;
  if (typeof claimed === "number" && baseClientIds.includes(claimed)) return claimed;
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
const NOTE_WHERE = "workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?";
const noteKey = (document: LiveDocumentKey) => [
  document.workspaceId,
  document.mainVersionId,
  document.objectId,
  document.lineageClaimId,
];
const baseClientIdsOf = (db: SqliteDb, document: LiveDocumentKey) =>
  db
    .prepare(
      `SELECT DISTINCT client_id FROM sync_relay_live_document_baseline_ranges WHERE ${NOTE_WHERE}`,
    )
    .all(...noteKey(document))
    .map((row) => Number(row.client_id));
/** Keeps `seed` for a live note that has none, charged as registration charges it. */
function keepOrdinarySeed(db: SqliteDb, document: LiveDocumentKey, seed: number) {
  const { values, charge } = ordinarySeedRow(document, seed);
  db.prepare(ORDINARY_SEED_INSERT).run(...values);
  db.prepare(
    `UPDATE ${ORDINARY_ACTIVATION_BASES} SET accounted_bytes=accounted_bytes+? WHERE ${NOTE_WHERE}`,
  ).run(charge, ...noteKey(document));
  db.prepare(
    "UPDATE sync_relay_workspace_usage SET usage_bytes=usage_bytes+? WHERE workspace_id=?",
  ).run(charge, document.workspaceId);
}
/** Gives each note made live through ordinary activation with no seed the seed its base was written under. */
function backfillOrdinarySeeds(db: SqliteDb) {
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
    const seed = baseSeedClientId(
      db,
      document,
      { opKind, payloadJson },
      baseClientIdsOf(db, document),
    );
    if (seed !== null) keepOrdinarySeed(db, document, seed);
  }
}
/** A file version its owner names as the seed of a note's base. */
export interface OrdinarySeedClaim {
  objectId: string;
  lineageClaimId: string;
  seedMomentId: unknown;
  seedBlobSha256: unknown;
}
/**
 * Keeps the seed a workspace owner names for a note's base, when the file version it names seeds one of the base's own
 * editor ids: `kept`, else `unverified`, or `unknown` when this relay holds no such base. A note live through ordinary
 * activation gets it now, charged as registration charges it. Any other note keeps it for its activation. An existing
 * seed is never replaced. Run it in a write transaction that checked the caller owns the workspace.
 */
export function claimOrdinarySeed(
  db: SqliteDb,
  workspaceId: string,
  epochLogFloor: number,
  claim: OrdinarySeedClaim,
): "kept" | "unverified" | "unknown" {
  const document = {
    workspaceId,
    mainVersionId: "main",
    objectId: claim.objectId,
    lineageClaimId: claim.lineageClaimId,
  };
  const seeded = (editors: readonly number[]) =>
    namedSeedClientId(document, claim.seedMomentId, claim.seedBlobSha256, editors);
  const live = db
    .prepare(
      `SELECT l.op_kind AS opKind,EXISTS (SELECT 1 FROM ${ORDINARY_ACTIVATION_SEEDS} s WHERE s.workspace_id=b.workspace_id
         AND s.main_version_id=b.main_version_id AND s.object_id=b.object_id AND s.lineage_claim_id=b.lineage_claim_id) AS seeded
       FROM ${ORDINARY_ACTIVATION_BASES} b LEFT JOIN sync_relay_log l ON l.workspace_id=b.workspace_id AND l.relay_seq=b.base_relay_seq
       WHERE b.workspace_id=? AND b.main_version_id=? AND b.object_id=? AND b.lineage_claim_id=?`,
    )
    .get(...noteKey(document));
  if (live) {
    const seed = live.opKind === "conflict.resolve" ? null : seeded(baseClientIdsOf(db, document));
    if (seed === null) return "unverified";
    if (!live.seeded) keepOrdinarySeed(db, document, seed);
    return "kept";
  }
  const base = db
    .prepare(
      `SELECT b.content FROM sync_relay_log l JOIN sync_relay_blobs b ON b.workspace_id=l.workspace_id AND b.sha256=?1
       WHERE l.workspace_id=?2 AND json_extract(l.payload_json,'$.versionId')='main' AND json_extract(l.payload_json,'$.objectId')=?3
         AND l.relay_seq>?4 AND l.op_kind='ydoc.update' AND l.relay_admission IS NULL
         AND json_extract(l.payload_json,'$.contentKind')='richdoc' AND json_extract(l.payload_json,'$.isBaseState')=1
         AND json_extract(l.payload_json,'$.lineageClaimId')=?1 AND json_extract(l.payload_json,'$.updateBlobSha256')=?1
         AND json_extract(l.settlement_admission_json,'$.status') IS NOT 'refused' LIMIT 1`,
    )
    .get(claim.lineageClaimId, workspaceId, claim.objectId, epochLogFloor);
  if (!base) return "unknown";
  let editors: number[];
  try {
    editors = [...Y.parseUpdateMeta(new Uint8Array(base.content as Uint8Array)).from.keys()];
  } catch {
    return "unverified";
  }
  const seed = seeded(editors);
  if (seed === null) return "unverified";
  db.prepare(
    `INSERT OR IGNORE INTO ${ORDINARY_SEED_CLAIMS} (workspace_id,main_version_id,object_id,lineage_claim_id,seed_client_id) VALUES (?,?,?,?,?)`,
  ).run(...noteKey(document), seed);
  return "kept";
}
/** Forgets the owner's claim for a note its activation has now read. */
export function forgetOrdinarySeedClaim(db: SqliteDb, document: LiveDocumentKey) {
  db.prepare(`DELETE FROM ${ORDINARY_SEED_CLAIMS} WHERE ${NOTE_WHERE}`).run(...noteKey(document));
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
