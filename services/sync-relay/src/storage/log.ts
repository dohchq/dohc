import { recordLayoutSnapshots, recordMomentLayouts } from "./layoutRevisions";
import { canvasListFolderOf } from "../canvasPaths";
import { CANVAS_LIST_FOLDER_INSERT_SQL } from "./canvasListFolders";
import {
  commitHostedSettlement,
  settlementCommitted,
  settlementReplacesUnacceptedSave,
  settlementResponseIdentifier,
} from "./hostedSettlement";
import { admitIncomingWebhookOpsInTransaction } from "./incomingWebhooks";
import { indexWorkReferenceSnapshot } from "./workReferenceSchema";
import { registerWorkReferencesInTransaction, updateWorkReferenceScopes } from "./workReferences";
import { type StorageContext } from "./context";
import { assertAccountStorageQuota } from "./accountPlans";
import { enforceWorkspaceIdentityInTransaction, assertWorkspaceQuota } from "./workspaces";
import {
  type SyncRelayLogInput,
  type AppendLogBatchGuardContext,
  type AppendLogBatchResult,
  type FetchLogPageResult,
  type SyncRelayLogRow,
  type SqliteDb,
} from "./types";
import { asRecord } from "@dohc/workspace-core";
import { SyncRelayConflictError, logBlobsMissing } from "./errors";
import {
  referencedBlobs,
  referencedBlobShas,
  versionIdFromVersionCreatePayload,
} from "./blobReferences";
import {
  recordLargeFileChangeInTransaction,
  recordNamedLargeFilesInTransaction,
} from "./largeFiles";
import {
  OBJECT_PATH_LEFT_SQL,
  OBJECT_PATH_UPSERT_SQL,
  OBJECT_SEEN_SQL,
  OBJECT_MOMENT_INSERT_SQL,
  REFUSED_CHANGE_INSERT_SQL,
  VERSION_SNAPSHOT_BLOB_INSERT_SQL,
  currentFileStatements,
  objectMomentFromMomentPayload,
  applyCurrentFileOp,
} from "./currentFiles";
import { rowToLogRow } from "./rows";
import { insertBrowserWakesInTransaction, type BrowserPostWakes } from "./chatWakes";
import { notifyDesktopReadiness } from "../desktopReadinessChanges";
import { forgetCollectionFilePresence } from "./collectionFilePresence";
import { forgetDeletedOrdinaryCheckpoints } from "./ordinaryActivationCheckpoint";
import { confirmLiveApplication } from "./liveApplicationAuthorship";
import { REFUSED_OP_KIND } from "./relayAdmission";
import { closeResolvedLineage } from "./liveDocumentAuthority";
import { parseConflictResolve } from "../conflictResolve";
import {
  parseLiveAuthorSnapshot,
  type LiveAuthorSnapshot,
} from "@dohc/live-session-contract/live-authorship";
import { MESSAGE_TOMBSTONE_OP_KIND, SHARE_MEMBER_ORIGIN_PREFIX } from "../relayLogInputs";
import { stableJsonStringify } from "../canonicalJson";
import { recordChatMessageAlerts } from "./chatMessageAlerts";
import { dropAnsweredPhoneAlerts } from "./pushDeliveries";
import { endReplacedCollections } from "./sharedCollections";
import { NO_LIVE_AUTHORITY } from "../relayWriteChanges";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { deletedAppendDigests, tombstoneForDeletedAppend } from "./messageDeletes";
import {
  bindStoppedNoteClient,
  endIdleRetireHold,
  isOwnerSaveOfStoppedNote,
  isOwnerSaveOfUnhostedNote,
  isResumedHostSave,
} from "./serviceHostEnrollment";

function withAdmittedChatName(
  op: SyncRelayLogInput,
  snapshot: LiveAuthorSnapshot,
): SyncRelayLogInput {
  const human = snapshot.find((author) => author.kind === "human");
  if (!human) throw new Error("named chat admission requires an account author");
  const payload = JSON.parse(op.payloadJson) as Record<string, unknown>;
  if (op.opKind === "chat.reaction.set" || payload.authorKind === "human") {
    payload.authorDisplayName = human.humanName;
    delete payload.authorOwnerDisplayName;
  } else {
    payload.authorOwnerDisplayName = human.humanName;
  }
  return { ...op, payloadJson: stableJsonStringify(payload), admittedAuthorSnapshot: snapshot };
}

const logPageStatements = new WeakMap<SqliteDb, ReturnType<SqliteDb["prepare"]>>();
const logCountStatements = new WeakMap<SqliteDb, ReturnType<SqliteDb["prepare"]>>();
// The rows a pull past a cursor serves. A held read counts the same rows.
const LOG_PAGE_ROWS = "FROM sync_relay_log WHERE workspace_id = ? AND relay_seq > ?";

const RECOVERY_MOMENT_PREFIX = "ydoc-recovery-moment-";
const INACTIVE_RECOVERY_MOMENT_PREFIX = "ydoc-inactive-recovery-";

function ydocRecovery(payloadJson: string) {
  let payload: Record<string, unknown> | null;
  try {
    payload = asRecord(JSON.parse(payloadJson));
  } catch {
    return null;
  }
  const metadata = asRecord(payload?.metadata);
  if (
    !payload ||
    typeof payload.momentId !== "string" ||
    typeof payload.objectId !== "string" ||
    payload.operation !== "write" ||
    (payload.payloadAfterContentKind != null && payload.payloadAfterContentKind !== "text") ||
    typeof metadata?.correlationId !== "string"
  )
    return null;
  const continuation = payload.momentId.startsWith(INACTIVE_RECOVERY_MOMENT_PREFIX);
  if (continuation) {
    if (payload.beforePresent !== "present" || typeof payload.beforeBlobSha256 !== "string")
      return null;
  } else if (
    !payload.momentId.startsWith(RECOVERY_MOMENT_PREFIX) ||
    (payload.beforePresent !== "absent" && payload.beforePresent !== "null")
  )
    return null;
  return {
    objectId: payload.objectId,
    momentId: payload.momentId,
    versionId: String(payload.versionId),
    before: continuation
      ? { path: String(payload.payloadBeforePath), sha256: payload.beforeBlobSha256 as string }
      : null,
    key: stableJsonStringify([
      payload.versionId,
      payload.objectId,
      payload.momentId,
      continuation ? payload.beforeBlobSha256 : null,
      payload.payloadAfterBlobSha256,
      payload.payloadAfterByteLength,
      metadata.correlationId,
    ]),
  };
}

