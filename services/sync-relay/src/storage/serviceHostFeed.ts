import { createHash } from "node:crypto";
import type { StorageContext } from "./context";
import type { SqliteDb, SyncRelayLogRow } from "./types";
import { rowToLogRow } from "./rows";
import {
  parseConflictResolve,
  SyncRelayInvalidConflictResolveError,
  type ConflictResolveEnvelopeContext,
  type ParsedResolve,
} from "../conflictResolve";
import {
  currentServiceHostEnrollments,
  enrolledPathCoverage,
  isServerSeedRequested,
} from "./serviceHostEnrollment";
import {
  listServiceActivationRetirements,
  type ServiceActivationRetirement,
} from "./serviceActivationRetirement";

/** The op kinds that name one live document, and so may belong to a hosted one. */
export const HOSTED_DOCUMENT_OP_KINDS = [
  "conflict.resolve",
  "moment.append",
  "ydoc.update",
  "live.audit.application",
  "live.audit.settlement",
  "live.audit.base",
] as const;
const INDEX = "idx_sync_relay_log_hosted_documents";
const CONFLICT_EFFECT_INDEX = "idx_sync_relay_log_conflict_effects";
const CONFLICT_EFFECT_WHERE =
  "op_kind='moment.append' AND json_type(payload_json, '$.conflictId')='text'";
const KINDS = HOSTED_DOCUMENT_OP_KINDS.map((kind) => `'${kind}'`).join(",");
const OBJECT = `CASE op_kind WHEN 'live.audit.settlement' THEN json_extract(payload_json, '$.record.binding.objectId')
  WHEN 'live.audit.base' THEN json_extract(payload_json, '$.record.checkpoint.binding.objectId')
  WHEN 'conflict.resolve' THEN json_extract(payload_json, '$.transition.current.objectId')
  ELSE json_extract(payload_json, '$.objectId') END`;

const INDEX_SQL = `CREATE INDEX ${INDEX} ON sync_relay_log(workspace_id, ${OBJECT}, relay_seq) WHERE op_kind IN (${KINDS})`;

