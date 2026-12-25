import {
  type WorkspaceSyncIdentity,
  type WorkspaceBootstrap,
  type VerifyWorkspaceIdentityResult,
  type ClaimWorkspaceIdentityResult,
  type InspectWorkspaceIdentityRotationResult,
  type RotateWorkspaceIdentityResult,
  type EnforceWorkspaceIdentityResult,
} from "./types";
import { type RelayStore, type StorageContext } from "./context";
import { SyncRelayQuotaExceededError } from "./errors";
import { forgetCollectionFilePresence } from "./collectionFilePresence";
import { forgetSupersededOrdinaryCheckpoints } from "./ordinaryActivationCheckpoint";
import { workspaceHasLiveNote } from "./liveDocumentAuthority";
import { workspaceHasUnwrittenLivePause } from "./liveRoomPauses";

function workspaceIdentityFromRow(row: Record<string, unknown>): WorkspaceSyncIdentity | null {
  const replicationEpoch = row.replication_epoch;
  const streamIdentity = row.stream_identity;
  if (replicationEpoch == null && streamIdentity == null) return null;
  if (typeof replicationEpoch !== "string" || typeof streamIdentity !== "string") {
    throw new Error("sync relay workspace identity is partially populated");
  }
  return { replicationEpoch, streamIdentity };
}

/** The one dataset revision an intake workspace hosts, fixed when it is created. */
export interface IntakePin {
  datasetId: string;
  revisionSha256: string;
}

/** Whether an account, or a workspace it owned, is being deleted. */
export interface AccountFence {
  account(userId: string): boolean;
  workspace(workspaceId: string): boolean;
}

/**
 * Who owns each workspace, and claiming one. An account being deleted owns
 * nothing, and a deleted workspace has no owner and can't be claimed again.
 * Neither answer opens a transaction: inside a caller's transaction they read
 * its snapshot, so a write that acts on one asks again inside the transaction
 * that writes.
 */
export interface Workspaces {
  /** The account that may act as Owner now, or null. */
  owner(workspaceId: string): string | null;
  isOwnedBy(workspaceId: string, userId: string): boolean;
  /** The pin of an intake workspace, or null for an ordinary one. */
  intake(workspaceId: string): IntakePin | null;
  /**
   * Creates the workspace for its first owner, in a transaction of its own,
   * with its intake pin if it has one. A retry must repeat the same pin.
   */
  claim(input: {
    workspaceId: string;
    ownerUserId: string;
    createdAtMs: number;
    intake?: IntakePin;
  }): "created" | "owned" | "not-owner" | "conflict";
}

/** What a route needs to ask whether an account owns a workspace. */
export type WorkspaceOwnerCheck = { readonly workspaces: Pick<Workspaces, "isOwnedBy"> };

/**
 * `admit` refuses a new ordinary workspace its owner has no room for. An intake
 * workspace, or a retry of a claim that landed, doesn't ask.
 */
export function createWorkspaces(
  store: RelayStore,
  fence: AccountFence,
  admit?: (ownerUserId: string) => void,
): Workspaces {
  const owner = (workspaceId: string): string | null => {
    if (fence.workspace(workspaceId)) return null;
    const row = store.db
      .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?")
      .get(workspaceId);
    const ownerUserId = row ? String(row.owner_user_id) : null;
    return ownerUserId === null || fence.account(ownerUserId) ? null : ownerUserId;
  };
  const intake = (workspaceId: string): IntakePin | null => {
    const row = store.db
      .prepare(
        "SELECT dataset_id, revision_sha256 FROM sync_relay_intake_scopes WHERE workspace_id = ?",
      )
      .get(workspaceId);
    return row
      ? { datasetId: String(row.dataset_id), revisionSha256: String(row.revision_sha256) }
      : null;
  };
  return {
    owner,
    isOwnedBy: (workspaceId, userId) => owner(workspaceId) === userId,
    intake,
    claim: (input) =>
      store.tx(() => {
        if (fence.account(input.ownerUserId) || fence.workspace(input.workspaceId))
          return "not-owner";
        const existing = store.db
          .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?")
          .get(input.workspaceId);
        if (typeof existing?.owner_user_id === "string") {
          if (existing.owner_user_id !== input.ownerUserId) return "not-owner";
          const pin = intake(input.workspaceId);
          return pin?.datasetId === input.intake?.datasetId &&
            pin?.revisionSha256 === input.intake?.revisionSha256
            ? "owned"
            : "conflict";
        }
        if (!input.intake) admit?.(input.ownerUserId);
        store.db
          .prepare(
            `INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms)
               VALUES (?, ?, ?)`,
          )
          .run(input.workspaceId, input.ownerUserId, Math.trunc(input.createdAtMs));
        if (input.intake)
          store.db
            .prepare("INSERT INTO sync_relay_intake_scopes VALUES (?, ?, ?)")
            .run(input.workspaceId, input.intake.datasetId, input.intake.revisionSha256);
        return "created";
      }),
  };
}

