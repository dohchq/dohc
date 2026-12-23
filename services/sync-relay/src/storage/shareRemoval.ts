import { ACTIVE_LINK_DEPENDENT_GRANT_LIMIT } from "./limits";
import { shareAccessRank } from "@dohc/security-contract/share-selector";
import { randomUUID } from "node:crypto";
import { notFound, relayError } from "../errors";
import type { StorageContext } from "./context";
import type { LinkGrantTransitionResult, SyncRelayShareGrantRow } from "./types";
import {
  refuseSecondFileShare,
  revokeShareInTransaction,
  revokeShareGrantInTransaction,
} from "./shares";
import { pauseIncomingWebhooksForWorkspaceSharesInTx } from "./incomingWebhooks";
import { parseStoredAnyShareSelectorJson } from "../shareFilter";
import { canvasShareOf, endCanvasRoom, refuseRoomAlone, restoreCanvasRoom } from "./canvasShares";

export const SHARE_REMOVAL_UNDO_MS = 10 * 60 * 1000;

export function purgeExpiredShareRemovals(storage: StorageContext, nowMs: number): void {
  storage.tx(() =>
    storage.db.prepare("DELETE FROM sync_relay_share_removals WHERE expires_at_ms <= ?").run(nowMs),
  );
}

export interface ShareRemovalInput {
  shareId: string;
  actorUserId: string;
  nowMs: number;
  guard?: () => void;
  grantId?: string;
  expectedDependentGrantIds?: readonly string[];
}

function requireOwner(storage: StorageContext, shareId: string, userId: string) {
  const share = storage.getShare(shareId);
  if (
    !share ||
    share.granterUserId !== userId ||
    !storage.workspaces.isOwnedBy(share.workspaceId, userId)
  )
    throw notFound();
}

function hasLaterCoveringRemoval(
  storage: StorageContext,
  shareId: string,
  rowid: number,
  grantsJson: string,
): boolean {
  return Boolean(
    storage.db
      .prepare(`SELECT 1 FROM sync_relay_share_removals later
    WHERE later.share_id = ? AND later.rowid > ? AND (
      later.removed_grant_id IS NULL OR EXISTS (
        SELECT 1 FROM json_each(?) receipt_grant
        JOIN sync_relay_share_grants g ON g.grant_id = json_extract(receipt_grant.value, '$.grantId')
        WHERE g.grant_id = later.removed_grant_id OR g.parent_grant_id = later.removed_grant_id
      )
    )`)
      .get(shareId, rowid, grantsJson),
  );
}