export function appendLogBatch(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    ops: SyncRelayLogInput[];
    guard?: (context: AppendLogBatchGuardContext) => void;
    admit?: (ops: SyncRelayLogInput[]) => void;
    confirm?: (ops: SyncRelayLogInput[]) => void;
    fileParts?: boolean;
    workReferences?: {
      userId: string;
      references: readonly import("@dohc/workspace-engine-client/daemon").WorkReferenceMapping[];
      datasetAccess?: import("./workReferences").DatasetReferenceAccess;
    };
  },
): AppendLogBatchResult {
  const resolved: string[] = [];
  const result = storage.tx(
    () => appendLogBatchInTransaction(storage, input, resolved),
    chatAppend(input.ops) ? NO_LIVE_AUTHORITY : undefined,
  );
  for (const objectId of resolved) endIdleRetireHold(storage, input.workspaceId, objectId);
  return result;
}

// Chat ops that change no live authority: posts, replies and reactions, with
// their threads, decisions and attachments. Creating a Group still rechecks.
const CHAT_APPEND_KINDS = new Set([
  "chat.message.append",
  "chat.thread.create",
  "chat.reaction.set",
  "chat.decision.set",
  "chat.attachment.add",
]);
const chatAppend = (ops: readonly SyncRelayLogInput[]) =>
  ops.length > 0 && ops.every((op) => CHAT_APPEND_KINDS.has(op.opKind));

