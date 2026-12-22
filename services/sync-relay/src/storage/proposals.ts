import { collectionCreateGroups } from "@dohc/security-contract/share-proposal-bound";
import { type StorageContext } from "./context";
import {
  type ShareProposalOpRow,
  type ShareProposalRow,
  type ShareProposalState,
  type SyncRelayLogInput,
} from "./types";
import { rowToProposalRow, rowToProposalOpRow } from "./rows";
import { authorizeShareAction } from "../shareAuthorization";
import { filterProposedChangeForShare, isWorkspaceSelector } from "../shareFilter";
import { assertMemberChanges } from "../memberActions";
import { stableJsonStringify } from "../canonicalJson";
import { badRequest, notFound, relayError } from "../errors";
import { proposalBase, proposalMomentPayload } from "../recipientMoments";
import { PROPOSAL_ORIGIN_PREFIX } from "../shareProposals";
import { pathCollisionKey } from "../pathCollisionKey";
import { newFileNameTaken } from "./collectionWrites";
import { appendLogBatchInTransaction, maxOriginSeq } from "./log";

export function insertShareProposal(
  storage: StorageContext,
  input: {
    proposalId: string;
    shareId: string;
    workspaceId: string;
    proposedByUserId: string;
    versionId: string;
    submitId: string;
    createdAtMs: number;
    ops: ShareProposalOpRow[];
    guard?: () => void;
  },
): { proposalId: string; created: boolean; state: ShareProposalState; ops: number } {
  return storage.tx(() => {
    // The same posture appendLogBatch takes: the caller's authorization is
    // re-run under the write lock, so a revoke or a level narrowed
    // mid-flight loses the race rather than slipping a submit through.
    input.guard?.();
    const authorized = authorizeShareAction({
      storage,
      shareId: input.shareId,
      actorUserId: input.proposedByUserId,
      action: "propose",
    });
    if (!authorized.ok || authorized.share.workspaceId !== input.workspaceId)
      throw relayError("share_op_rejected");
    assertMemberChanges(
      storage,
      authorized.effectiveSelector,
      input.proposedByUserId,
      input.ops,
      input.createdAtMs,
    );
    for (const op of input.ops) {
      if (
        !filterProposedChangeForShare(authorized.effectiveSelector, op, {
          channelKind: (wire) => storage.findChannelCreateKind(input.workspaceId, wire),
        }).allowed
      )
        throw relayError("share_op_rejected");
      if (
        isWorkspaceSelector(authorized.effectiveSelector) &&
        op.basedOnObjectId !== null &&
        !authorized.effectiveSelector.reach.objectVisible(op.basedOnObjectId)
      )
        throw relayError("share_op_rejected");
    }
    const existing = storage.db
      .prepare(
        `SELECT proposal_id, proposed_by_user_id, state,
                (SELECT COUNT(*) FROM sync_relay_share_proposal_ops o
                  WHERE o.proposal_id = p.proposal_id) AS ops
           FROM sync_relay_share_proposals p
          WHERE share_id = ? AND submit_id = ?`,
      )
      .get(input.shareId, input.submitId);
    // Every member holds the workspace's one share, so a submit id is only a
    // resend when the same person sent it.
    if (existing && existing.proposed_by_user_id !== input.proposedByUserId) {
      throw relayError("conflict", "this submit id is already in use; send with a new one");
    }
    if (existing) {
      return {
        proposalId: String(existing.proposal_id),
        created: false,
        state: existing.state as ShareProposalState,
        ops: Number(existing.ops),
      };
    }
    storage.db
      .prepare(
        `INSERT INTO sync_relay_share_proposals (
            proposal_id, share_id, workspace_id, proposed_by_user_id, version_id,
            submit_id, state, created_at_ms, settled_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, NULL)`,
      )
      .run(
        input.proposalId,
        input.shareId,
        input.workspaceId,
        input.proposedByUserId,
        input.versionId,
        input.submitId,
        Math.trunc(input.createdAtMs),
      );
    const insertOp = storage.db.prepare(
      `INSERT INTO sync_relay_share_proposal_ops (
          proposal_id, op_index, based_on_path, based_on_object_id, based_on_blob_sha256,
          operation, after_path, after_blob_sha256, after_content_kind, after_byte_length,
          recorded_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const op of input.ops) {
      insertOp.run(
        input.proposalId,
        op.opIndex,
        op.basedOnPath,
        op.basedOnObjectId,
        op.basedOnBlobSha256,
        op.operation,
        op.afterPath,
        op.afterBlobSha256,
        op.afterContentKind,
        op.afterByteLength,
        Math.trunc(op.recordedAtMs),
      );
    }
    return { proposalId: input.proposalId, created: true, state: "open", ops: input.ops.length };
  });
}

export function getShareProposal(
  storage: StorageContext,
  proposalId: string,
): (ShareProposalRow & { ops: ShareProposalOpRow[] }) | null {
  const row = storage.db
    .prepare(
      `SELECT proposal_id, share_id, workspace_id, proposed_by_user_id, version_id,
                state, created_at_ms, settled_at_ms
         FROM sync_relay_share_proposals WHERE proposal_id = ?`,
    )
    .get(proposalId);
  if (!row) return null;
  return { ...rowToProposalRow(row), ops: proposalOps(storage, proposalId) };
}

/** The proposals one person sent through a share. Every member holds a workspace's one share. */
export function listShareProposalsForShare(
  storage: StorageContext,
  shareId: string,
  proposedByUserId: string,
): Array<ShareProposalRow & { opCount: number; openOpCount: number; acceptedOpCount: number }> {
  return storage.db
    .prepare(
      `SELECT p.proposal_id, p.share_id, p.workspace_id, p.proposed_by_user_id, p.version_id,
                p.state, p.created_at_ms, p.settled_at_ms,
                (SELECT COUNT(*) FROM sync_relay_share_proposal_ops o
                  WHERE o.proposal_id = p.proposal_id) AS op_count,
                (SELECT COUNT(*) FROM sync_relay_share_proposal_ops o
                  WHERE o.proposal_id = p.proposal_id AND o.state = 'open') AS open_op_count,
                (SELECT COUNT(*) FROM sync_relay_share_proposal_ops o
                  WHERE o.proposal_id = p.proposal_id AND o.state = 'accepted') AS accepted_op_count
         FROM sync_relay_share_proposals p
         WHERE p.share_id = ? AND p.proposed_by_user_id = ?
         ORDER BY p.created_at_ms DESC, p.proposal_id`,
    )
    .all(shareId, proposedByUserId)
    .map((row) => ({
      ...rowToProposalRow(row),
      opCount: Number(row.op_count ?? 0),
      openOpCount: Number(row.open_op_count ?? 0),
      acceptedOpCount: Number(row.accepted_op_count ?? 0),
    }));
}

export function listShareProposalsForWorkspace(
  storage: StorageContext,
  workspaceId: string,
): Array<ShareProposalRow & { opCount: number }> {
  return storage.db
    .prepare(
      `SELECT p.proposal_id, p.share_id, p.workspace_id, p.proposed_by_user_id, p.version_id,
                p.state, p.created_at_ms, p.settled_at_ms,
                (SELECT COUNT(*) FROM sync_relay_share_proposal_ops o
                  WHERE o.proposal_id = p.proposal_id AND o.state = 'open') AS op_count
         FROM sync_relay_share_proposals p
         WHERE p.workspace_id = ? AND p.state = 'open'
         ORDER BY p.created_at_ms, p.proposal_id`,
    )
    .all(workspaceId)
    .map((row) => ({ ...rowToProposalRow(row), opCount: Number(row.op_count ?? 0) }));
}

export function settleShareProposal(
  storage: StorageContext,
  proposalId: string,
  to: Exclude<ShareProposalState, "open">,
  settledAtMs: number,
): boolean {
  return storage.tx(() => storage.settleShareProposalInTransaction(proposalId, to, settledAtMs));
}

export function settleShareProposalInTransaction(
  storage: StorageContext,
  proposalId: string,
  to: Exclude<ShareProposalState, "open">,
  settledAtMs: number,
): boolean {
  // `state = 'open'` in the WHERE is the whole concurrency answer: the row
  // moves exactly once, and every later mover sees zero changed rows.
  const result = storage.db
    .prepare(
      `UPDATE sync_relay_share_proposals
         SET state = ?, settled_at_ms = ?
         WHERE proposal_id = ? AND state = 'open'`,
    )
    .run(to, Math.trunc(settledAtMs), proposalId);
  if (Number(result.changes ?? 0) === 0) return false;
  // Only remaining open ops take the proposal's final state; ops that were
  // already accepted keep their `accepted` state.
  storage.db
    .prepare(
      `UPDATE sync_relay_share_proposal_ops
         SET state = ?
         WHERE proposal_id = ? AND state = 'open'`,
    )
    .run(to, proposalId);
  return true;
}

function liveFilesMessage(path: string, count: number): string {
  return count === 1
    ? `dohc could not accept these changes because ${path} is being edited live. Stop live editing for it with dohc document stop, or ask your agent to, then accept them.`
    : `dohc could not accept these changes because ${path} and ${count - 1} more ${count === 2 ? "file are" : "files are"} being edited live. Stop live editing for them with dohc document stop, or ask your agent to, then accept them.`;
}

// A new Collection (`dataset.json` or `collection.yaml` created in a proposal)
// must be accepted together with all other new files in its folder so a
// partial accept never lands a half-created Collection.
function assertAtomicCollectionCreateSelection(
  openOps: readonly ShareProposalOpRow[],
  selectedIndices: ReadonlySet<number>,
): void {
  const groups = collectionCreateGroups(
    openOps.map((op) => ({
      opIndex: op.opIndex,
      path: op.afterPath,
      isCreate: op.basedOnPath === null && op.operation === "write",
    })),
  );
  for (const group of groups) {
    const chosen = group.opIndices.filter((index) => selectedIndices.has(index));
    if (chosen.length > 0 && chosen.length < group.opIndices.length) {
      const location = group.folder === "" ? "the workspace root" : group.folder;
      throw badRequest(
        `Accept all files of the new Collection in ${location} together so it stays complete.`,
      );
    }
  }
}

// An app the recipient built lands beside the owner's work as new files only.
// If a file took one of their names after the offer was sent, accepting would
// put two files in one place, so the owner clears the name or declines.
function assertNewAppNamesFree(
  storage: StorageContext,
  workspaceId: string,
  allOps: readonly ShareProposalOpRow[],
  selectedOps: readonly ShareProposalOpRow[],
): void {
  const isCreate = (op: ShareProposalOpRow) =>
    op.basedOnObjectId === null && op.operation === "write";
  const appFolders = allOps.flatMap((op) =>
    isCreate(op) && op.afterPath?.endsWith("/app.publish.json")
      ? [op.afterPath.slice(0, -"app.publish.json".length)]
      : [],
  );
  if (appFolders.length === 0) return;
  const leaving = selectedOps.flatMap((op) =>
    op.basedOnPath !== null && op.basedOnPath !== op.afterPath ? [op.basedOnPath] : [],
  );
  const claimed = new Set<string>();
  const folders = new Set<string>();
  for (const op of selectedOps) {
    const path = op.afterPath;
    if (!isCreate(op) || path === null) continue;
    if (!appFolders.some((folder) => path.startsWith(folder))) continue;
    const parts = pathCollisionKey(path).split("/");
    const key = parts.join("/");
    const above = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
    if (
      claimed.has(key) ||
      folders.has(key) ||
      above.some((folder) => claimed.has(folder)) ||
      newFileNameTaken(storage, workspaceId, path, leaving)
    ) {
      throw relayError(
        "conflict",
        `dohc could not accept these changes because ${path} is already taken. Rename or move what is there and accept again, or decline.`,
      );
    }
    claimed.add(key);
    for (const folder of above) folders.add(folder);
  }
}

export function acceptShareProposalOps(
  storage: StorageContext,
  input: {
    workspaceId: string;
    proposalId: string;
    actorUserId: string;
    opIndices: readonly number[] | null;
    summary: string | null;
    nowMs: number;
    newId: () => string;
  },
): { state: "open" | "accepted"; inserted: number; remainingOps: number } {
  return storage.tx(() => {
    if (!storage.workspaces.isOwnedBy(input.workspaceId, input.actorUserId)) throw notFound();
    const proposal = getShareProposal(storage, input.proposalId);
    if (!proposal || proposal.workspaceId !== input.workspaceId) throw notFound();
    if (proposal.state !== "open") {
      throw relayError("conflict", "these changes were already accepted, declined, or withdrawn");
    }
    const openOps = proposal.ops.filter((op) => (op.state ?? "open") === "open");
    if (openOps.length === 0) {
      throw relayError("conflict", "these changes were already accepted, declined, or withdrawn");
    }
    let selectedOps: ShareProposalOpRow[];
    if (input.opIndices === null) {
      selectedOps = openOps;
    } else {
      if (input.opIndices.length === 0) throw badRequest("opIndices must not be empty");
      const allByIndex = new Map(proposal.ops.map((op) => [op.opIndex, op]));
      const openByIndex = new Map(openOps.map((op) => [op.opIndex, op]));
      const selectedSet = new Set<number>();
      for (const index of input.opIndices) {
        if (!Number.isSafeInteger(index) || index < 0) {
          throw badRequest("opIndices must contain non-negative integers");
        }
        if (selectedSet.has(index)) throw badRequest("opIndices must not contain duplicates");
        if (!allByIndex.has(index)) throw badRequest(`unknown opIndex ${index}`);
        if (!openByIndex.has(index)) {
          throw relayError("conflict", "one or more selected changes were already accepted");
        }
        selectedSet.add(index);
      }
      assertAtomicCollectionCreateSelection(openOps, selectedSet);
      selectedOps = openOps.filter((op) => selectedSet.has(op.opIndex));
    }

    assertNewAppNamesFree(storage, input.workspaceId, proposal.ops, selectedOps);

    const versionId = proposal.versionId;
    const originId = `share:${proposal.shareId}:${PROPOSAL_ORIGIN_PREFIX}${input.proposalId}`;
    let originSeq = maxOriginSeq(storage, input.workspaceId, originId);
    const logOps: SyncRelayLogInput[] = [];
    const touched: Array<{ objectId: string; path: string | null }> = [];
    for (const op of selectedOps) {
      const resolved = proposalBase(storage, input.workspaceId, versionId, op);
      if (versionId === "main" && op.basedOnObjectId !== null) {
        touched.push({
          objectId: op.basedOnObjectId,
          path: resolved.head?.path ?? op.basedOnPath,
        });
      }
      const built = proposalMomentPayload(op, {
        versionId,
        objectId: op.basedOnObjectId ?? input.newId(),
        objectCreatedAtMs: op.recordedAtMs,
        base: resolved.base,
        currentPath: resolved.head?.path ?? null,
        momentId: input.newId(),
        summary: input.summary,
        author: null,
      });
      if (!built.ok) throw badRequest(built.reason);
      originSeq += 1;
      logOps.push({
        originSeq,
        opKind: "moment.append",
        payloadJson: stableJsonStringify(built.payload),
        recordedAtMs: op.recordedAtMs,
      });
    }

    const live = touched.filter((file) =>
      storage.isHostedForLiveEditing(input.workspaceId, file.objectId),
    );
    const named = live.find((file) => file.path !== null)?.path;
    if (live.length > 0) {
      const refusal = relayError(
        "proposal-file-live",
        named ? liveFilesMessage(named, live.length) : undefined,
      );
      // Only the owner settles, so naming the owner's own files tells no one else anything.
      refusal.files = live.map((file) => ({ objectId: file.objectId, path: file.path }));
      throw refusal;
    }

    const markAccepted = storage.db.prepare(
      `UPDATE sync_relay_share_proposal_ops
          SET state = 'accepted'
        WHERE proposal_id = ? AND op_index = ? AND state = 'open'`,
    );
    for (const op of selectedOps) {
      const updated = markAccepted.run(input.proposalId, op.opIndex);
      if (Number(updated.changes ?? 0) !== 1) {
        throw relayError("conflict", "one or more selected changes were already accepted");
      }
    }

    const remainingOps = openOps.length - selectedOps.length;
    if (remainingOps === 0) {
      if (!storage.settleShareProposalInTransaction(input.proposalId, "accepted", input.nowMs)) {
        throw relayError("conflict", "these changes were already accepted, declined, or withdrawn");
      }
    }

    const appended = appendLogBatchInTransaction(storage, {
      workspaceId: input.workspaceId,
      originId,
      ops: logOps,
    });
    return {
      state: remainingOps === 0 ? "accepted" : "open",
      inserted: appended.inserted,
      remainingOps,
    };
  });
}

export function proposalOps(storage: StorageContext, proposalId: string): ShareProposalOpRow[] {
  return storage.db
    .prepare(
      `SELECT op_index, based_on_path, based_on_object_id, based_on_blob_sha256, operation,
                after_path, after_blob_sha256, after_content_kind, after_byte_length,
                recorded_at_ms, state
         FROM sync_relay_share_proposal_ops
         WHERE proposal_id = ?
         ORDER BY op_index`,
    )
    .all(proposalId)
    .map(rowToProposalOpRow);
}