export function removeShareAccess(
  storage: StorageContext,
  input: ShareRemovalInput,
):
  | Exclude<LinkGrantTransitionResult, { ok: true }>
  | {
      ok: true;
      grant: SyncRelayShareGrantRow | null;
      undo?: { undoId: string; expiresAtMs: number };
    } {
  purgeExpiredShareRemovals(storage, input.nowMs);
  return storage.tx(() => {
    input.guard?.();
    requireOwner(storage, input.shareId, input.actorUserId);
    refuseRoomAlone(storage, input.shareId);
    const before = storage.db
      .prepare(`SELECT grant_id, generation FROM sync_relay_share_grants
      WHERE share_id = ? AND status = 'active'`)
      .all(input.shareId) as { grant_id: string; generation: number }[];
    const credentials = storage.db
      .prepare(`SELECT credential_id, grant_id FROM sync_relay_link_credentials
      WHERE retired_at_ms IS NULL AND grant_id IN (SELECT grant_id FROM sync_relay_share_grants WHERE share_id = ?)`)
      .all(input.shareId) as { credential_id: string; grant_id: string }[];
    if (!before.some((row) => input.grantId === undefined || row.grant_id === input.grantId)) {
      if (input.grantId === undefined) {
        revokeShareInTransaction(storage, input.shareId, input.nowMs);
      }
      const candidates = storage.db
        .prepare(`SELECT rowid, undo_id, expires_at_ms, grants_json FROM sync_relay_share_removals
        WHERE share_id = ? AND owner_user_id = ? AND removed_grant_id IS ? AND undone = 0 AND voided = 0 AND expires_at_ms > ?
        ORDER BY rowid DESC`)
        .all(input.shareId, input.actorUserId, input.grantId ?? null, input.nowMs) as {
        rowid: number;
        undo_id: string;
        expires_at_ms: number;
        grants_json: string;
      }[];
      const prior = candidates.find((candidate) => {
        if (hasLaterCoveringRemoval(storage, input.shareId, candidate.rowid, candidate.grants_json))
          return false;
        const expected = JSON.parse(candidate.grants_json) as {
          grantId: string;
          generation: number;
        }[];
        return expected.every((row) => {
          const grant = storage.getShareGrant(row.grantId);
          return grant?.status === "revoked" && grant.generation === row.generation;
        });
      });
      if (!prior) {
        if (input.grantId === undefined) return { ok: true, grant: null };
        throw notFound();
      }
      return {
        ok: true,
        grant: input.grantId ? storage.getShareGrant(input.grantId) : null,
        undo: { undoId: prior.undo_id, expiresAtMs: prior.expires_at_ms },
      };
    }
    const proposals =
      input.grantId === undefined
        ? storage.db
            .prepare(
              "SELECT proposal_id FROM sync_relay_share_proposals WHERE share_id = ? AND state = 'open'",
            )
            .all(input.shareId)
            .map((row) => String(row.proposal_id))
        : [];
    const result = input.grantId
      ? revokeShareGrantInTransaction(storage, {
          shareId: input.shareId,
          grantId: input.grantId,
          revokedAtMs: input.nowMs,
          expectedDependentGrantIds: input.expectedDependentGrantIds,
        })
      : revokeShareInTransaction(storage, input.shareId, input.nowMs)
        ? { ok: true as const }
        : { ok: false as const };
    if (!result.ok) return result;
    endCanvasRoom(storage, input.shareId, input.nowMs);
    const grants = before.flatMap((row) => {
      const current = storage.getShareGrant(row.grant_id);
      return current?.status === "revoked" && current.generation === row.generation + 1
        ? [{ grantId: current.grantId, generation: current.generation }]
        : [];
    });
    if (!grants.length) throw notFound();
    const undo = { undoId: randomUUID(), expiresAtMs: input.nowMs + SHARE_REMOVAL_UNDO_MS };
    storage.db
      .prepare(`INSERT INTO sync_relay_share_removals
      (undo_id, share_id, owner_user_id, expires_at_ms, grants_json, credentials_json, removed_grant_id, proposals_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        undo.undoId,
        input.shareId,
        input.actorUserId,
        undo.expiresAtMs,
        JSON.stringify(grants),
        JSON.stringify(
          credentials.filter((row) => grants.some((grant) => grant.grantId === row.grant_id)),
        ),
        input.grantId ?? null,
        JSON.stringify(proposals),
      );
    return { ok: true, grant: "grant" in result ? result.grant : null, undo };
  });
}

export function undoShareRemoval(
  storage: StorageContext,
  input: {
    shareId: string;
    actorUserId: string;
    undoId: string;
    nowMs: number;
    /** The person the share was made for, with the account or email the route looked up. */
    recipient?: { userId: string | null; email: string | null };
  },
): void {
  purgeExpiredShareRemovals(storage, input.nowMs);
  storage.tx(() => {
    requireOwner(storage, input.shareId, input.actorUserId);
    const receipt = storage.db
      .prepare(`SELECT rowid, expires_at_ms, grants_json, credentials_json, proposals_json, undone, voided
      FROM sync_relay_share_removals WHERE undo_id = ? AND share_id = ? AND owner_user_id = ?`)
      .get(input.undoId, input.shareId, input.actorUserId) as
      | {
          rowid: number;
          expires_at_ms: number;
          grants_json: string;
          credentials_json: string;
          proposals_json: string;
          undone: number;
          voided: number;
        }
      | undefined;
    if (!receipt || input.nowMs >= receipt.expires_at_ms) {
      throw relayError("conflict", "The 10-minute Undo period has ended.");
    }
    if (
      receipt.voided ||
      hasLaterCoveringRemoval(storage, input.shareId, receipt.rowid, receipt.grants_json)
    ) {
      throw relayError("conflict", "Access changed after removal. Undo is no longer available.");
    }
    const grants = JSON.parse(receipt.grants_json) as { grantId: string; generation: number }[];
    const credentials = JSON.parse(receipt.credentials_json) as {
      credential_id: string;
      grant_id: string;
    }[];
    if (receipt.undone === 1) {
      if (
        grants.every((expected) => {
          const grant = storage.getShareGrant(expected.grantId);
          return grant?.status === "active" && grant.generation === expected.generation + 1;
        })
      )
        return;
      throw relayError(
        "conflict",
        "Access changed after Undo. Check the current sharing settings.",
      );
    }
    for (const expected of grants) {
      const grant = storage.getShareGrant(expected.grantId);
      if (
        !grant ||
        grant.shareId !== input.shareId ||
        grant.status !== "revoked" ||
        grant.generation !== expected.generation
      ) {
        throw relayError("conflict", "Access changed after removal. Undo is no longer available.");
      }
      if (
        grant.parentGrantId &&
        storage.db
          .prepare(`SELECT 1 FROM sync_relay_share_grants
        WHERE parent_grant_id = ? AND principal_user_id = ? AND status = 'active'`)
          .get(grant.parentGrantId, grant.principalUserId)
      ) {
        throw relayError("conflict", "This person already has access through the link.");
      }
      if (grant.parentGrantId && !grants.some((parent) => parent.grantId === grant.parentGrantId)) {
        const parent = storage.getShareGrant(grant.parentGrantId);
        if (
          !parent ||
          parent.status !== "active" ||
          parent.shareId !== grant.shareId ||
          parent.principalKind !== "link" ||
          shareAccessRank(parent.access) < shareAccessRank(grant.access)
        ) {
          throw relayError("conflict", "The parent link no longer allows this access.");
        }
      }
    }
    const parents = new Set(
      grants
        .map((expected) => storage.getShareGrant(expected.grantId)?.parentGrantId)
        .filter((id): id is string => Boolean(id)),
    );
    for (const parentId of parents) {
      const active = storage.db
        .prepare(
          "SELECT COUNT(*) AS total FROM sync_relay_share_grants WHERE parent_grant_id = ? AND status = 'active'",
        )
        .get(parentId) as { total: number };
      const restored = grants.filter(
        (expected) => storage.getShareGrant(expected.grantId)?.parentGrantId === parentId,
      ).length;
      if (active.total + restored > ACTIVE_LINK_DEPENDENT_GRANT_LIMIT)
        throw relayError("conflict", "The link has too many recipients to undo this removal.");
    }
    for (const credential of credentials) {
      const retained = storage.db
        .prepare(`SELECT 1 FROM sync_relay_link_credentials
        WHERE credential_id = ? AND grant_id = ? AND retired_at_ms IS NOT NULL`)
        .get(credential.credential_id, credential.grant_id);
      if (!retained) throw relayError("conflict", "The original link is no longer available.");
    }
    for (const { grantId } of grants) {
      const grant = storage.getShareGrant(grantId)!;
      storage.db
        .prepare(`UPDATE sync_relay_share_grants
      SET status = 'active', revoked_at_ms = NULL, generation = generation + 1 WHERE grant_id = ?`)
        .run(grantId);
      if (grant.principalKind === "link" || grant.parentGrantId !== null) continue;
      // Undo puts back what was removed, so only a share made since is in its way.
      // An account's address counts too, so an invitation waiting there is found.
      const { recipient } = input;
      refuseSecondFileShare(
        storage,
        input.shareId,
        {
          userId: grant.principalUserId ?? recipient?.userId ?? null,
          email:
            grant.principalEmail ??
            (recipient && recipient.userId === grant.principalUserId ? recipient.email : null),
        },
        grant.revokedAtMs ?? 0,
      );
    }
    restoreCanvasRoom(storage, input.shareId, input.recipient);
    const share = storage.getShare(input.shareId);
    if (share !== null) {
      const hasActiveNonOwnerGrant = grants.some((expected) => {
        const restored = storage.getShareGrant(expected.grantId);
        if (!restored) return false;
        if (restored.principalKind === "user" && restored.principalUserId === share.granterUserId) {
          return false;
        }
        if (restored.principalKind === "email" && restored.principalUserId === null) {
          return false;
        }
        return true;
      });
      if (hasActiveNonOwnerGrant) {
        pauseIncomingWebhooksForWorkspaceSharesInTx(storage, share.workspaceId, input.nowMs);
      }
    }
    for (const credential of credentials)
      storage.db
        .prepare(`UPDATE sync_relay_link_credentials
      SET retired_at_ms = NULL, generation = (SELECT generation FROM sync_relay_share_grants WHERE grant_id = ?)
      WHERE credential_id = ?`)
        .run(credential.grant_id, credential.credential_id);
    for (const proposalId of JSON.parse(receipt.proposals_json) as string[]) {
      const reopened = storage.db
        .prepare(`UPDATE sync_relay_share_proposals SET state = 'open', settled_at_ms = NULL
        WHERE proposal_id = ? AND share_id = ? AND state = 'declined'`)
        .run(proposalId, input.shareId);
      if (Number(reopened.changes ?? 0) > 0) {
        // Leave ops that had already been accepted untouched; only reopen ops
        // that were declined by the removal.
        storage.db
          .prepare(
            `UPDATE sync_relay_share_proposal_ops SET state = 'open'
             WHERE proposal_id = ? AND state = 'declined'`,
          )
          .run(proposalId);
      }
    }
    storage.db
      .prepare("UPDATE sync_relay_share_removals SET undone = 1 WHERE undo_id = ?")
      .run(input.undoId);
  });
}

function withholdFromUndo(
  storage: StorageContext,
  shareId: string,
  grantIds: ReadonlySet<string>,
): void {
  const receipts = storage.db
    .prepare(
      `SELECT undo_id, grants_json, removed_grant_id FROM sync_relay_share_removals
       WHERE share_id = ? AND undone = 0 AND voided = 0`,
    )
    .all(shareId) as { undo_id: string; grants_json: string; removed_grant_id: string | null }[];
  for (const receipt of receipts) {
    const grants = JSON.parse(receipt.grants_json) as { grantId: string; generation: number }[];
    const kept = grants.filter((grant) => !grantIds.has(grant.grantId));
    if (kept.length === grants.length) continue;
    if (
      kept.length === 0 ||
      (receipt.removed_grant_id !== null && grantIds.has(receipt.removed_grant_id))
    ) {
      storage.db
        .prepare("UPDATE sync_relay_share_removals SET voided = 1 WHERE undo_id = ?")
        .run(receipt.undo_id);
    } else {
      storage.db
        .prepare("UPDATE sync_relay_share_removals SET grants_json = ? WHERE undo_id = ?")
        .run(JSON.stringify(kept), receipt.undo_id);
    }
  }
}

export function leaveShare(
  storage: StorageContext,
  input: { shareId: string; userId: string; nowMs: number; onlyEnded: boolean },
): { ok: false } | { ok: true; left: boolean; workspaceId: string | null } {
  return storage.tx(() => {
    const share = storage.getShare(input.shareId);
    if (!share) {
      const cleared = endedSharesRecorded(storage)
        ? storage.db
            .prepare(
              "DELETE FROM sync_relay_ended_shares WHERE share_id = ? AND recipient_user_id = ?",
            )
            .run(input.shareId, input.userId).changes
        : 0;
      return cleared > 0 ? { ok: true, left: true, workspaceId: null } : { ok: false };
    }
    const selector = parseStoredAnyShareSelectorJson(share.selectorJson);
    // A canvas share's Room comes off the list only with the canvas share.
    const canvas = canvasShareOf(storage, input.shareId);
    if (!selector || canvas?.part === "room") return { ok: false };
    const held = storage.db
      .prepare(
        `SELECT grant_id FROM sync_relay_share_grants
           WHERE share_id = ? AND principal_kind = 'user' AND principal_user_id = ?
             AND status = 'active' AND revoked_at_ms IS NULL`,
      )
      .all(input.shareId, input.userId) as { grant_id: string }[];
    // A member leaves through Members. Only an ended membership comes off the list here.
    if (held.length > 0 && "kind" in selector && selector.kind === "workspace")
      return { ok: false };
    if (held.length > 0 && input.onlyEnded) return { ok: true, left: false, workspaceId: null };
    if (held.length > 0 && "kind" in selector) return { ok: false };
    if (!depart(storage, input.shareId, input)) throw notFound();
    // Leaving a canvas share leaves its Room too.
    if (canvas) depart(storage, canvas.roomShareId, input);
    return { ok: true, left: true, workspaceId: held.length > 0 ? share.workspaceId : null };
  });
}

/** Ends the recipient's grants on a share and takes it off their list; false when they never held it. */
function depart(
  storage: StorageContext,
  shareId: string,
  input: { userId: string; nowMs: number; onlyEnded: boolean },
): boolean {
  const mine = storage.db
    .prepare(
      `SELECT grant_id, status = 'active' AND revoked_at_ms IS NULL AS held
       FROM sync_relay_share_grants
       WHERE share_id = ? AND principal_kind = 'user' AND principal_user_id = ?`,
    )
    .all(shareId, input.userId) as { grant_id: string; held: number }[];
  for (const { grant_id } of mine.filter((row) => row.held)) {
    revokeShareGrantInTransaction(storage, {
      shareId,
      grantId: grant_id,
      revokedAtMs: input.nowMs,
    });
  }
  const [removed] = listRemovedSharesForRecipient(storage, input.userId, shareId);
  if (!removed) return false;
  if (!input.onlyEnded)
    withholdFromUndo(storage, shareId, new Set(mine.map((row) => row.grant_id)));
  storage.db
    .prepare(
      `INSERT INTO sync_relay_share_departures (share_id, recipient_user_id, left_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT (share_id, recipient_user_id) DO UPDATE SET left_at_ms = excluded.left_at_ms`,
    )
    .run(shareId, input.userId, Math.max(Math.trunc(input.nowMs), removed.removedAtMs));
  return true;
}

export function listRemovedSharesInRecipientList(
  storage: StorageContext,
  userId: string,
  shareId?: string,
) {
  const leftAt = new Map(
    (
      storage.db
        .prepare(
          "SELECT share_id, left_at_ms FROM sync_relay_share_departures WHERE recipient_user_id = ?",
        )
        .all(userId) as { share_id: string; left_at_ms: number }[]
    ).map((row) => [row.share_id, row.left_at_ms]),
  );
  // A canvas share's Room shows and comes off the list only as part of its canvas share.
  return listRemovedSharesForRecipient(storage, userId, shareId).filter(
    (row) =>
      (leftAt.get(row.shareId) ?? -1) < row.removedAtMs &&
      canvasShareOf(storage, row.shareId)?.part !== "room",
  );
}

function endedSharesRecorded(storage: StorageContext): boolean {
  return Boolean(
    storage.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_relay_ended_shares'")
      .get(),
  );
}

export function listRemovedSharesForRecipient(
  storage: StorageContext,
  userId: string,
  shareId?: string,
) {
  let rows = storage.db
    .prepare(`SELECT g.share_id, g.grant_id, MAX(g.revoked_at_ms) AS revoked_at_ms
    FROM sync_relay_share_grants g JOIN sync_relay_shares s ON s.share_id = g.share_id
    JOIN sync_relay_workspaces w ON w.workspace_id = s.workspace_id AND w.owner_user_id = s.granter_user_id
    WHERE g.principal_kind = 'user' AND g.principal_user_id = ? AND g.status = 'revoked'
    ${shareId === undefined ? "" : "AND g.share_id = ?"}
    AND NOT EXISTS (SELECT 1 FROM sync_relay_share_grants active
      WHERE active.share_id = g.share_id AND active.principal_user_id = ? AND active.status = 'active')
    GROUP BY g.share_id
    ORDER BY revoked_at_ms DESC, g.grant_id LIMIT 1000`)
    .all(...(shareId === undefined ? [userId, userId] : [userId, shareId, userId])) as {
    share_id: string;
    grant_id: string;
    revoked_at_ms: number;
  }[];
  if (endedSharesRecorded(storage)) {
    const ended = storage.db
      .prepare(
        "SELECT share_id,ended_at_ms FROM sync_relay_ended_shares WHERE recipient_user_id=?" +
          (shareId === undefined ? "" : " AND share_id=?"),
      )
      .all(...(shareId === undefined ? [userId] : [userId, shareId]));
    const byShare = new Map(rows.map((row) => [row.share_id, row]));
    for (const row of ended)
      byShare.set(String(row.share_id), {
        share_id: String(row.share_id),
        grant_id: String(row.share_id),
        revoked_at_ms: Number(row.ended_at_ms),
      });
    rows = [...byShare.values()];
    rows.sort((a, b) => b.revoked_at_ms - a.revoked_at_ms || a.grant_id.localeCompare(b.grant_id));
  }
  return rows.slice(0, 1000).map((row) => ({
    shareId: row.share_id,
    grantId: row.grant_id,
    message: "The owner removed your access." as const,
    removedAtMs: row.revoked_at_ms,
  }));
}