/** Internal append for callers already holding the relay write transaction. */
export function appendLogBatchInTransaction(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    ops: SyncRelayLogInput[];
    guard?: (context: AppendLogBatchGuardContext) => void;
    admit?: (ops: SyncRelayLogInput[]) => void;
    confirm?: (ops: SyncRelayLogInput[]) => void;
    workReferences?: {
      userId: string;
      references: readonly import("@dohc/workspace-engine-client/daemon").WorkReferenceMapping[];
      datasetAccess?: import("./workReferences").DatasetReferenceAccess;
    };
    /**
     * Only a message delete skips the quota. Its tombstone can free less than
     * its delete op adds, and a full workspace must still let a message go.
     */
    quotaExempt?: "message-delete";
    /**
     * Whether the owner's own engine reads files in parts. Only one that does may
     * name a file stored in parts, or write to a home that has one. Absent for
     * every other writer, which can do neither.
     */
    fileParts?: boolean;
  },
  resolved?: string[],
): AppendLogBatchResult {
  for (const op of input.ops) {
    if (!Number.isSafeInteger(op.recordedAtMs))
      throw new Error("recordedAtMs must be an integer in the safe wire range");
  }
  // Authorization re-verification under the write lock (see the interface
  // comment): BEGIN IMMEDIATE serializes writers, so a revoke committed
  // by another writer is either already visible here (guard throws, batch
  // rolls back) or must wait for this COMMIT — there is no in-between.
  input.guard?.({
    enforceWorkspaceIdentity: (identity) =>
      enforceWorkspaceIdentityInTransaction(storage, input.workspaceId, identity),
  });
  if (input.fileParts === false) storage.largeFiles.refuseOldReader(input.workspaceId);
  let inserted = 0;
  let skipped = 0;
  let addedLogBytes = 0;
  const newOps: SyncRelayLogInput[] = [];
  const maxStmt = storage.db.prepare(
    `SELECT COALESCE(MAX(origin_seq), -1) AS max_seq
         FROM sync_relay_log
         WHERE workspace_id = ? AND origin_id = ?`,
  );
  const existingStmt = storage.db.prepare(
    `SELECT relay_seq, op_kind, payload_json, recorded_at_ms, settlement_admission_json, admitted_author_snapshot_json
         FROM sync_relay_log
         WHERE workspace_id = ? AND origin_id = ? AND origin_seq = ?`,
  );
  // Read the current MAX(origin_seq) once, then track it locally: each
  // insert is exactly currentMax + 1, so re-querying per op (was N extra
  // SELECTs per batch) is unnecessary. Skipped ops leave it unchanged.
  let currentMax = Number(maxStmt.get(input.workspaceId, input.originId)?.max_seq ?? -1);
  const firstCreationStmt = storage.db.prepare(
    `SELECT l.relay_seq, l.payload_json
     FROM sync_relay_object_moments m JOIN sync_relay_log l ON l.relay_seq = m.relay_seq
     WHERE m.workspace_id = ? AND m.object_id = ? AND m.moment_id = ?
       AND l.op_kind = 'moment.append' AND l.relay_admission IS NULL
     ORDER BY m.relay_seq LIMIT 1`,
  );
  const changedStmt = storage.db.prepare(
    `SELECT 1 FROM sync_relay_object_moments WHERE workspace_id = ? AND object_id = ? AND relay_seq > ?
       AND moment_id NOT LIKE '${RECOVERY_MOMENT_PREFIX}%' AND moment_id NOT LIKE '${INACTIVE_RECOVERY_MOMENT_PREFIX}%'
     LIMIT 1`,
  );
  const placedStmt = storage.db.prepare(
    // CROSS JOIN starts from the object's few moments, not every file in the workspace.
    `SELECT 1 FROM sync_relay_object_moments m CROSS JOIN sync_relay_current_files f
       ON f.workspace_id = m.workspace_id AND f.version_id = m.version_id AND f.path = m.path AND f.state_relay_seq = m.relay_seq
     WHERE m.workspace_id = ? AND m.object_id = ? LIMIT 1`,
  );
  const continuesStmt = storage.db.prepare(
    `SELECT 1 FROM sync_relay_current_files f JOIN sync_relay_object_moments m
       ON m.workspace_id = f.workspace_id AND m.object_id = ? AND m.relay_seq = f.state_relay_seq
     WHERE f.workspace_id = ? AND f.version_id = ? AND f.path = ? AND f.blob_sha256 = ?`,
  );
  const duplicateRecovery = (op: SyncRelayLogInput) => {
    if (op.opKind !== "moment.append") return false;
    const recovery = ydocRecovery(op.payloadJson);
    if (!recovery) return false;
    const found = firstCreationStmt.get(input.workspaceId, recovery.objectId, recovery.momentId);
    const first = found && ydocRecovery(String(found.payload_json));
    if (!first || first.key !== recovery.key) return false;
    if (changedStmt.get(input.workspaceId, recovery.objectId, Number(found.relay_seq))) return true;
    if (!recovery.before) return placedStmt.get(input.workspaceId, recovery.objectId) !== undefined;
    return !continuesStmt.get(
      recovery.objectId,
      input.workspaceId,
      recovery.versionId,
      recovery.before.path,
      recovery.before.sha256,
    );
  };
  for (const inputOp of input.ops) {
    const admittedChat =
      input.originId.startsWith(SHARE_MEMBER_ORIGIN_PREFIX) &&
      (inputOp.opKind === "chat.message.append" || inputOp.opKind === "chat.reaction.set") &&
      inputOp.admittedAuthorSnapshot !== undefined;
    let op = admittedChat
      ? withAdmittedChatName(inputOp, inputOp.admittedAuthorSnapshot!)
      : inputOp;
    if (op.originSeq <= currentMax) {
      const existing = existingStmt.get(input.workspaceId, input.originId, op.originSeq);
      // Account names belong to the first admission, even after a rename.
      if (admittedChat && existing?.admitted_author_snapshot_json != null) {
        op = withAdmittedChatName(
          inputOp,
          parseLiveAuthorSnapshot(JSON.parse(String(existing.admitted_author_snapshot_json))),
        );
      }
      if (
        existing &&
        existing.op_kind === op.opKind &&
        existing.payload_json === op.payloadJson &&
        existing.settlement_admission_json ===
          (op.settlementAdmission === undefined ? null : JSON.stringify(op.settlementAdmission)) &&
        Number(existing.recorded_at_ms) === op.recordedAtMs
      ) {
        skipped += 1;
        continue;
      }
      // A deleted message's retry matches the append it replaced, by digest.
      const deleted =
        existing?.op_kind === MESSAGE_TOMBSTONE_OP_KIND && op.opKind === "chat.message.append"
          ? deletedAppendDigests(storage, Number(existing.relay_seq))
          : null;
      if (
        deleted &&
        op.settlementAdmission === undefined &&
        deleted.appendSha256 === sha256Hex(op.payloadJson) &&
        Number(existing!.recorded_at_ms) === op.recordedAtMs
      ) {
        skipped += 1;
        continue;
      }
      throw new SyncRelayConflictError(
        `origin_seq ${op.originSeq} already exists with different content`,
      );
    }
    if (op.originSeq !== currentMax + 1) {
      throw new SyncRelayConflictError(
        `origin_seq gap: expected ${currentMax + 1}, got ${op.originSeq}`,
      );
    }
    currentMax = op.originSeq;
    newOps.push(op);
    addedLogBytes += Buffer.byteLength(op.payloadJson, "utf8");
    if (op.admittedAuthorSnapshot !== undefined) {
      addedLogBytes += Buffer.byteLength(JSON.stringify(op.admittedAuthorSnapshot), "utf8");
    }
  }

  admitIncomingWebhookOpsInTransaction(storage, input.workspaceId, newOps, Date.now());
  input.admit?.(newOps);
  for (const op of newOps) {
    // Only the relay writes a refusal, and only as one.
    if ((op.opKind === REFUSED_OP_KIND) !== (op.relayAdmission === "refused")) {
      throw new Error(`${REFUSED_OP_KIND} rows are written only by the relay`);
    }
  }

  let batchCoordinates: Map<number, SyncRelayLogInput> | undefined;
  for (const op of newOps) {
    commitHostedSettlement(storage, op, input.workspaceId, input.originId);
    if (op.opKind === "live.audit.application") {
      batchCoordinates ??= new Map(newOps.map((entry) => [entry.originSeq, entry]));
      confirmLiveApplication(storage, op, input.workspaceId, input.originId, batchCoordinates);
    }
  }
  input.confirm?.(newOps);
  // A deleted message appended again at a new coordinate is stored as its
  // tombstone. No known path sends one; this keeps any other path closed.
  const deletedCopies = new Map<SyncRelayLogInput, (relaySeq: number) => void>();
  for (const [index, op] of newOps.entries()) {
    if (op.opKind !== "chat.message.append") continue;
    const tombstone = tombstoneForDeletedAppend(storage, input.workspaceId, op.payloadJson);
    if (!tombstone) continue;
    const stored = { ...op, opKind: MESSAGE_TOMBSTONE_OP_KIND, payloadJson: tombstone.payloadJson };
    newOps[index] = stored;
    deletedCopies.set(stored, tombstone.record);
  }
  const opBytes = (op: SyncRelayLogInput) =>
    Buffer.byteLength(op.payloadJson) +
    (op.admittedAuthorSnapshot === undefined
      ? 0
      : Buffer.byteLength(JSON.stringify(op.admittedAuthorSnapshot))) +
    (op.settlementAdmission === undefined
      ? 0
      : Buffer.byteLength(JSON.stringify(op.settlementAdmission)));
  const isDeleteMoment = (payloadJson: string) => {
    try {
      return asRecord(JSON.parse(payloadJson))?.operation === "delete";
    } catch {
      return false;
    }
  };
  const isAccountQuotaExempt = (op: SyncRelayLogInput) => {
    if (
      op.settlementAdmission !== undefined ||
      op.relayAdmission === "refused" ||
      op.opKind === REFUSED_OP_KIND ||
      op.opKind === MESSAGE_TOMBSTONE_OP_KIND ||
      op.opKind === "secret.file.delete" ||
      op.opKind === "conflict.resolve" ||
      op.opKind === "workspace.init" ||
      op.opKind.startsWith("live.audit.")
    )
      return true;
    return (
      op.opKind === "moment.append" &&
      (settlementCommitted(op) ||
        ydocRecovery(op.payloadJson) !== null ||
        isDeleteMoment(op.payloadJson))
    );
  };
  addedLogBytes = newOps.reduce((bytes, op) => bytes + opBytes(op), 0);
  const accountAddedLogBytes = newOps.reduce(
    (bytes, op) => (isAccountQuotaExempt(op) ? bytes : bytes + opBytes(op)),
    0,
  );
  if (!input.quotaExempt) {
    assertWorkspaceQuota(storage, input.workspaceId, addedLogBytes);
    if (accountAddedLogBytes > 0)
      assertAccountStorageQuota(storage, input.workspaceId, accountAddedLogBytes);
  }

  // Data-integrity gate: a log op must never be made
  // durable while it references a blob the relay does not hold. The blob
  // GC grace window covers the fresh PUT->POST gap, but not an old blob
  // that ages past the grace, nor a blob GC'd after a failed /log that a
  // retry then re-references via /blobs/have. Validate every referenced
  // sha IN THIS SAME transaction, before inserting: SQLite serializes
  // writers (BEGIN IMMEDIATE), so a concurrent GC cannot delete a checked
  // blob between this probe and the insert that pins it. Only new ops are
  // checked -- a skipped idempotent duplicate is already durable and its
  // blobs were validated at first append. Any missing blob rejects the
  // whole batch atomically (no partial append) with a retryable error the
  // client resolves by re-uploading and re-posting.
  // Files by digest, with the objects they belong to, and what must be here whole.
  const named = new Set<string>();
  const files = new Map<string, Set<string>>();
  const whole = new Set<string>();
  for (const op of newOps) {
    if (op.settlementAdmission?.status === "refused") continue;
    for (const { sha256, file, objectId } of referencedBlobs(op.opKind, op.payloadJson, {
      workspaceId: input.workspaceId,
      recordedAtMs: op.recordedAtMs,
    })) {
      named.add(sha256);
      if (!file) whole.add(sha256);
      else files.set(sha256, (files.get(sha256) ?? new Set()).add(objectId));
    }
  }
  if (named.size > 0) {
    const { large, refused } = storage.largeFiles.named(
      input.workspaceId,
      [...files.keys()],
      input.fileParts === true,
    );
    const inParts = new Set(large);
    const unusable = new Set([
      ...refused,
      ...storage
        .missingBlobs(input.workspaceId, [...named])
        .filter((sha256) => whole.has(sha256) || !inParts.has(sha256)),
    ]);
    // In the order the operations name them.
    if (unusable.size > 0)
      throw logBlobsMissing([...named].filter((sha256) => unusable.has(sha256)));
    if (large.length > 0)
      recordNamedLargeFilesInTransaction(
        storage.db,
        input.workspaceId,
        large.map((sha256) => [sha256, files.get(sha256)!]),
      );
  }

  const closedAtMs = Date.now();
  for (const op of newOps) {
    if (
      op.opKind !== "conflict.resolve" ||
      op.settlementAdmission?.status === "refused" ||
      op.relayAdmission !== undefined
    )
      continue;
    const resolve = parseConflictResolve(op.payloadJson, {
      workspaceId: input.workspaceId,
      recordedAtMs: op.recordedAtMs,
    });
    if (!resolve.lineageTransition || !resolve.current.present) continue;
    closeResolvedLineage(
      storage,
      {
        workspaceId: input.workspaceId,
        mainVersionId: resolve.targetVersionId,
        objectId: resolve.current.objectId,
        lineageClaimId: resolve.lineageTransition.predecessorClaimId,
      },
      closedAtMs,
    );
    resolved?.push(resolve.current.objectId);
  }

  const insertStmt = storage.db.prepare(
    `INSERT INTO sync_relay_log (
          workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, admitted_author_snapshot_json, settlement_admission_json,
          relay_admission
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const objectPathStmt = storage.db.prepare(OBJECT_PATH_UPSERT_SQL);
  const objectLeftStmt = storage.db.prepare(OBJECT_PATH_LEFT_SQL);
  const refusedStmt = storage.db.prepare(REFUSED_CHANGE_INSERT_SQL);
  const objectSeenStmt = storage.db.prepare(OBJECT_SEEN_SQL);
  const objectMomentStmt = storage.db.prepare(OBJECT_MOMENT_INSERT_SQL);
  const canvasListFolderStmt = storage.db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL);
  const versionSnapshotBlobStmt = storage.db.prepare(VERSION_SNAPSHOT_BLOB_INSERT_SQL);
  const currentFileStmt = currentFileStatements(storage.db);
  const owner = input.workReferences?.userId;
  const chatMessages: number[] = [];
  const decisions: string[] = [];
  const ownerEdits: Array<{ userId: string; payloadJson: string; authors: LiveAuthorSnapshot }> =
    [];
  for (const op of newOps) {
    const result = insertStmt.run(
      input.workspaceId,
      input.originId,
      op.originSeq,
      op.opKind,
      op.payloadJson,
      op.recordedAtMs,
      op.admittedAuthorSnapshot === undefined ? null : JSON.stringify(op.admittedAuthorSnapshot),
      op.settlementAdmission === undefined ? null : JSON.stringify(op.settlementAdmission),
      op.relayAdmission ?? null,
    );
    inserted += 1;
    deletedCopies.get(op)?.(Number(result.lastInsertRowid));
    // A departed publication must move neither projection: either one
    // alone would bring the document back where it no longer is.
    if (op.settlementAdmission?.status === "refused" || op.relayAdmission !== undefined) continue;
    if (duplicateRecovery(op)) {
      refusedStmt.run(Number(result.lastInsertRowid));
      continue;
    }
    if (op.opKind === "chat.message.append") chatMessages.push(Number(result.lastInsertRowid));
    if (op.opKind === "chat.decision.set") decisions.push(op.payloadJson);
    if (op.opKind === "ydoc.update" && owner !== undefined && op.admittedAuthorSnapshot)
      ownerEdits.push({
        userId: owner,
        payloadJson: op.payloadJson,
        authors: op.admittedAuthorSnapshot,
      });
    if (op.opKind === "version.create")
      indexWorkReferenceSnapshot(
        storage.db,
        input.workspaceId,
        op.payloadJson,
        Number(result.lastInsertRowid),
      );
    const replacesStoredFile = () => {
      if (op.opKind !== "moment.append") return false;
      if (settlementReplacesUnacceptedSave(storage, op, input.originId)) return true;
      if (owner === undefined)
        return isResumedHostSave(storage, {
          workspaceId: input.workspaceId,
          originId: input.originId,
          payloadJson: op.payloadJson,
        });
      const ownerSave = {
        workspaceId: input.workspaceId,
        userId: owner,
        payloadJson: op.payloadJson,
        recordedAtMs: op.recordedAtMs,
      };
      return (
        isOwnerSaveOfStoppedNote(storage, ownerSave) ||
        isOwnerSaveOfUnhostedNote(storage, ownerSave)
      );
    };
    // Keep "which moment produced this content?" answerable, which is what a
    // proposal's base resolves to at accept.
    const moment =
      op.opKind === "moment.append" ? objectMomentFromMomentPayload(op.payloadJson) : null;
    if (moment) {
      if (moment.versionId === "main") objectSeenStmt.run(input.workspaceId, moment.objectId);
      updateWorkReferenceScopes(
        storage,
        input.workspaceId,
        moment.objectId,
        moment.versionId,
        moment.path,
      );
      if (moment.versionId === "main" && moment.path !== null)
        notifyDesktopReadiness(storage, { workspaceId: input.workspaceId, path: moment.path });
      if (moment.versionId === "main") forgetCollectionFilePresence(storage, input.workspaceId);
      if (moment.versionId === "main" && moment.deleted)
        forgetDeletedOrdinaryCheckpoints(storage, input.workspaceId, moment.objectId);
      objectMomentStmt.run(
        input.workspaceId,
        moment.objectId,
        Number(result.lastInsertRowid),
        moment.momentId,
        moment.versionId,
        moment.path,
        moment.blobSha256,
        moment.contentKind,
        moment.byteLength,
        moment.recordedAtMs,
      );
    }
    if (op.opKind === "version.create") {
      const versionId = versionIdFromVersionCreatePayload(op.payloadJson);
      if (versionId) {
        recordLayoutSnapshots(storage.db, input.workspaceId, op.payloadJson);
        const shas = referencedBlobShas(op.opKind, op.payloadJson, {
          workspaceId: input.workspaceId,
          recordedAtMs: op.recordedAtMs,
        });
        for (const sha256 of new Set(shas)) {
          versionSnapshotBlobStmt.run(
            input.workspaceId,
            Number(result.lastInsertRowid),
            versionId,
            sha256,
          );
        }
      }
    }
    const did = applyCurrentFileOp(
      currentFileStmt,
      input.workspaceId,
      op.opKind,
      op.payloadJson,
      Number(result.lastInsertRowid),
      storage.largeFiles,
      replacesStoredFile,
    );
    if (did?.taken) {
      const { left, at, objectId } = did.taken;
      for (const path of [left, at])
        if (path) objectLeftStmt.run(input.workspaceId, path, at ? objectId : null);
      if (at && objectId)
        objectPathStmt.run(input.workspaceId, objectId, at, Number(result.lastInsertRowid));
      if (at) {
        const listFolder = canvasListFolderOf(at);
        if (listFolder) canvasListFolderStmt.run(input.workspaceId, listFolder);
        endReplacedCollections(storage, input.workspaceId, at, Number(result.lastInsertRowid));
      }
    }
    if (did?.large)
      recordLargeFileChangeInTransaction(storage.db, Number(result.lastInsertRowid), did.large);
    if (did?.refused) refusedStmt.run(Number(result.lastInsertRowid));
    if (moment)
      recordMomentLayouts(storage.db, input.workspaceId, moment, {
        payloadJson: op.payloadJson,
        relaySeq: Number(result.lastInsertRowid),
      });
  }
  // A batch that took the workspace over rolls back.
  if (newOps.length > 0 && !input.quotaExempt)
    assertWorkspaceQuota(storage, input.workspaceId, 0, { afterWrite: true });
  // Answers first, so the alerts they end leave their places to this batch's new ones.
  dropAnsweredPhoneAlerts(storage, input.workspaceId, decisions, Date.now());
  for (const relaySeq of chatMessages) recordChatMessageAlerts(storage, relaySeq);
  for (const edit of ownerEdits)
    bindStoppedNoteClient(storage, { workspaceId: input.workspaceId, ...edit });
  const settlementRefusals = input.ops
    .filter((op) => op.settlementAdmission?.status === "refused")
    .map((op) => ({
      originId: input.originId,
      originSeq: op.originSeq,
      momentId: settlementResponseIdentifier(
        (JSON.parse(op.payloadJson) as Record<string, unknown>).momentId,
      ),
      settlementId: op.settlementAdmission!.settlementId,
      reason: "authorship-mismatch",
    }));
  const registeredReferences = input.workReferences
    ? registerWorkReferencesInTransaction(storage, {
        workspaceId: input.workspaceId,
        ...input.workReferences,
        deferMissing: true,
      })
    : [];
  return {
    inserted,
    skipped,
    currentMaxOriginSeq: currentMax,
    ...(registeredReferences.length ? { registeredReferences } : {}),
    ...(settlementRefusals.length ? { settlementRefusals } : {}),
  };
}

export function maxOriginSeq(
  storage: StorageContext,
  workspaceId: string,
  originId: string,
): number {
  const row = storage.db
    .prepare(
      `SELECT COALESCE(MAX(origin_seq), -1) AS max_seq
         FROM sync_relay_log WHERE workspace_id = ? AND origin_id = ?`,
    )
    .get(workspaceId, originId);
  return Number(row?.max_seq ?? -1);
}

export function fetchLogPage(
  storage: StorageContext,
  input: {
    workspaceId: string;
    sinceRelaySeq: number;
    limit: number;
  },
): FetchLogPageResult {
  let statement = logPageStatements.get(storage.db);
  if (!statement) {
    statement = storage.db.prepare(
      `SELECT workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, relay_seq, admitted_author_snapshot_json, settlement_admission_json, relay_admission
         ${LOG_PAGE_ROWS}
         ORDER BY relay_seq
         LIMIT ?`,
    );
    logPageStatements.set(storage.db, statement);
  }
  const rows = statement.all(input.workspaceId, input.sinceRelaySeq, input.limit + 1);
  const pageRows = rows.slice(0, input.limit).map(rowToLogRow);
  const last = pageRows[pageRows.length - 1];
  return {
    rows: pageRows,
    nextCursor: last?.relaySeq ?? input.sinceRelaySeq,
    hasMore: rows.length > input.limit,
  };
}

/** Whether a pull of `count` rows past the cursor would report more. */
export function logHasMoreThan(
  storage: StorageContext,
  input: {
    workspaceId: string;
    sinceRelaySeq: number;
    count: number;
  },
): boolean {
  let statement = logCountStatements.get(storage.db);
  if (!statement) {
    statement = storage.db.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT 1 ${LOG_PAGE_ROWS} ORDER BY relay_seq LIMIT ?)`,
    );
    logCountStatements.set(storage.db, statement);
  }
  return (
    Number(statement.get(input.workspaceId, input.sinceRelaySeq, input.count + 1)?.n) > input.count
  );
}