export function getWorkspaceIdentity(
  storage: StorageContext,
  workspaceId: string,
): WorkspaceSyncIdentity | null {
  const row = storage.db
    .prepare(
      `SELECT replication_epoch, stream_identity
         FROM sync_relay_workspaces
         WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  if (row === undefined) return null;
  const replicationEpoch = row.replication_epoch;
  const streamIdentity = row.stream_identity;
  if (replicationEpoch == null && streamIdentity == null) return null;
  if (typeof replicationEpoch !== "string" || typeof streamIdentity !== "string") {
    throw new Error("sync relay workspace identity is partially populated");
  }
  return { replicationEpoch, streamIdentity };
}

export function getWorkspaceBootstrap(
  storage: StorageContext,
  workspaceId: string,
): WorkspaceBootstrap {
  const row = storage.db
    .prepare(
      `SELECT replication_epoch, stream_identity,
                EXISTS(
                  SELECT 1 FROM sync_relay_log
                  WHERE sync_relay_log.workspace_id = sync_relay_workspaces.workspace_id
                    AND sync_relay_log.relay_seq >
                      COALESCE(sync_relay_workspaces.epoch_log_floor, 0)
                  LIMIT 1
                ) AS has_content
         FROM sync_relay_workspaces
         WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  if (row === undefined) throw new Error("workspace does not exist");
  const hasContent = row.has_content;
  if (hasContent !== 0 && hasContent !== 1) {
    throw new Error("sync relay workspace content state is invalid");
  }
  return {
    hasContent: hasContent === 1,
    identity: workspaceIdentityFromRow(row),
  };
}

export function getEpochLogFloor(storage: StorageContext, workspaceId: string): number {
  const row = storage.db
    .prepare(
      `SELECT epoch_log_floor
         FROM sync_relay_workspaces
         WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  if (row === undefined) throw new Error("workspace does not exist");
  if (row.epoch_log_floor == null) return 0;
  const floor = Number(row.epoch_log_floor);
  if (!Number.isSafeInteger(floor) || floor < 0) {
    throw new Error("sync relay workspace epoch log floor is invalid");
  }
  return floor;
}

export function verifyWorkspaceIdentity(
  storage: StorageContext,
  input: {
    workspaceId: string;
    replicationEpoch: string;
    streamIdentity: string;
  },
): VerifyWorkspaceIdentityResult {
  const row = storage.db
    .prepare(
      `SELECT replication_epoch, stream_identity
         FROM sync_relay_workspaces
         WHERE workspace_id = ?`,
    )
    .get(input.workspaceId);
  if (row === undefined) {
    throw new Error("cannot verify identity for an absent workspace");
  }
  const current = workspaceIdentityFromRow(row);
  // Reads never establish identity. An identity-bearing GET against an
  // unset workspace has no coordinate to match and is therefore unknown.
  if (current === null) return "epoch-unknown";
  return classifyWorkspaceIdentity(storage, input.workspaceId, current, input);
}

export function claimWorkspaceIdentity(
  storage: StorageContext,
  input: {
    workspaceId: string;
    replicationEpoch: string;
    streamIdentity: string;
  },
): ClaimWorkspaceIdentityResult {
  // The common path is verification only. Do this SELECT before taking a
  // write lock so matched identity-bearing pulls/claims do not serialize
  // against relay writers.
  const initial = storage.db
    .prepare(
      `SELECT replication_epoch, stream_identity
         FROM sync_relay_workspaces
         WHERE workspace_id = ?`,
    )
    .get(input.workspaceId);
  if (initial === undefined) {
    throw new Error("cannot claim identity for an absent workspace");
  }
  const initialIdentity = workspaceIdentityFromRow(initial);
  if (initialIdentity !== null) {
    return classifyWorkspaceIdentity(storage, input.workspaceId, initialIdentity, input);
  }

  // Only first adoption needs a write transaction. Re-read after acquiring
  // the lock to close the race with another claimant.
  return storage.tx(() => {
    const row = storage.db
      .prepare(
        `SELECT replication_epoch, stream_identity
           FROM sync_relay_workspaces
           WHERE workspace_id = ?`,
      )
      .get(input.workspaceId);
    if (row === undefined) {
      throw new Error("cannot claim identity for an absent workspace");
    }
    const current = workspaceIdentityFromRow(row);
    if (current === null) {
      storage.db
        .prepare(
          `UPDATE sync_relay_workspaces
             SET replication_epoch = ?, stream_identity = ?, epoch_log_floor = 0
             WHERE workspace_id = ?`,
        )
        .run(input.replicationEpoch, input.streamIdentity, input.workspaceId);
      return "claimed";
    }
    const result = classifyWorkspaceIdentity(storage, input.workspaceId, current, input);
    return result;
  });
}

function workspaceMaxRelaySeq(storage: StorageContext, workspaceId: string): number {
  return Number(
    storage.db
      .prepare(
        `SELECT COALESCE(MAX(relay_seq), 0) AS floor
           FROM sync_relay_log
           WHERE workspace_id = ?`,
      )
      .get(workspaceId)?.floor ?? 0,
  );
}

export function inspectWorkspaceIdentityRotation(
  storage: StorageContext,
  input: {
    workspaceId: string;
    ownerUserId: string;
    replicationEpoch: string;
    streamIdentity: string;
  },
  liveSessions: ReadonlySet<string>,
): InspectWorkspaceIdentityRotationResult {
  return storage.readTx(() => {
    const row = storage.db
      .prepare(
        `SELECT owner_user_id, replication_epoch, stream_identity
           FROM sync_relay_workspaces
           WHERE workspace_id = ?`,
      )
      .get(input.workspaceId);
    if (row === undefined || row.owner_user_id !== input.ownerUserId) {
      return "not-owner";
    }
    const current = workspaceIdentityFromRow(row);
    if (
      current !== null &&
      current.replicationEpoch === input.replicationEpoch &&
      current.streamIdentity === input.streamIdentity
    ) {
      return "unchanged";
    }
    const targetEpochWasSuperseded =
      storage.db
        .prepare(
          `SELECT 1 AS ok
             FROM sync_relay_epoch_supersessions
             WHERE workspace_id = ? AND replication_epoch = ?
             LIMIT 1`,
        )
        .get(input.workspaceId, input.replicationEpoch) !== undefined;
    if (targetEpochWasSuperseded) {
      return "epoch-superseded";
    }
    if (workspaceHasUnwrittenLivePause(storage, input.workspaceId)) {
      return "paused-copies";
    }
    const maxRelaySeq = workspaceMaxRelaySeq(storage, input.workspaceId);
    const status =
      liveSessions.size > 0 || workspaceHasLiveNote(storage, input.workspaceId)
        ? "live-notes"
        : "ready";
    return { status, identity: current, maxRelaySeq };
  });
}

export function rotateWorkspaceIdentity(
  storage: StorageContext,
  input: {
    workspaceId: string;
    ownerUserId: string;
    replicationEpoch: string;
    streamIdentity: string;
    rotatedAtMs: number;
    expectedPreviousIdentity?: WorkspaceSyncIdentity | null;
    expectedMaxRelaySeq?: number;
  },
  liveSessions: ReadonlySet<string>,
): RotateWorkspaceIdentityResult {
  return storage.tx(() => {
    const row = storage.db
      .prepare(
        `SELECT owner_user_id, replication_epoch, stream_identity
           FROM sync_relay_workspaces
           WHERE workspace_id = ?`,
      )
      .get(input.workspaceId);
    if (row === undefined || row.owner_user_id !== input.ownerUserId) {
      return "not-owner";
    }
    const replicationEpoch = row.replication_epoch;
    const streamIdentity = row.stream_identity;
    if (replicationEpoch == null && streamIdentity != null) {
      throw new Error("sync relay workspace identity is partially populated");
    }
    if (replicationEpoch != null && typeof replicationEpoch !== "string") {
      throw new Error("sync relay workspace identity has an invalid epoch");
    }
    if (streamIdentity == null && replicationEpoch != null) {
      throw new Error("sync relay workspace identity is partially populated");
    }
    if (streamIdentity != null && typeof streamIdentity !== "string") {
      throw new Error("sync relay workspace identity has an invalid stream");
    }
    if (replicationEpoch === input.replicationEpoch && streamIdentity === input.streamIdentity) {
      return "unchanged";
    }

    // An epoch number that has entered history must never become active
    // again, even under a freshly minted stream id. This prevents a reset
    // generation from being resurrected by changing only half the coordinate.
    const targetEpochWasSuperseded =
      storage.db
        .prepare(
          `SELECT 1 AS ok
             FROM sync_relay_epoch_supersessions
             WHERE workspace_id = ? AND replication_epoch = ?
             LIMIT 1`,
        )
        .get(input.workspaceId, input.replicationEpoch) !== undefined;
    if (targetEpochWasSuperseded) {
      return "epoch-superseded";
    }
    if (input.expectedPreviousIdentity !== undefined) {
      const currentIdentity =
        typeof replicationEpoch === "string" && typeof streamIdentity === "string"
          ? { replicationEpoch, streamIdentity }
          : null;
      const matchesPrevious =
        currentIdentity === null
          ? input.expectedPreviousIdentity === null
          : input.expectedPreviousIdentity !== null &&
            currentIdentity.replicationEpoch === input.expectedPreviousIdentity.replicationEpoch &&
            currentIdentity.streamIdentity === input.expectedPreviousIdentity.streamIdentity;
      if (!matchesPrevious) return "epoch-superseded";
    }
    if (liveSessions.size > 0 || workspaceHasLiveNote(storage, input.workspaceId))
      return "live-notes";
    const floor = workspaceMaxRelaySeq(storage, input.workspaceId);
    if (input.expectedMaxRelaySeq !== undefined && floor > input.expectedMaxRelaySeq) {
      return "edits-pending";
    }
    if (typeof replicationEpoch === "string" && typeof streamIdentity === "string") {
      const alreadyRecorded =
        storage.db
          .prepare(
            `SELECT 1 AS ok
               FROM sync_relay_epoch_supersessions
               WHERE workspace_id = ? AND replication_epoch = ? AND stream_identity = ?`,
          )
          .get(input.workspaceId, replicationEpoch, streamIdentity) !== undefined;
      if (!alreadyRecorded) {
        assertWorkspaceQuota(
          storage,
          input.workspaceId,
          Buffer.byteLength(replicationEpoch, "utf8") + Buffer.byteLength(streamIdentity, "utf8"),
        );
      }
      storage.db
        .prepare(
          `INSERT OR IGNORE INTO sync_relay_epoch_supersessions (
              workspace_id, replication_epoch, stream_identity, superseded_at_ms
          ) VALUES (?, ?, ?, ?)`,
        )
        .run(input.workspaceId, replicationEpoch, streamIdentity, Math.trunc(input.rotatedAtMs));
    }
    storage.db
      .prepare(
        `UPDATE sync_relay_workspaces
           SET replication_epoch = ?, stream_identity = ?, epoch_log_floor = ?
           WHERE workspace_id = ?`,
      )
      .run(input.replicationEpoch, input.streamIdentity, floor, input.workspaceId);
    storage.db
      .prepare(
        `DELETE FROM sync_relay_current_files
           WHERE workspace_id = ?`,
      )
      .run(input.workspaceId);
    storage.db
      .prepare(
        "UPDATE sync_relay_object_paths SET path = NULL, relay_seq = 0 WHERE workspace_id = ?",
      )
      .run(input.workspaceId);
    // Enrollments belong to the old identity, so the workspace is no longer hosted.
    storage.db
      .prepare(
        `DELETE FROM sync_relay_service_host_uploads
           WHERE workspace_id = ?`,
      )
      .run(input.workspaceId);
    forgetSupersededOrdinaryCheckpoints(storage, input.workspaceId, input);
    forgetCollectionFilePresence(storage, input.workspaceId);
    return "rotated";
  });
}

export function classifyWorkspaceIdentity(
  storage: StorageContext,
  workspaceId: string,
  current: WorkspaceSyncIdentity,
  presented: WorkspaceSyncIdentity,
): VerifyWorkspaceIdentityResult {
  if (
    current.replicationEpoch === presented.replicationEpoch &&
    current.streamIdentity === presented.streamIdentity
  ) {
    return "matched";
  }
  const coordinateWasSuperseded =
    storage.db
      .prepare(
        `SELECT 1 AS ok
           FROM sync_relay_epoch_supersessions
           WHERE workspace_id = ? AND replication_epoch = ? AND stream_identity = ?`,
      )
      .get(workspaceId, presented.replicationEpoch, presented.streamIdentity) !== undefined;
  if (coordinateWasSuperseded) return "epoch-superseded";
  if (current.replicationEpoch !== presented.replicationEpoch) {
    return "epoch-unknown";
  }
  return "stream-mismatch";
}

export function enforceWorkspaceIdentityInTransaction(
  storage: StorageContext,
  workspaceId: string,
  presented: WorkspaceSyncIdentity | null,
): EnforceWorkspaceIdentityResult {
  const row = storage.db
    .prepare(
      `SELECT replication_epoch, stream_identity
         FROM sync_relay_workspaces
         WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  if (row === undefined) {
    throw new Error("cannot enforce identity for an absent workspace");
  }
  const current = workspaceIdentityFromRow(row);
  if (presented === null) {
    return current === null ? "matched" : "identity-required";
  }
  if (current !== null) {
    return classifyWorkspaceIdentity(storage, workspaceId, current, presented);
  }
  storage.db
    .prepare(
      `UPDATE sync_relay_workspaces
         SET replication_epoch = ?, stream_identity = ?, epoch_log_floor = 0
         WHERE workspace_id = ?`,
    )
    .run(presented.replicationEpoch, presented.streamIdentity, workspaceId);
  return "claimed";
}

export function workspaceUsageBytes(storage: StorageContext, workspaceId: string): number {
  const row = storage.db
    .prepare(
      `SELECT usage_bytes
         FROM sync_relay_workspace_usage
         WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  if (row === undefined) {
    throw new Error("workspace usage counter is missing");
  }
  return Number(row.usage_bytes);
}

export function assertWorkspaceQuota(
  storage: StorageContext,
  workspaceId: string,
  addedBytes: number,
  { afterWrite = false } = {},
): void {
  if (addedBytes <= 0 && !afterWrite) return;
  const currentUsage = workspaceUsageBytes(storage, workspaceId);
  if (currentUsage + addedBytes > storage.options.workspaceQuotaBytes) {
    throw new SyncRelayQuotaExceededError(
      `workspace storage quota exceeded: ${currentUsage + addedBytes} bytes would exceed quota ${storage.options.workspaceQuotaBytes}`,
      {
        scope: "workspace",
        unit: "bytes",
        limit: storage.options.workspaceQuotaBytes,
        actual: currentUsage,
      },
    );
  }
}
