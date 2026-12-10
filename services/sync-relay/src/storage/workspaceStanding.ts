import { MEMBER_ACTION_ROLES } from "@dohc/security-contract/workspace-members";
import { notFound, relayError, type RelayError } from "../errors";
import { authorizeShareGrantAction, type ShareAction } from "../shareAuthorization";
import { isWorkspaceSelector } from "../shareFilter";
import type { WorkspaceShareSelector } from "../workspaceReach";
import { accountIsFenced } from "./accountDeletion";
import type { StorageContext } from "./context";
import type { SyncRelayStorage } from "./types";

// A caller's standing in one workspace: the Owner, or an Admin or Member
// through an active entry whose grant on the workspace share is current at
// the access the role gives (Edit for an Admin, the member level otherwise).
//
// Every read is of current rows, in the caller's transaction. Nothing here
// opens a transaction or caches, so a write that reads standing inside its
// own `storage.tx` gets an answer that cannot go stale before it commits.
//
// A fenced caller has no standing, and nor does anyone in a fenced owner's
// workspace. Account deletion marks a workspace deleted in the transaction
// that fences its owner, so a deleted workspace gives nobody standing either.

/** An Admin or Member holds a current grant on the workspace share; the Owner holds none. */
export type WorkspaceStanding =
  | { readonly role: "owner"; readonly memberId: "owner"; readonly grantId: null }
  | { readonly role: "admin" | "member"; readonly memberId: string; readonly grantId: string };

/**
 * Who may do each relay action that depends on standing: anyone in the
 * workspace, a manager (the Owner or an Admin), or only the Owner. The
 * Members rows are the client contract's own table. Like `memberMay`, a row
 * gates the caller alone: removing an Admin also needs the Owner, which
 * `removeWorkspaceMember` checks against the person removed.
 */
export const STANDING_ACTIONS = {
  ...MEMBER_ACTION_ROLES,
  folderRules: "manager",
  groups: "manager",
  memberApps: "manager",
} as const satisfies Record<string, "anyone" | "manager" | "owner">;
export type StandingAction = keyof typeof STANDING_ACTIONS;

/** `not-found` when the caller has no standing; `forbidden` when their role does not allow the action. */
export type StandingRefusal = "not-found" | "forbidden";
export type StandingResult =
  | { ok: true; standing: WorkspaceStanding }
  | { ok: false; reason: StandingRefusal };

/** What every door answers a refusal with: 404 `not_found`, or 403 `members_forbidden`. */
export function standingRefusalError(reason: StandingRefusal): RelayError {
  return reason === "forbidden" ? relayError("members_forbidden") : notFound();
}

// The entry's grant is active, held by the entry's account directly, on the
// membership's share, at the access the entry's role gives.
const CURRENT_ENTRY_GRANT = `FROM sync_relay_workspace_members AS m
  JOIN sync_relay_workspace_memberships AS ms ON ms.workspace_id = m.workspace_id
  JOIN sync_relay_share_grants AS g ON g.grant_id = m.grant_id AND g.share_id = ms.share_id
  WHERE m.state = 'active' AND g.status = 'active' AND g.principal_kind = 'user'
    AND g.principal_user_id = m.user_id AND g.parent_grant_id IS NULL
    AND g.access = CASE m.role WHEN 'admin' THEN 'edit' ELSE ms.member_level END`;

const isEntryRole = (role: unknown): role is "admin" | "member" =>
  role === "admin" || role === "member";

/** The caller's standing in the workspace, or null when they have none. */
export function workspaceStanding(
  storage: SyncRelayStorage,
  workspaceId: string,
  userId: string,
): WorkspaceStanding | null {
  const { db } = storage as StorageContext;
  if (accountIsFenced(storage, userId)) return null;
  const owner = db
    .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?")
    .get(workspaceId);
  if (!owner) return null;
  const ownerUserId = String(owner.owner_user_id);
  if (ownerUserId === userId) return { role: "owner", memberId: "owner", grantId: null };
  if (accountIsFenced(storage, ownerUserId)) return null;
  const entry = db
    .prepare(
      `SELECT m.member_id, m.role, m.grant_id ${CURRENT_ENTRY_GRANT}
       AND m.workspace_id = ? AND m.user_id = ?`,
    )
    .get(workspaceId, userId);
  return entry && isEntryRole(entry.role)
    ? { role: entry.role, memberId: String(entry.member_id), grantId: String(entry.grant_id) }
    : null;
}

/**
 * The role of the active entry a grant on a workspace share belongs to, while
 * the grant is current, or null. Share authorization asks this for every
 * workspace grant.
 */
export function workspaceMemberGrantRole(
  storage: SyncRelayStorage,
  shareId: string,
  grantId: string,
): "admin" | "member" | null {
  const row = (storage as StorageContext).db
    .prepare(`SELECT m.role ${CURRENT_ENTRY_GRANT} AND ms.share_id = ? AND m.grant_id = ?`)
    .get(shareId, grantId);
  return isEntryRole(row?.role) ? row.role : null;
}

/** The caller's standing when it allows `action`. */
export function standingFor(
  storage: SyncRelayStorage,
  workspaceId: string,
  userId: string,
  action: StandingAction,
): StandingResult {
  const standing = workspaceStanding(storage, workspaceId, userId);
  if (!standing) return { ok: false, reason: "not-found" };
  const needs: "anyone" | "manager" | "owner" = STANDING_ACTIONS[action];
  return needs === "anyone" ||
    standing.role === "owner" ||
    (needs === "manager" && standing.role === "admin")
    ? { ok: true, standing }
    : { ok: false, reason: "forbidden" };
}

/** What a Member or Admin reaches through their current grant on the workspace share. */
export interface MemberShare {
  grantId: string;
  shareId: string;
  /** The workspace share's granter, which the membership's trigger holds to the workspace's owner. */
  ownerUserId: string;
  selector: WorkspaceShareSelector;
}

/**
 * The caller's reach as a Member or Admin, with their grant authorized for
 * `action` as every other door authorizes it, so folder and Group rules
 * narrow it. Null for the Owner and for anyone without standing.
 */
export function memberShare(
  storage: SyncRelayStorage,
  workspaceId: string,
  userId: string,
  action: ShareAction,
): MemberShare | null {
  const grantId = workspaceStanding(storage, workspaceId, userId)?.grantId;
  if (!grantId) return null;
  const authorized = authorizeShareGrantAction({
    storage,
    grantId,
    principal: { kind: "user", userId },
    action,
  });
  return authorized.ok &&
    authorized.share.workspaceId === workspaceId &&
    isWorkspaceSelector(authorized.effectiveSelector)
    ? {
        grantId,
        shareId: authorized.share.shareId,
        ownerUserId: authorized.share.granterUserId,
        selector: authorized.effectiveSelector,
      }
    : null;
}