/** Newest first: the rows above `afterRelaySeq`, and below `beforeRelaySeq` when it is set. */
export function fetchLogPageDescending(
  storage: StorageContext,
  input: {
    workspaceId: string;
    afterRelaySeq: number;
    beforeRelaySeq: number | null;
    limit: number;
  },
): SyncRelayLogRow[] {
  return storage.db
    .prepare(
      `SELECT workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, relay_seq, admitted_author_snapshot_json, settlement_admission_json, relay_admission
         FROM sync_relay_log
         WHERE workspace_id = ? AND relay_seq > ? AND relay_seq < ?
         ORDER BY relay_seq DESC
         LIMIT ?`,
    )
    .all(
      input.workspaceId,
      input.afterRelaySeq,
      input.beforeRelaySeq ?? Number.MAX_SAFE_INTEGER,
      input.limit,
    )
    .map(rowToLogRow);
}

export function fetchLogCoordinate(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    originSeq: number;
  },
): SyncRelayLogRow | null {
  const row = storage.db
    .prepare(
      `SELECT workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, relay_seq, admitted_author_snapshot_json, settlement_admission_json, relay_admission
         FROM sync_relay_log
         WHERE workspace_id = ? AND origin_id = ? AND origin_seq = ?`,
    )
    .get(input.workspaceId, input.originId, input.originSeq);
  return row ? rowToLogRow(row) : null;
}