export function initializeServiceHostFeedIndex(db: SqliteDb): void {
  const stored = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?")
    .get(INDEX)?.sql;
  if (stored !== INDEX_SQL) {
    db.exec(`DROP INDEX IF EXISTS ${INDEX}`);
    db.exec(INDEX_SQL);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS ${CONFLICT_EFFECT_INDEX} ON sync_relay_log(workspace_id, json_extract(payload_json, '$.objectId'), relay_seq)
    WHERE ${CONFLICT_EFFECT_WHERE}`);
}

export interface ServiceHostFeedScope {
  readonly workspaceId: string;
  readonly replicationEpoch: string;
  readonly streamIdentity: string;
  /** Enabled enrolled documents, object to enrolled path. The host may settle these at that path until their release. */
  readonly hosted: ReadonlyMap<string, string>;
  /** The hosted documents no longer at their enrolled path. Their publications project nowhere. */
  readonly departed: ReadonlySet<string>;
  /**
   * The hosted documents at their path reached by Edit access or recorded owner demand.
   */
  readonly shared: ReadonlyMap<string, string>;
  readonly editShared: ReadonlySet<string>;
  /** Hosted documents the self-hosted live host may seed initial Y.Doc lineage for (Edit-shared or phone/browser owner-open). */
  readonly seedable: ReadonlySet<string>;
  /**
   * The documents whose activation has an open retirement obligation, by
   * object. They are neither hosted nor shared, even once Resume enabled
   * them again, until their activation retires.
   */
  readonly settling: ReadonlyMap<string, ServiceActivationRetirement>;
  /** Changes whenever `shared` or the workspace identity changes. */
  readonly token: string;
}

/** One read; safe both on the request path and inside a write guard. */
export function readServiceHostFeedScope(
  storage: StorageContext,
  workspaceId: string,
): ServiceHostFeedScope | null {
  return storage.readShareTx(() => readFeedScope(storage, workspaceId));
}
function readFeedScope(storage: StorageContext, workspaceId: string): ServiceHostFeedScope | null {
  const all = currentServiceHostEnrollments(storage, workspaceId);
  let ownerUserId: string, replicationEpoch: string, streamIdentity: string;
  if (all.length) {
    // Current enrollments share the workspace's owner and identity.
    ({ ownerUserId, replicationEpoch, streamIdentity } = all[0]!);
  } else {
    // A Stop can leave an undrained row with enabled=0, and an open retirement
    // outlasts the drain. Keep the hosted credential alive so the host can
    // observe the empty scope and retire it, and finish that retirement.
    const workspace = storage.currentServiceHostWorkspace(workspaceId, true);
    if (!workspace) return null;
    ({ ownerUserId, replicationEpoch, streamIdentity } = workspace);
    const token = createHash("sha256")
      .update(
        JSON.stringify([
          "dohc-hosted-scope-v1",
          workspace.workspaceId,
          replicationEpoch,
          streamIdentity,
          [],
        ]),
      )
      .digest("hex");
    return Object.freeze({
      workspaceId: workspace.workspaceId,
      replicationEpoch,
      streamIdentity,
      hosted: new Map<string, string>(),
      departed: new Set<string>(),
      shared: new Map<string, string>(),
      editShared: new Set<string>(),
      seedable: new Set<string>(),
      settling: settlingScope(storage, workspace.workspaceId),
      token,
    });
  }
  const settling = settlingScope(storage, workspaceId),
    enrollments = all.filter((row) => !settling.has(row.objectId));
  const shares = storage.db
    .prepare(`SELECT s.share_id,s.workspace_id,s.granter_user_id,s.selector_json,s.created_at_ms
    FROM sync_relay_shares s INDEXED BY idx_sync_relay_shares_service_candidates WHERE s.workspace_id=? AND s.granter_user_id=?
      AND EXISTS(SELECT 1 FROM sync_relay_share_grants g WHERE g.share_id=s.share_id AND g.status='active')`)
    .all(workspaceId, ownerUserId);
  // Each share's grants are read once, by the first document that needs them.
  let coverage: ((path: string) => boolean)[] | undefined;
  const covered = (path: string) =>
    (coverage ??= shares.map((share) => enrolledPathCoverage(storage, share))).some((covers) =>
      covers(path),
    );
  const hosted = new Map<string, string>(),
    departed = new Set<string>(),
    shared = new Map<string, string>(),
    editShared = new Set<string>(),
    seedable = new Set<string>();
  for (const row of enrollments) {
    hosted.set(row.objectId, row.path);
    if (
      storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path: row.path }) !==
      row.objectId
    )
      departed.add(row.objectId);
    // A Pause cuts reads at once, like a revoked grant, while the enabled
    // enrollment takes the host's settled work until the host releases it.
    // Recorded demand keeps it shared. A note that once held a large file is cut
    // too: this feed carries its whole history, and can't carry that file.
    else if (row.ownerStop === null && !storage.largeFiles.wasLarge(workspaceId, row.objectId)) {
      const edit = covered(row.path);
      if (edit) editShared.add(row.objectId);
      if (edit || (row.ownerDemand && isServerSeedRequested(storage, row)))
        seedable.add(row.objectId);
      if (edit || row.demandAtMs !== null) shared.set(row.objectId, row.path);
    }
  }
  const token = createHash("sha256")
    .update(
      JSON.stringify([
        "dohc-hosted-scope-v1",
        workspaceId,
        replicationEpoch,
        streamIdentity,
        [...shared],
      ]),
    )
    .digest("hex");
  return Object.freeze({
    workspaceId,
    replicationEpoch,
    streamIdentity,
    hosted,
    departed,
    shared,
    editShared,
    seedable,
    settling,
    token,
  });
}
function settlingScope(
  storage: StorageContext,
  workspaceId: string,
): ReadonlyMap<string, ServiceActivationRetirement> {
  return new Map(
    listServiceActivationRetirements(storage, workspaceId).map((row) => [row.objectId, row]),
  );
}

/** One document's rows after a relay sequence, in relay order. Callers still decide each row. */
export function listServiceHostDocumentRows(
  storage: StorageContext,
  input: {
    workspaceId: string;
    objectId: string;
    afterRelaySeq: number;
    limit: number;
  },
): SyncRelayLogRow[] {
  return storage.db
    .prepare(`SELECT workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, relay_seq,
      admitted_author_snapshot_json, settlement_admission_json
    FROM sync_relay_log INDEXED BY ${INDEX}
    WHERE workspace_id=? AND ${OBJECT}=? AND op_kind IN (${KINDS}) AND relay_seq>? ORDER BY relay_seq LIMIT ?`)
    .all(input.workspaceId, input.objectId, input.afterRelaySeq, input.limit)
    .map(rowToLogRow);
}

/** The relay sequence of the document's latest Y.Doc update, or 0 while it has none. */
export function latestServiceHostDocumentUpdate(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string },
): number {
  const row = storage.db
    .prepare(`SELECT relay_seq FROM sync_relay_log INDEXED BY ${INDEX}
    WHERE workspace_id=? AND ${OBJECT}=? AND op_kind IN (${KINDS}) AND op_kind='ydoc.update' ORDER BY relay_seq DESC LIMIT 1`)
    .get(input.workspaceId, input.objectId);
  return row ? Number(row.relay_seq) : 0;
}

/** Whether the log admitted any Y.Doc update for the document on main, the version a live host hosts. */
export function mainLiveLineageExists(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string },
): boolean {
  return (
    storage.db
      .prepare(`SELECT 1 FROM sync_relay_log INDEXED BY ${INDEX}
    WHERE workspace_id=? AND ${OBJECT}=? AND op_kind IN (${KINDS}) AND op_kind='ydoc.update'
      AND json_extract(payload_json, '$.versionId')='main' AND relay_admission IS NULL LIMIT 1`)
      .get(input.workspaceId, input.objectId) !== undefined
  );
}

/**
 * The note a `conflict.resolve` resolves, at its one path, when it touches
 * that note alone: its text on main, one write of it and, for a live note, a
 * rich-text successor. The hosted feed serves no other resolve, so it never
 * reveals another file, version or location.
 */
export function singleNoteResolve(
  payloadJson: string,
  context: ConflictResolveEnvelopeContext,
): { objectId: string; path: string } | null {
  let resolve: ParsedResolve;
  try {
    resolve = parseConflictResolve(payloadJson, context);
  } catch (error) {
    if (error instanceof SyncRelayInvalidConflictResolveError) return null;
    throw error;
  }
  const { current, incoming, result, exportedBefore, effects, lineageTransition } = resolve;
  if (
    resolve.targetVersionId !== "main" ||
    resolve.sourceVersionId !== "main" ||
    resolve.paths.length !== 1 ||
    !current.present
  )
    return null;
  const note = (side: ParsedResolve["current"]) =>
    side.present &&
    side.objectId === current.objectId &&
    side.contentKind === "text" &&
    side.pathRef === 0;
  const successor = lineageTransition?.successor;
  return note(current) &&
    note(result) &&
    (!incoming.present || note(incoming)) &&
    (!exportedBefore?.present || note(exportedBefore)) &&
    (effects.length === 0 || (effects.length === 1 && effects[0]!.kind === "write")) &&
    (lineageTransition === null || successor?.contentKind === "richdoc")
    ? { objectId: current.objectId, path: resolve.paths[0]! }
    : null;
}

/** A retained conflict effect whose parent the hosted feed never serves, even on re-enrollment. */
export function hasServiceHostConflictEffect(
  storage: StorageContext,
  input: { workspaceId: string; objectId: string; path: string },
): boolean {
  const parents = storage.db
    .prepare(`SELECT parent.payload_json, parent.recorded_at_ms FROM sync_relay_log AS effect INDEXED BY ${CONFLICT_EFFECT_INDEX}
    JOIN sync_relay_log AS parent ON parent.workspace_id=effect.workspace_id AND parent.origin_id=effect.origin_id
      AND parent.origin_seq=effect.origin_seq-json_extract(effect.payload_json, '$.conflictEffectIndex')-1
    WHERE effect.workspace_id=? AND json_extract(effect.payload_json, '$.objectId')=? AND effect.relay_seq>?
      AND effect.op_kind='moment.append' AND json_type(effect.payload_json, '$.conflictId')='text'
      AND json_extract(effect.payload_json, '$.versionId')='main'
      AND length(json_extract(effect.payload_json, '$.conflictId'))>0
      AND json_type(effect.payload_json, '$.conflictEffectIndex')='integer' AND json_extract(effect.payload_json, '$.conflictEffectIndex')>=0
      AND parent.op_kind='conflict.resolve' AND json_extract(parent.payload_json, '$.targetVersionId')='main'
      AND json_extract(parent.payload_json, '$.conflictId')=json_extract(effect.payload_json, '$.conflictId')
      AND json_extract(parent.payload_json, '$.effects[' || json_extract(effect.payload_json, '$.conflictEffectIndex') || '].momentId')=
        json_extract(effect.payload_json, '$.momentId')`)
    .iterate(input.workspaceId, input.objectId, storage.getEpochLogFloor(input.workspaceId));
  for (const parent of parents) {
    const note = singleNoteResolve(String(parent.payload_json), {
      workspaceId: input.workspaceId,
      recordedAtMs: Number(parent.recorded_at_ms),
    });
    if (note?.objectId !== input.objectId || note.path !== input.path) return true;
  }
  return false;
}