export function hasRefusedSettlement(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    originSeq: number;
    settlementId: string;
    momentId: string;
    reason: string;
  },
): boolean {
  return (
    storage.db
      .prepare(`SELECT 1 FROM sync_relay_log
    WHERE workspace_id=? AND origin_id=? AND origin_seq<? AND op_kind='moment.append'
      AND json_extract(settlement_admission_json,'$.status')='refused'
      AND json_extract(settlement_admission_json,'$.settlementId')=?
      AND json_extract(settlement_admission_json,'$.reason')=?
      AND json_extract(payload_json,'$.momentId')=? LIMIT 1`)
      .get(
        input.workspaceId,
        input.originId,
        input.originSeq,
        input.settlementId,
        input.reason,
        input.momentId,
      ) !== undefined
  );
}

export const CHAT_HISTORY_SCAN_WINDOW = 2_000;
export const CHAT_HISTORY_SCAN_BYTES = 4 * 1024 * 1024;
// The rows a chat page keeps. idx_sync_relay_log_chat_messages holds the same kinds.
const CHAT_PAGE_KINDS =
  "op_kind IN ('chat.message.append', 'chat.message.tombstone', 'chat.message.delete')";

export interface ChatPageInput {
  workspaceId: string;
  cursor: number | null;
  direction: "older" | "newer";
  limit: number;
  /**
   * The server checked that the reader may read every Group, as the home's
   * owner may. Older pages then scan chat rows alone. Anyone else's cursors
   * would show them where chats they can't read have messages.
   */
  everyGroup?: boolean;
}

/**
 * A page of the messages in a channel's threads: those whose first create
 * names the channel. With `authorUserId`, only that account's messages, picked
 * before the limit, so a page cut at the limit ends at that account's own
 * message.
 */
export function fetchChatMessages(
  storage: StorageContext,
  input: ChatPageInput & {
    channelWireId: string;
    authorUserId?: string;
  },
): FetchLogPageResult & { latestCursor: number } {
  return fetchPlacedMessages(
    storage,
    input,
    { sql: "json_extract(create_json, '$.channelWireId') = ?", params: [input.channelWireId] },
    input.authorUserId,
  );
}

/** A page of the messages in every channel's threads. The caller checks which channels the reader reaches. */
export function fetchChannelMessages(
  storage: StorageContext,
  input: ChatPageInput,
): FetchLogPageResult & { latestCursor: number } {
  return fetchPlacedMessages(storage, input, {
    sql: "json_extract(create_json, '$.channelWireId') IS NOT NULL",
    params: [],
  });
}

/**
 * A page of the messages in a file's Comment threads: those whose first
 * create binds the file's object, or its path. The caller checks each
 * thread's binding again.
 */
export function fetchCommentMessages(
  storage: StorageContext,
  input: ChatPageInput & {
    objectId: string;
    path: string;
  },
): FetchLogPageResult & { latestCursor: number } {
  return fetchPlacedMessages(storage, input, {
    sql: "(json_extract(create_json, '$.linkedObjectId') = ? OR json_extract(create_json, '$.linkedPath') = ?)",
    params: [input.objectId, input.path],
  });
}

/** A page of one thread's messages. The caller checks where the thread is. */
export function fetchThreadMessages(
  storage: StorageContext,
  input: ChatPageInput & {
    threadId: string;
  },
): FetchLogPageResult & { latestCursor: number } {
  return fetchPlacedMessages(storage, input, { sql: "thread_id = ?", params: [input.threadId] });
}

// The messages of one scan window whose thread's first create matches `place`,
// with deleted messages and the deletes an open follow learns them from.
// A window holds rows of every kind, so its cursors say nothing about chats the
// reader can't see. Only `everyGroup` narrows an older one to chat rows. A newer
// one never narrows: a browser reads its Group list again when its follow moves,
// and a new Group has no message yet.
function fetchPlacedMessages(
  storage: StorageContext,
  input: ChatPageInput,
  place: { sql: string; params: string[] },
  authorUserId?: string,
): FetchLogPageResult & { latestCursor: number } {
  const chatOnly =
    input.everyGroup === true && input.direction === "older" && authorUserId === undefined;
  const read = () => readPlacedMessages(storage, input, place, authorUserId, chatOnly);
  // The end of the log, the window and its messages come from one moment.
  return chatOnly ? storage.readShareTx(read) : read();
}

function readPlacedMessages(
  storage: StorageContext,
  input: ChatPageInput,
  place: { sql: string; params: string[] },
  authorUserId: string | undefined,
  chatOnly: boolean,
): FetchLogPageResult & { latestCursor: number } {
  const older = input.direction === "older";
  // Named, because SQLite can pass over it once the log has statistics.
  const chatIndex = chatOnly ? "INDEXED BY idx_sync_relay_log_chat_messages" : "";
  // A chat window can end before the log does, and the reader follows from the end of the log.
  const latest = chatOnly ? (input.cursor ?? storage.shareLogHead(input.workspaceId)) : null;
  const coordinates = storage.db
    .prepare(`SELECT relay_seq, octet_length(payload_json) AS payload_bytes FROM sync_relay_log ${chatIndex}
    WHERE workspace_id = ? ${chatOnly ? `AND ${CHAT_PAGE_KINDS}` : ""}
      ${input.cursor === null ? "" : `AND relay_seq ${older ? "<" : ">"} ?`}
    ORDER BY relay_seq ${older ? "DESC" : "ASC"} LIMIT ?`)
    .iterate(
      input.workspaceId,
      ...(input.cursor === null ? [] : [input.cursor]),
      CHAT_HISTORY_SCAN_WINDOW,
    );
  const window: number[] = [];
  let payloadBytes = 0,
    byteLimited = false;
  for (const row of coordinates) {
    const bytes = Number(row.payload_bytes);
    if (window.length > 0 && payloadBytes + bytes > CHAT_HISTORY_SCAN_BYTES) {
      byteLimited = true;
      break;
    }
    window.push(Number(row.relay_seq));
    payloadBytes += bytes;
    if (payloadBytes >= CHAT_HISTORY_SCAN_BYTES) {
      byteLimited = true;
      break;
    }
  }
  if (window.length === 0)
    return {
      rows: [],
      nextCursor: input.cursor ?? 0,
      latestCursor: latest ?? input.cursor ?? 0,
      hasMore: false,
    };
  const first = window[0]!,
    edge = window[window.length - 1]!;
  const matches = storage.db
    .prepare(`WITH window_messages AS MATERIALIZED (
      SELECT m.* FROM sync_relay_log m ${chatIndex}
      WHERE m.workspace_id = ? AND m.relay_seq BETWEEN ? AND ?
        AND m.${CHAT_PAGE_KINDS}
        AND json_valid(m.payload_json)
        ${authorUserId === undefined ? "" : "AND json_extract(m.payload_json, '$.authorUserId') = ?"}
    ), window_threads AS MATERIALIZED (
      SELECT DISTINCT json_extract(payload_json, '$.threadId') AS thread_id FROM window_messages
    ), thread_creates AS MATERIALIZED (
      SELECT w.thread_id, (SELECT t.payload_json FROM sync_relay_log t
        WHERE t.workspace_id = ? AND t.op_kind = 'chat.thread.create' AND json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.threadId') = w.thread_id
        ORDER BY t.relay_seq LIMIT 1) AS create_json
      FROM window_threads w
    ), placed_threads AS MATERIALIZED (
      SELECT thread_id FROM thread_creates WHERE ${place.sql}
    )
    SELECT * FROM window_messages
    WHERE json_extract(payload_json, '$.threadId') IN (SELECT thread_id FROM placed_threads)
    ORDER BY relay_seq ${older ? "DESC" : "ASC"} LIMIT ?`)
    .all(
      input.workspaceId,
      Math.min(first, edge),
      Math.max(first, edge),
      ...(authorUserId === undefined ? [] : [authorUserId]),
      input.workspaceId,
      ...place.params,
      input.limit + 1,
    );
  const rows = matches.slice(0, input.limit).map(rowToLogRow);
  const truncated = matches.length > input.limit;
  return {
    rows,
    nextCursor: truncated ? rows[rows.length - 1]!.relaySeq : edge,
    latestCursor: latest ?? Math.max(first, edge),
    hasMore: truncated || byteLimited || window.length === CHAT_HISTORY_SCAN_WINDOW,
  };
}

// A deleted message keeps its coordinate as a tombstone, so a retry finds it.
// Keep the `+` before relay_seq. Without it SQLite walks the whole workspace log,
// file changes included, to avoid a sort. With it SQLite reads only this sender's rows.
export function fetchChatMessage(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    messageId: string;
  },
): SyncRelayLogRow | null {
  const row = storage.db
    .prepare(`SELECT * FROM sync_relay_log
    WHERE workspace_id = ? AND origin_id = ? AND op_kind IN ('chat.message.append', 'chat.message.tombstone')
      AND json_extract(payload_json, '$.messageId') = ? ORDER BY +relay_seq LIMIT 1`)
    .get(input.workspaceId, input.originId, input.messageId);
  return row ? rowToLogRow(row) : null;
}

export function hasThreadMessage(
  storage: StorageContext,
  workspaceId: string,
  threadId: string,
  messageId: string,
): boolean {
  return (
    storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_log
         WHERE workspace_id = ? AND op_kind = 'chat.message.append' AND relay_admission IS NULL
           AND json_valid(payload_json)
           AND json_extract(payload_json, '$.threadId') = ?
           AND json_extract(payload_json, '$.messageId') = ?
         LIMIT 1`,
      )
      .get(workspaceId, threadId, messageId) !== undefined
  );
}

function readBrowserChatBinding(
  storage: StorageContext,
  input: { workspaceId: string; originId: string; messageId: string },
): { requestHash: string; threadId: string } | null {
  const row = storage.db
    .prepare(
      `SELECT request_hash, thread_id FROM sync_relay_browser_chat_bindings
       WHERE workspace_id = ? AND origin_id = ? AND message_id = ?`,
    )
    .get(input.workspaceId, input.originId, input.messageId) as
    | { request_hash: string; thread_id: string }
    | undefined;
  return row ? { requestHash: row.request_hash, threadId: row.thread_id } : null;
}

export function lookupBrowserChatBinding(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    messageId: string;
    requestHash: string;
    guard?: () => void;
  },
): { threadId: string } | null {
  return storage.tx(() => {
    const existing = fetchChatMessage(storage, input);
    const binding = existing ? readBrowserChatBinding(storage, input) : null;
    if (!existing || !binding) return null;
    input.guard?.();
    if (binding.requestHash !== input.requestHash)
      throw new SyncRelayConflictError("retry changes browser chat request");
    return { threadId: binding.threadId };
  }, NO_LIVE_AUTHORITY);
}

export function appendBrowserChatBatch(
  storage: StorageContext,
  input: {
    workspaceId: string;
    originId: string;
    messageId: string;
    ops: SyncRelayLogInput[];
    guard?: (context: AppendLogBatchGuardContext) => void;
    requestHash?: string;
    retryGuard?: () => void;
    wakes?: BrowserPostWakes;
  },
): AppendLogBatchResult {
  return storage.tx(
    () => {
      const existing = fetchChatMessage(storage, input);
      if (existing && input.requestHash !== undefined) {
        const binding = readBrowserChatBinding(storage, input);
        if (binding !== null) {
          input.retryGuard?.();
          if (binding.requestHash !== input.requestHash)
            throw new SyncRelayConflictError("retry changes browser chat request");
          return {
            inserted: 0,
            skipped: input.ops.length,
            currentMaxOriginSeq: existing.originSeq,
          };
        }
      }
      const storedPayload = existing
        ? (JSON.parse(existing.payloadJson) as Record<string, unknown>)
        : null;
      if (existing) {
        const previous = fetchLogCoordinate(storage, {
          ...input,
          originSeq: existing.originSeq - 1,
        });
        const createdThread =
          previous?.opKind === "chat.thread.create" &&
          (JSON.parse(previous.payloadJson) as { threadId?: unknown }).threadId ===
            (JSON.parse(existing.payloadJson) as { threadId?: unknown }).threadId;
        if (input.ops.length !== (createdThread ? 2 : 1)) {
          throw new SyncRelayConflictError("retry changes thread creation");
        }
      }
      const firstSequence = existing
        ? existing.originSeq - input.ops.length + 1
        : Number(
            storage.db
              .prepare(
                `SELECT COALESCE(MAX(origin_seq), -1) AS seq FROM sync_relay_log WHERE workspace_id = ? AND origin_id = ?`,
              )
              .get(input.workspaceId, input.originId)?.seq ?? -1,
          ) + 1;
      const ops = input.ops.map((op, index) => {
        const payload = JSON.parse(op.payloadJson) as Record<string, unknown>;
        const recordedAtMs = existing?.recordedAtMs ?? op.recordedAtMs;
        return {
          ...op,
          originSeq: firstSequence + index,
          recordedAtMs,
          payloadJson: JSON.stringify({
            ...payload,
            createdAtMs: recordedAtMs,
            ...("linkedAtMs" in payload ? { linkedAtMs: recordedAtMs } : {}),
            ...(storedPayload && op.opKind === "chat.message.append"
              ? payload.authorKind === "human"
                ? { authorDisplayName: storedPayload.authorDisplayName }
                : { authorOwnerDisplayName: storedPayload.authorOwnerDisplayName }
              : {}),
          }),
        };
      });
      const result = appendLogBatchInTransaction(storage, { ...input, ops });
      if (!existing && input.requestHash !== undefined && result.inserted > 0) {
        const saved = fetchChatMessage(storage, input);
        const threadId = saved
          ? (JSON.parse(saved.payloadJson) as { threadId?: unknown }).threadId
          : null;
        if (saved && typeof threadId === "string") {
          storage.db
            .prepare(
              `INSERT INTO sync_relay_browser_chat_bindings
               (workspace_id, origin_id, message_id, request_hash, thread_id, relay_seq)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.workspaceId,
              input.originId,
              input.messageId,
              input.requestHash,
              threadId,
              saved.relaySeq,
            );
        }
      }
      if (!existing && input.wakes && result.inserted > 0)
        insertBrowserWakesInTransaction(storage, {
          ...input.wakes,
          workspaceId: input.workspaceId,
          messageId: input.messageId,
        });
      return result;
    },
    chatAppend(input.ops) ? NO_LIVE_AUTHORITY : undefined,
  );
}
