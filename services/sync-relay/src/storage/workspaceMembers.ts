import { randomUUID } from "node:crypto";
import {
  DEFAULT_MEMBER_LEVEL,
  MAX_WORKSPACE_MEMBERS,
  memberMay,
  type MemberAction,
  type MemberLevel,
  type WorkspaceRole,
} from "@dohc/security-contract/workspace-members";
import { accountIsFenced } from "./accountDeletion";
import { startPersonalAgentsInMembership } from "./personalAgents";
import type { StorageContext } from "./context";
import {
  insertShare,
  insertShareGrant,
  revokeShareGrantInTransaction,
  revokeShareInTransaction,
} from "./shares";
import type { SqliteDb } from "./types";
import { workspaceAdminOrigin } from "../relayLogInputs";
import { notifyDesktopReadiness } from "../desktopReadinessChanges";
import { appendLogBatchInTransaction, maxOriginSeq } from "./log";
import {
  insertCreatedGroupRule,
  readWorkspaceGroupRules,
  setWorkspaceGroupRule,
  type GroupMembersLevel,
} from "./groupRules";
import { workspaceUsageBytes } from "./workspaces";
import {
  standingFor,
  workspaceMemberGrantRole,
  workspaceStanding,
  type WorkspaceStanding,
} from "./workspaceStanding";

// Workspace members and roles.
//
// A workspace has at most one membership. It names one `{"kind":"workspace"}`
// share, and every person in the workspace holds one independent grant on it
// through their member entry. The owner is the workspace's owner
// (`sync_relay_workspaces.owner_user_id`) and has no entry.
//
// Authorization honours a grant on that share only while an active entry
// holds it at the access the entry's role gives (Edit for an admin, the
// member level otherwise), so a grant and entry that disagree give no access.

type Bound<F> = F extends (storage: never, ...args: infer A) => infer R ? (...args: A) => R : never;

/**
 * A workspace's members, as `storage.members`. Each change runs in a write
 * transaction of its own and checks the actor's role inside it. A change that
 * narrows or ends a grant on the workspace share wakes desktops waiting on it.
 * Reads open no write transaction; inside a caller's transaction they read its
 * snapshot.
 */
export interface WorkspaceMembers {
  readonly roleOf: Bound<typeof workspaceRoleOf>;
  readonly grantRole: Bound<typeof workspaceMemberGrantRole>;
  readonly grantIsCurrent: Bound<typeof workspaceMemberGrantIsCurrent>;
  readonly joined: Bound<typeof listJoinedWorkspaces>;
  readonly levelChangedBy: Bound<typeof workspaceLevelChangedBy>;
  readonly read: Bound<typeof readWorkspaceMembers>;
  readonly membershipByShare: Bound<typeof getWorkspaceMembershipByShare>;
  readonly invite: Bound<typeof inviteWorkspaceMember>;
  readonly setLevel: Bound<typeof setWorkspaceMemberLevel>;
  readonly setRole: Bound<typeof setWorkspaceMemberRole>;
  readonly remove: Bound<typeof removeWorkspaceMember>;
  readonly letBackIn: Bound<typeof letWorkspaceMemberBackIn>;
  readonly leave: Bound<typeof leaveWorkspace>;
  readonly end: Bound<typeof endWorkspaceMembership>;
  readonly changeInviteLink: Bound<typeof changeWorkspaceInviteLink>;
  readonly inviteLinkAdmitsSignUp: Bound<typeof inviteLinkAdmitsSignUp>;
  readonly previewJoin: Bound<typeof previewWorkspaceJoin>;
  readonly join: Bound<typeof joinWorkspace>;
  readonly createGroup: Bound<typeof createWorkspaceGroup>;
  readonly setGroupRule: Bound<typeof setWorkspaceGroupRule>;
}

/**
 * Binds the members' operations to the registry. `storage` must be the
 * registry object itself: readiness notices and the account fence are keyed
 * on it.
 */
export function createWorkspaceMembers(storage: StorageContext): WorkspaceMembers {
  const bind =
    <A extends unknown[], R>(operation: (storage: StorageContext, ...args: A) => R) =>
    (...args: A): R =>
      operation(storage, ...args);
  return {
    roleOf: bind(workspaceRoleOf),
    grantRole: bind(workspaceMemberGrantRole),
    grantIsCurrent: bind(workspaceMemberGrantIsCurrent),
    joined: bind(listJoinedWorkspaces),
    levelChangedBy: bind(workspaceLevelChangedBy),
    read: bind(readWorkspaceMembers),
    membershipByShare: bind(getWorkspaceMembershipByShare),
    invite: bind(inviteWorkspaceMember),
    setLevel: bind(setWorkspaceMemberLevel),
    setRole: bind(setWorkspaceMemberRole),
    remove: bind(removeWorkspaceMember),
    letBackIn: bind(letWorkspaceMemberBackIn),
    leave: bind(leaveWorkspace),
    end: bind(endWorkspaceMembership),
    changeInviteLink: bind(changeWorkspaceInviteLink),
    inviteLinkAdmitsSignUp: bind(inviteLinkAdmitsSignUp),
    previewJoin: bind(previewWorkspaceJoin),
    join: bind(joinWorkspace),
    createGroup: bind(createWorkspaceGroup),
    setGroupRule: bind(setWorkspaceGroupRule),
  };
}

const MARKER = "workspace-members-v1";
const MEMBERSHIPS = "sync_relay_workspace_memberships";
const MEMBERS = "sync_relay_workspace_members";
const INVITE_LINKS = "sync_relay_workspace_invite_links";
export const WORKSPACE_NAME_MAX_CHARS = 160;
export const WORKSPACE_SHARE_SELECTOR_JSON = '{"kind":"workspace"}';

const SCHEMA = {
  [MEMBERSHIPS]: `CREATE TABLE ${MEMBERSHIPS} (
  workspace_id TEXT PRIMARY KEY REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  share_id TEXT NOT NULL UNIQUE REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
  member_level TEXT NOT NULL DEFAULT 'comment' CHECK (member_level IN ('view', 'comment', 'edit')),
  workspace_name TEXT NOT NULL CHECK (length(workspace_name) BETWEEN 1 AND ${WORKSPACE_NAME_MAX_CHARS}),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT`,
  [MEMBERS]: `CREATE TABLE ${MEMBERS} (
  member_id TEXT PRIMARY KEY CHECK (length(member_id) BETWEEN 1 AND 128 AND member_id <> 'owner'),
  workspace_id TEXT NOT NULL REFERENCES ${MEMBERSHIPS}(workspace_id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL UNIQUE,
  user_id TEXT,
  email TEXT CHECK (email IS NULL OR length(email) BETWEEN 1 AND 320),
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  state TEXT NOT NULL CHECK (state IN ('invited', 'active', 'removed')),
  invited_at_ms INTEGER,
  joined_at_ms INTEGER,
  ended_at_ms INTEGER,
  CHECK ((state = 'invited') = (user_id IS NULL)),
  CHECK (state <> 'invited' OR email IS NOT NULL),
  CHECK ((state = 'removed') = (ended_at_ms IS NOT NULL)),
  CHECK (state <> 'active' OR joined_at_ms IS NOT NULL)
) STRICT`,
  idx_sync_relay_workspace_members_account: `CREATE UNIQUE INDEX idx_sync_relay_workspace_members_account
  ON ${MEMBERS}(workspace_id, user_id) WHERE user_id IS NOT NULL`,
  idx_sync_relay_workspace_members_invite: `CREATE UNIQUE INDEX idx_sync_relay_workspace_members_invite
  ON ${MEMBERS}(workspace_id, email) WHERE state = 'invited'`,
  idx_sync_relay_workspace_members_email: `CREATE INDEX idx_sync_relay_workspace_members_email
  ON ${MEMBERS}(email) WHERE state = 'invited'`,
  [INVITE_LINKS]: `CREATE TABLE ${INVITE_LINKS} (
  workspace_id TEXT PRIMARY KEY REFERENCES ${MEMBERSHIPS}(workspace_id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL UNIQUE,
  secret_sealed TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
) STRICT`,
  sync_relay_workspace_membership_share: `CREATE TRIGGER sync_relay_workspace_membership_share
  BEFORE INSERT ON ${MEMBERSHIPS} BEGIN
  SELECT RAISE(ABORT, 'workspace membership needs its workspace share') WHERE NOT EXISTS (
    SELECT 1 FROM sync_relay_shares AS s JOIN sync_relay_workspaces AS w ON w.workspace_id = s.workspace_id
    WHERE s.share_id = NEW.share_id AND s.workspace_id = NEW.workspace_id
      AND s.selector_json = '${WORKSPACE_SHARE_SELECTOR_JSON}' AND s.granter_user_id = w.owner_user_id); END`,
} as const;

const normalize = (sql: string) => sql.trim().replace(/;$/u, "").replace(/\s+/gu, " ");

function assertSchema(db: SqliteDb): void {
  const names = Object.keys(SCHEMA);
  const rows = db
    .prepare(
      `SELECT name, sql FROM sqlite_schema WHERE name IN (${names.map(() => "?").join(", ")})`,
    )
    .all(...names);
  const schema: Record<string, string> = SCHEMA;
  if (
    rows.length !== names.length ||
    rows.some(
      (row) =>
        typeof row.sql !== "string" ||
        normalize(row.sql) !== normalize(schema[row.name as string]!),
    )
  ) {
    throw new Error("workspace member schema is missing or damaged");
  }
}

export function initializeWorkspaceMemberSchema(db: SqliteDb): void {
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(MARKER)) {
    assertSchema(db);
    return;
  }
  const names = Object.keys(SCHEMA);
  if (
    db
      .prepare(`SELECT 1 FROM sqlite_schema WHERE name IN (${names.map(() => "?").join(", ")})`)
      .get(...names)
  ) {
    throw new Error("unmarked workspace member schema already exists");
  }
  for (const sql of Object.values(SCHEMA)) db.exec(sql);
  assertSchema(db);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    MARKER,
    Date.now(),
  );
}

// Who last set the members' level. The relay's own record, so a member's
// computer can name the person; it goes with the membership.
const LEVEL_CHANGES_MARKER = "workspace-level-changes-v1";
const LEVEL_CHANGES = "sync_relay_workspace_level_changes";
const LEVEL_CHANGES_SQL = `CREATE TABLE ${LEVEL_CHANGES} (
  workspace_id TEXT PRIMARY KEY REFERENCES ${MEMBERSHIPS}(workspace_id) ON DELETE CASCADE,
  member_level TEXT NOT NULL CHECK (member_level IN ('view', 'comment', 'edit')),
  changed_by_user_id TEXT NOT NULL,
  changed_at_ms INTEGER NOT NULL CHECK (changed_at_ms >= 0)
) STRICT`;

export function initializeWorkspaceLevelChanges(db: SqliteDb): void {
  const assert = () => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(LEVEL_CHANGES);
    if (typeof row?.sql !== "string" || normalize(row.sql) !== normalize(LEVEL_CHANGES_SQL)) {
      throw new Error("workspace level change schema is missing or damaged");
    }
  };
  if (
    db
      .prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?")
      .get(LEVEL_CHANGES_MARKER)
  )
    return assert();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(LEVEL_CHANGES)) {
    throw new Error("unmarked workspace level change schema already exists");
  }
  db.exec(LEVEL_CHANGES_SQL);
  assert();
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    LEVEL_CHANGES_MARKER,
    Date.now(),
  );
}

/** The account that set the members' current level, or null when no record names one. */
function workspaceLevelChangedBy(storage: StorageContext, workspaceId: string): string | null {
  const row = storage.db
    .prepare(`SELECT c.changed_by_user_id FROM ${LEVEL_CHANGES} c
    JOIN ${MEMBERSHIPS} m USING (workspace_id) WHERE c.workspace_id = ? AND c.member_level = m.member_level`)
    .get(workspaceId);
  return row ? String(row.changed_by_user_id) : null;
}

export type StoredMemberState = "invited" | "active" | "removed";

export interface WorkspaceMembershipRow {
  workspaceId: string;
  shareId: string;
  memberLevel: MemberLevel;
  workspaceName: string;
  createdAtMs: number;
}

export interface WorkspaceMemberRow {
  memberId: string;
  workspaceId: string;
  grantId: string;
  userId: string | null;
  email: string | null;
  role: "admin" | "member";
  state: StoredMemberState;
  invitedAtMs: number | null;
  joinedAtMs: number | null;
  endedAtMs: number | null;
}

export interface WorkspaceInviteLinkRow {
  workspaceId: string;
  secretHash: string;
  secretSealed: string;
  generation: number;
  enabled: boolean;
}

/** The sealed secret for a link generation. The relay derives both from one fresh token. */
export interface MintedInviteSecret {
  secretHash: string;
  secretSealed: string;
}

export interface WorkspaceMembersSnapshot {
  workspaceId: string;
  ownerUserId: string;
  membership: WorkspaceMembershipRow | null;
  viewer: { role: WorkspaceRole; memberId: string };
  members: WorkspaceMemberRow[];
  inviteLink: WorkspaceInviteLinkRow | null;
  /** Each Group's active rule. Only the owner and admins read it, since it names hidden Groups. */
  groupRules: Array<{ channelWireId: string; level: GroupMembersLevel }> | null;
}

const nullableString = (value: unknown) =>
  value === null || value === undefined ? null : String(value);
const nullableNumber = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

function rowToMembership(row: Record<string, unknown>): WorkspaceMembershipRow {
  return {
    workspaceId: String(row.workspace_id),
    shareId: String(row.share_id),
    memberLevel: String(row.member_level) as MemberLevel,
    workspaceName: String(row.workspace_name),
    createdAtMs: Number(row.created_at_ms),
  };
}

function rowToMember(row: Record<string, unknown>): WorkspaceMemberRow {
  return {
    memberId: String(row.member_id),
    workspaceId: String(row.workspace_id),
    grantId: String(row.grant_id),
    userId: nullableString(row.user_id),
    email: nullableString(row.email),
    role: String(row.role) as WorkspaceMemberRow["role"],
    state: String(row.state) as StoredMemberState,
    invitedAtMs: nullableNumber(row.invited_at_ms),
    joinedAtMs: nullableNumber(row.joined_at_ms),
    endedAtMs: nullableNumber(row.ended_at_ms),
  };
}

function rowToInviteLink(row: Record<string, unknown>): WorkspaceInviteLinkRow {
  return {
    workspaceId: String(row.workspace_id),
    secretHash: String(row.secret_hash),
    secretSealed: String(row.secret_sealed),
    generation: Number(row.generation),
    enabled: Number(row.enabled) === 1,
  };
}

export function getWorkspaceMembership(
  storage: StorageContext,
  workspaceId: string,
): WorkspaceMembershipRow | null {
  const row = storage.db
    .prepare(`SELECT * FROM ${MEMBERSHIPS} WHERE workspace_id = ?`)
    .get(workspaceId);
  return row ? rowToMembership(row) : null;
}

export function getWorkspaceMembershipByShare(
  storage: StorageContext,
  shareId: string,
): WorkspaceMembershipRow | null {
  const row = storage.db.prepare(`SELECT * FROM ${MEMBERSHIPS} WHERE share_id = ?`).get(shareId);
  return row ? rowToMembership(row) : null;
}

function memberById(
  storage: StorageContext,
  workspaceId: string,
  memberId: string,
): WorkspaceMemberRow | null {
  const row = storage.db
    .prepare(`SELECT * FROM ${MEMBERS} WHERE workspace_id = ? AND member_id = ?`)
    .get(workspaceId, memberId);
  return row ? rowToMember(row) : null;
}

function memberByAccount(
  storage: StorageContext,
  workspaceId: string,
  userId: string,
): WorkspaceMemberRow | null {
  const row = storage.db
    .prepare(`SELECT * FROM ${MEMBERS} WHERE workspace_id = ? AND user_id = ?`)
    .get(workspaceId, userId);
  return row ? rowToMember(row) : null;
}

function inviteLinkOf(storage: StorageContext, workspaceId: string): WorkspaceInviteLinkRow | null {
  const row = storage.db
    .prepare(`SELECT * FROM ${INVITE_LINKS} WHERE workspace_id = ?`)
    .get(workspaceId);
  return row ? rowToInviteLink(row) : null;
}

function ownerOf(storage: StorageContext, workspaceId: string): string | null {
  const row = storage.db
    .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?")
    .get(workspaceId);
  return row ? String(row.owner_user_id) : null;
}

/** Whether a grant on a workspace share belongs to an active entry (`workspaceMemberGrantRole`). */
function workspaceMemberGrantIsCurrent(
  storage: StorageContext,
  shareId: string,
  grantId: string,
): boolean {
  return workspaceMemberGrantRole(storage, shareId, grantId) !== null;
}

/** The caller's role in the workspace, or null when they are not in it (`workspaceStanding`). */
export function workspaceRoleOf(
  storage: StorageContext,
  workspaceId: string,
  userId: string,
): WorkspaceStanding | null {
  return workspaceStanding(storage, workspaceId, userId);
}

/** The workspaces this account is a current member or admin of, with the grant each holds. */
function listJoinedWorkspaces(
  storage: StorageContext,
  userId: string,
): Array<{ workspaceId: string; name: string; grantId: string }> {
  return storage.readTx(() =>
    storage.db
      .prepare(
        `SELECT m.workspace_id, ms.workspace_name FROM ${MEMBERS} AS m
       JOIN ${MEMBERSHIPS} AS ms ON ms.workspace_id = m.workspace_id
       WHERE m.user_id = ? AND m.state = 'active' ORDER BY ms.workspace_name, m.workspace_id`,
      )
      .all(userId)
      .flatMap((row) => {
        const workspaceId = String(row.workspace_id);
        const grantId = workspaceStanding(storage, workspaceId, userId)?.grantId;
        return grantId ? [{ workspaceId, name: String(row.workspace_name), grantId }] : [];
      }),
  );
}

function readWorkspaceMembers(
  storage: StorageContext,
  workspaceId: string,
  viewerUserId: string,
): WorkspaceMembersSnapshot | null {
  return storage.readTx(() => {
    const standing = workspaceRoleOf(storage, workspaceId, viewerUserId);
    if (!standing) return null;
    // The view names the viewer's role and entry, never the grant behind it.
    const viewer = { role: standing.role, memberId: standing.memberId };
    const membership = getWorkspaceMembership(storage, workspaceId);
    const members = membership
      ? storage.db
          .prepare(
            `SELECT * FROM ${MEMBERS} WHERE workspace_id = ?
         ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'invited' THEN 1 ELSE 2 END,
           CASE role WHEN 'admin' THEN 0 ELSE 1 END, COALESCE(joined_at_ms, invited_at_ms, ended_at_ms), member_id`,
          )
          .all(workspaceId)
          .map(rowToMember)
      : [];
    return {
      workspaceId,
      ownerUserId: ownerOf(storage, workspaceId)!,
      membership,
      viewer,
      members,
      inviteLink: membership ? inviteLinkOf(storage, workspaceId) : null,
      groupRules: viewer.role === "member" ? null : readWorkspaceGroupRules(storage, workspaceId),
    };
  });
}

// --- changes ----------------------------------------------------------------

export type MemberChangeRefusal =
  | "not-found"
  | "forbidden"
  | "name-required"
  | "already-member"
  | "removed"
  | "full"
  | "account-unavailable";

export type MemberChangeResult<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; reason: MemberChangeRefusal };

const refuse = (reason: MemberChangeRefusal) => ({ ok: false as const, reason });

/** Runs a change in one transaction, for a caller whose role allows `action`. */
function asActor<T>(
  storage: StorageContext,
  workspaceId: string,
  userId: string,
  action: MemberAction,
  change: (actor: { role: WorkspaceRole; memberId: string }) => MemberChangeResult<T>,
): MemberChangeResult<T> {
  return storage.tx(() => {
    const actor = standingFor(storage, workspaceId, userId, action);
    return actor.ok ? change(actor.standing) : actor;
  });
}

function accessFor(membership: WorkspaceMembershipRow, role: "admin" | "member"): MemberLevel {
  return role === "admin" ? "edit" : membership.memberLevel;
}

function seatsTaken(storage: StorageContext, workspaceId: string): number {
  return Number(
    storage.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${MEMBERS} WHERE workspace_id = ? AND state IN ('invited', 'active')`,
      )
      .get(workspaceId)!.n,
  );
}

/** The membership, made on first use with the owner's name for the workspace. */
function ensureMembership(
  storage: StorageContext,
  input: {
    workspaceId: string;
    ownerUserId: string;
    workspaceName: string | undefined;
    newShareId: () => string;
    nowMs: number;
  },
): WorkspaceMembershipRow | null {
  const existing = getWorkspaceMembership(storage, input.workspaceId);
  if (existing) return existing;
  const name = input.workspaceName;
  if (name === undefined) return null;
  const shareId = input.newShareId();
  insertShare(storage, {
    shareId,
    workspaceId: input.workspaceId,
    granterUserId: input.ownerUserId,
    selectorJson: WORKSPACE_SHARE_SELECTOR_JSON,
    createdAtMs: input.nowMs,
  });
  storage.db
    .prepare(
      `INSERT INTO ${MEMBERSHIPS} (workspace_id, share_id, member_level, workspace_name, created_at_ms) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(input.workspaceId, shareId, DEFAULT_MEMBER_LEVEL, name, Math.trunc(input.nowMs));
  return getWorkspaceMembership(storage, input.workspaceId);
}

function grantFor(input: {
  grantId: string;
  shareId: string;
  access: MemberLevel;
  nowMs: number;
  principal: { kind: "user"; userId: string } | { kind: "email"; email: string };
}) {
  return {
    grantId: input.grantId,
    shareId: input.shareId,
    principalKind: input.principal.kind,
    principalUserId: input.principal.kind === "user" ? input.principal.userId : null,
    principalEmail: input.principal.kind === "email" ? input.principal.email : null,
    access: input.access,
    generation: 1,
    status: "active" as const,
    createdAtMs: Math.trunc(input.nowMs),
    revokedAtMs: null,
    parentGrantId: null,
  };
}

/** A notice tells the person they were added. It waits while the grant is still an email invite. */
function queueAddedNotice(storage: StorageContext, grantId: string, nowMs: number): void {
  storage.db
    .prepare(
      "INSERT INTO sync_relay_share_notice_deliveries (grant_id, created_at_ms) VALUES (?, ?)",
    )
    .run(grantId, Math.trunc(nowMs));
}

function inviteWorkspaceMember(
  storage: StorageContext,
  input: {
    workspaceId: string;
    actorUserId: string;
    workspaceName: string | undefined;
    email: string;
    /** The account that holds this verified email, when one does. */
    recipientUserId: string | null;
    newMemberId: () => string;
    newGrantId: () => string;
    newShareId: () => string;
    nowMs: number;
  },
): MemberChangeResult<{ invitation: WorkspaceInvitation }> {
  return asActor(storage, input.workspaceId, input.actorUserId, "invite", () => {
    const ownerUserId = ownerOf(storage, input.workspaceId)!;
    const recipient = input.recipientUserId;
    if (recipient === ownerUserId) return refuse("already-member");
    if (recipient !== null && accountIsFenced(storage, recipient))
      return refuse("account-unavailable");
    const membership = ensureMembership(storage, { ...input, ownerUserId });
    if (!membership) return refuse("name-required");
    const nowMs = Math.trunc(input.nowMs);
    const existing =
      recipient === null ? null : memberByAccount(storage, input.workspaceId, recipient);
    if (existing?.state === "removed") return refuse("removed");
    // Inviting someone already here, or an address already invited, emails them again.
    const repeated =
      existing?.state === "active"
        ? existing.grantId
        : storage.db
            .prepare(
              `SELECT grant_id FROM ${MEMBERS} WHERE workspace_id = ? AND state = 'invited' AND email = ?`,
            )
            .get(input.workspaceId, input.email)?.grant_id;
    if (repeated !== undefined)
      return { ok: true, invitation: invitationOf(membership, String(repeated)) };
    if (seatsTaken(storage, input.workspaceId) >= MAX_WORKSPACE_MEMBERS) return refuse("full");
    const grantId = input.newGrantId();
    storage.db
      .prepare(
        `INSERT INTO ${MEMBERS} (member_id, workspace_id, grant_id, user_id, email, role, state, invited_at_ms, joined_at_ms)
       VALUES (?, ?, ?, ?, ?, 'member', ?, ?, ?)`,
      )
      .run(
        input.newMemberId(),
        input.workspaceId,
        grantId,
        recipient,
        recipient === null ? input.email : null,
        recipient === null ? "invited" : "active",
        nowMs,
        recipient === null ? null : nowMs,
      );
    insertShareGrant(
      storage,
      grantFor({
        grantId,
        shareId: membership.shareId,
        access: accessFor(membership, "member"),
        nowMs,
        principal:
          recipient === null
            ? { kind: "email", email: input.email }
            : { kind: "user", userId: recipient },
      }),
    );
    queueAddedNotice(storage, grantId, nowMs);
    if (recipient !== null) startPersonalAgentsInMembership(storage, input.workspaceId, recipient);
    return { ok: true, invitation: invitationOf(membership, grantId) };
  });
}

/** What an invitation email names: the invite's grant, and what it gives now. */
export interface WorkspaceInvitation {
  grantId: string;
  shareId: string;
  workspaceName: string;
  access: MemberLevel;
}

function invitationOf(membership: WorkspaceMembershipRow, grantId: string): WorkspaceInvitation {
  return {
    grantId,
    shareId: membership.shareId,
    workspaceName: membership.workspaceName,
    access: accessFor(membership, "member"),
  };
}

/** Re-grants every entry at its role's access. A level or role change ends held requests, as revocation does. */
function retuneGrants(
  storage: StorageContext,
  membership: WorkspaceMembershipRow,
  entries: readonly WorkspaceMemberRow[],
): void {
  const update = storage.db.prepare(
    `UPDATE sync_relay_share_grants SET access = ?, generation = generation + 1
     WHERE grant_id = ? AND share_id = ? AND status = 'active' AND access <> ?`,
  );
  for (const entry of entries) {
    if (entry.state !== "active" && entry.state !== "invited") continue;
    const access = accessFor(membership, entry.role);
    update.run(access, entry.grantId, membership.shareId, access);
  }
  // Even with no grant row changed: an Admin made a Member keeps Edit, yet
  // folder rules now apply to them.
  notifyDesktopReadiness(storage, { shareId: membership.shareId });
}

/** Sets what members can do. With no membership yet, as before the first invite or after one ended, the name starts one. */
function setWorkspaceMemberLevel(
  storage: StorageContext,
  input: {
    workspaceId: string;
    actorUserId: string;
    level: MemberLevel;
    workspaceName: string | undefined;
    newShareId: () => string;
    nowMs: number;
  },
): MemberChangeResult {
  return asActor(storage, input.workspaceId, input.actorUserId, "level", () => {
    const before = ensureMembership(storage, {
      ...input,
      ownerUserId: ownerOf(storage, input.workspaceId)!,
      nowMs: Math.trunc(input.nowMs),
    });
    if (!before) return refuse("name-required");
    if (before.memberLevel === input.level) return { ok: true };
    storage.db
      .prepare(`UPDATE ${MEMBERSHIPS} SET member_level = ? WHERE workspace_id = ?`)
      .run(input.level, input.workspaceId);
    storage.db
      .prepare(`INSERT INTO ${LEVEL_CHANGES} (workspace_id, member_level, changed_by_user_id, changed_at_ms)
      VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET member_level = excluded.member_level,
      changed_by_user_id = excluded.changed_by_user_id, changed_at_ms = excluded.changed_at_ms`)
      .run(input.workspaceId, input.level, input.actorUserId, Math.trunc(input.nowMs));
    const membership = getWorkspaceMembership(storage, input.workspaceId)!;
    const entries = storage.db
      .prepare(
        `SELECT * FROM ${MEMBERS} WHERE workspace_id = ? AND role = 'member' AND state IN ('invited', 'active')`,
      )
      .all(input.workspaceId)
      .map(rowToMember);
    retuneGrants(storage, membership, entries);
    return { ok: true };
  });
}

/** The entry `memberId` names, while it is invited or active. */
function currentEntry(storage: StorageContext, workspaceId: string, memberId: string) {
  const membership = getWorkspaceMembership(storage, workspaceId);
  const entry = membership && memberById(storage, workspaceId, memberId);
  return membership && entry && (entry.state === "active" || entry.state === "invited")
    ? { membership, entry }
    : null;
}

function setWorkspaceMemberRole(
  storage: StorageContext,
  input: {
    workspaceId: string;
    actorUserId: string;
    memberId: string;
    role: "admin" | "member";
  },
): MemberChangeResult {
  return asActor(storage, input.workspaceId, input.actorUserId, "role", () => {
    const found = currentEntry(storage, input.workspaceId, input.memberId);
    if (!found) return refuse("not-found");
    if (found.entry.role === input.role) return { ok: true };
    storage.db
      .prepare(`UPDATE ${MEMBERS} SET role = ? WHERE member_id = ?`)
      .run(input.role, found.entry.memberId);
    retuneGrants(storage, found.membership, [{ ...found.entry, role: input.role }]);
    return { ok: true };
  });
}

/**
 * Revokes an entry's grant. A removed account keeps its entry, so it cannot
 * rejoin through the link. Any other entry, an unclaimed invite or a person
 * who leaves, is deleted; a person who comes back gets a new entry.
 */
function endEntry(
  storage: StorageContext,
  membership: WorkspaceMembershipRow,
  entry: WorkspaceMemberRow,
  remove: boolean,
  nowMs: number,
): void {
  revokeShareGrantInTransaction(storage, {
    shareId: membership.shareId,
    grantId: entry.grantId,
    revokedAtMs: nowMs,
  });
  notifyDesktopReadiness(storage, { shareId: membership.shareId });
  if (entry.userId !== null) {
    storage.db
      .prepare("DELETE FROM sync_relay_workspace_last_seen WHERE workspace_id = ? AND user_id = ?")
      .run(membership.workspaceId, entry.userId);
  }
  if (remove && entry.state === "active") {
    storage.db
      .prepare(`UPDATE ${MEMBERS} SET state = 'removed', ended_at_ms = ? WHERE member_id = ?`)
      .run(Math.trunc(nowMs), entry.memberId);
  } else {
    storage.db.prepare(`DELETE FROM ${MEMBERS} WHERE member_id = ?`).run(entry.memberId);
  }
}

function removeWorkspaceMember(
  storage: StorageContext,
  input: {
    workspaceId: string;
    actorUserId: string;
    memberId: string;
    nowMs: number;
  },
): MemberChangeResult {
  return asActor(storage, input.workspaceId, input.actorUserId, "remove", (actor) => {
    const found = currentEntry(storage, input.workspaceId, input.memberId);
    if (!found) return refuse("not-found");
    if (!memberMay(actor.role, "remove", found.entry.role)) return refuse("forbidden");
    endEntry(storage, found.membership, found.entry, true, input.nowMs);
    return { ok: true };
  });
}

function letWorkspaceMemberBackIn(
  storage: StorageContext,
  input: {
    workspaceId: string;
    actorUserId: string;
    memberId: string;
    newGrantId: () => string;
    nowMs: number;
  },
): MemberChangeResult {
  return asActor(storage, input.workspaceId, input.actorUserId, "letBackIn", () => {
    const membership = getWorkspaceMembership(storage, input.workspaceId);
    const entry = membership && memberById(storage, input.workspaceId, input.memberId);
    if (!membership || !entry || entry.state !== "removed" || entry.userId === null)
      return refuse("not-found");
    if (accountIsFenced(storage, entry.userId)) return refuse("account-unavailable");
    if (seatsTaken(storage, input.workspaceId) >= MAX_WORKSPACE_MEMBERS) return refuse("full");
    const nowMs = Math.trunc(input.nowMs);
    const grantId = input.newGrantId();
    storage.db
      .prepare(
        `UPDATE ${MEMBERS} SET grant_id = ?, role = 'member', state = 'active', joined_at_ms = ?, ended_at_ms = NULL WHERE member_id = ?`,
      )
      .run(grantId, nowMs, entry.memberId);
    startPersonalAgentsInMembership(storage, input.workspaceId, entry.userId);
    insertShareGrant(
      storage,
      grantFor({
        grantId,
        shareId: membership.shareId,
        access: accessFor(membership, "member"),
        nowMs,
        principal: { kind: "user", userId: entry.userId },
      }),
    );
    queueAddedNotice(storage, grantId, nowMs);
    return { ok: true };
  });
}

/** Leaving deletes the caller's entry. The owner has no entry, so cannot leave. */
function leaveWorkspace(
  storage: StorageContext,
  input: { workspaceId: string; userId: string; nowMs: number },
): MemberChangeResult {
  return storage.tx(() => {
    const actor = workspaceRoleOf(storage, input.workspaceId, input.userId);
    if (!actor) return refuse("not-found");
    if (actor.role === "owner") return refuse("forbidden");
    const membership = getWorkspaceMembership(storage, input.workspaceId)!;
    endEntry(
      storage,
      membership,
      memberById(storage, input.workspaceId, actor.memberId)!,
      false,
      input.nowMs,
    );
    return { ok: true };
  });
}

/** Ends membership for everyone: every grant is revoked and the membership, its entries, and its link are gone. */
function endWorkspaceMembership(
  storage: StorageContext,
  input: { workspaceId: string; actorUserId: string; nowMs: number },
): MemberChangeResult {
  return asActor(storage, input.workspaceId, input.actorUserId, "end", () => {
    const membership = getWorkspaceMembership(storage, input.workspaceId);
    if (!membership) return { ok: true };
    revokeShareInTransaction(storage, membership.shareId, input.nowMs);
    notifyDesktopReadiness(storage, { shareId: membership.shareId });
    storage.db
      .prepare(
        `DELETE FROM sync_relay_workspace_last_seen
         WHERE workspace_id = ?
           AND user_id <> (SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?)`,
      )
      .run(input.workspaceId, input.workspaceId);
    storage.db.prepare(`DELETE FROM ${MEMBERSHIPS} WHERE workspace_id = ?`).run(input.workspaceId);
    return { ok: true };
  });
}

function changeWorkspaceInviteLink(
  storage: StorageContext,
  input: {
    workspaceId: string;
    actorUserId: string;
    action: "turn-on" | "turn-off" | "reset";
    workspaceName: string | undefined;
    newShareId: () => string;
    /** Mints the secret for `generation` of this workspace's link. */
    mint: (generation: number) => MintedInviteSecret;
    nowMs: number;
  },
): MemberChangeResult {
  return asActor(storage, input.workspaceId, input.actorUserId, "link", () => {
    const nowMs = Math.trunc(input.nowMs);
    const ownerUserId = ownerOf(storage, input.workspaceId)!;
    const membership =
      input.action === "turn-on"
        ? ensureMembership(storage, { ...input, ownerUserId })
        : getWorkspaceMembership(storage, input.workspaceId);
    if (!membership) return refuse(input.action === "turn-on" ? "name-required" : "not-found");
    const link = inviteLinkOf(storage, input.workspaceId);
    if (input.action === "turn-off") {
      if (link)
        storage.db
          .prepare(
            `UPDATE ${INVITE_LINKS} SET enabled = 0, updated_at_ms = ? WHERE workspace_id = ?`,
          )
          .run(nowMs, input.workspaceId);
      return { ok: true };
    }
    if (!link) {
      if (input.action === "reset") return { ok: true };
      const minted = input.mint(1);
      storage.db
        .prepare(
          `INSERT INTO ${INVITE_LINKS} (workspace_id, secret_hash, secret_sealed, generation, enabled, updated_at_ms) VALUES (?, ?, ?, 1, 1, ?)`,
        )
        .run(input.workspaceId, minted.secretHash, minted.secretSealed, nowMs);
      return { ok: true };
    }
    if (input.action === "turn-on") {
      storage.db
        .prepare(`UPDATE ${INVITE_LINKS} SET enabled = 1, updated_at_ms = ? WHERE workspace_id = ?`)
        .run(nowMs, input.workspaceId);
      return { ok: true };
    }
    const generation = link.generation + 1;
    const minted = input.mint(generation);
    storage.db
      .prepare(
        `UPDATE ${INVITE_LINKS} SET secret_hash = ?, secret_sealed = ?, generation = ?, updated_at_ms = ? WHERE workspace_id = ?`,
      )
      .run(minted.secretHash, minted.secretSealed, generation, nowMs, input.workspaceId);
    return { ok: true };
  });
}

/** The workspace an enabled invite link opens, when its workspace still has an owner who can share. */
function linkedMembership(
  storage: StorageContext,
  secretHash: string,
): { membership: WorkspaceMembershipRow; ownerUserId: string } | null {
  const row = storage.db
    .prepare(
      `SELECT ms.*, w.owner_user_id FROM ${INVITE_LINKS} AS l
     JOIN ${MEMBERSHIPS} AS ms ON ms.workspace_id = l.workspace_id
     JOIN sync_relay_workspaces AS w ON w.workspace_id = l.workspace_id
     JOIN sync_relay_shares AS s ON s.share_id = ms.share_id AND s.granter_user_id = w.owner_user_id
     WHERE l.secret_hash = ? AND l.enabled = 1`,
    )
    .get(secretHash);
  if (!row) return null;
  const ownerUserId = String(row.owner_user_id);
  return accountIsFenced(storage, ownerUserId)
    ? null
    : { membership: rowToMembership(row), ownerUserId };
}

/** Whether a sign-up presenting this link may make an account. */
function inviteLinkAdmitsSignUp(storage: StorageContext, secretHash: string): boolean {
  return storage.readTx(() => linkedMembership(storage, secretHash) !== null);
}

function previewWorkspaceJoin(
  storage: StorageContext,
  input: { secretHash: string; userId: string },
): {
  workspaceId: string;
  workspaceName: string;
  ownerUserId: string;
  alreadyMember: boolean;
  grantId: string | null;
} | null {
  return storage.readTx(() => {
    const linked = linkedMembership(storage, input.secretHash);
    if (!linked) return null;
    const { membership, ownerUserId } = linked;
    const entry = memberByAccount(storage, membership.workspaceId, input.userId);
    return {
      workspaceId: membership.workspaceId,
      workspaceName: membership.workspaceName,
      ownerUserId,
      alreadyMember: ownerUserId === input.userId || entry?.state === "active",
      grantId: ownerUserId !== input.userId && entry?.state === "active" ? entry.grantId : null,
    };
  });
}

export type WorkspaceJoinOutcome =
  | { ok: true; workspaceId: string; shareId: string; workspaceName: string; grantId: string }
  | { ok: false; reason: "not-found" | "removed" | "full" | "account-unavailable" | "owner" };

function joinWorkspace(
  storage: StorageContext,
  input: {
    secretHash: string;
    userId: string;
    newMemberId: () => string;
    newGrantId: () => string;
    nowMs: number;
  },
): WorkspaceJoinOutcome {
  return storage.tx(() => {
    const linked = linkedMembership(storage, input.secretHash);
    if (!linked) return { ok: false, reason: "not-found" };
    if (accountIsFenced(storage, input.userId)) return { ok: false, reason: "account-unavailable" };
    const { membership, ownerUserId } = linked;
    const joined = (grantId: string) => ({
      ok: true as const,
      workspaceId: membership.workspaceId,
      shareId: membership.shareId,
      workspaceName: membership.workspaceName,
      grantId,
    });
    if (ownerUserId === input.userId) return { ok: false, reason: "owner" };
    const entry = memberByAccount(storage, membership.workspaceId, input.userId);
    if (entry?.state === "active") return joined(entry.grantId);
    // A removed account stays out until the owner or an admin lets it back in.
    if (entry?.state === "removed") return { ok: false, reason: "removed" };
    if (seatsTaken(storage, membership.workspaceId) >= MAX_WORKSPACE_MEMBERS)
      return { ok: false, reason: "full" };
    const nowMs = Math.trunc(input.nowMs);
    const grantId = input.newGrantId();
    storage.db
      .prepare(
        `INSERT INTO ${MEMBERS} (member_id, workspace_id, grant_id, user_id, email, role, state, joined_at_ms)
       VALUES (?, ?, ?, ?, NULL, 'member', 'active', ?)`,
      )
      .run(input.newMemberId(), membership.workspaceId, grantId, input.userId, nowMs);
    startPersonalAgentsInMembership(storage, membership.workspaceId, input.userId);
    insertShareGrant(
      storage,
      grantFor({
        grantId,
        shareId: membership.shareId,
        access: accessFor(membership, "member"),
        nowMs,
        principal: { kind: "user", userId: input.userId },
      }),
    );
    return joined(grantId);
  });
}

/**
 * Deletes the email invites for `email` whose grant ended, as when the
 * account at that address was deleted. Such an invite admits nobody and
 * must not hold a seat or block a new invite.
 */
export function dropEndedWorkspaceInvitesInTransaction(
  storage: StorageContext,
  email: string,
): void {
  storage.db
    .prepare(
      `DELETE FROM ${MEMBERS} WHERE state = 'invited' AND email = ?
       AND NOT EXISTS (SELECT 1 FROM sync_relay_share_grants g WHERE g.grant_id = ${MEMBERS}.grant_id AND g.status = 'active')`,
    )
    .run(email);
}

/**
 * Binds the email invites for `email` to `userId`, inside the transaction
 * that claims that email's share grants. An account that already has an
 * entry in the workspace keeps that entry and the invite ends, so a removed
 * account stays removed.
 */
export function claimWorkspaceInvitesInTransaction(
  storage: StorageContext,
  email: string,
  userId: string,
  nowMs: number,
): void {
  dropEndedWorkspaceInvitesInTransaction(storage, email);
  const invites = storage.db
    .prepare(`SELECT * FROM ${MEMBERS} WHERE state = 'invited' AND email = ?`)
    .all(email)
    .map(rowToMember);
  for (const invite of invites) {
    if (
      ownerOf(storage, invite.workspaceId) === userId ||
      memberByAccount(storage, invite.workspaceId, userId)
    ) {
      endEntry(storage, getWorkspaceMembership(storage, invite.workspaceId)!, invite, false, nowMs);
      continue;
    }
    storage.db
      .prepare(
        `UPDATE ${MEMBERS} SET user_id = ?, email = NULL, state = 'active', joined_at_ms = ? WHERE member_id = ?`,
      )
      .run(userId, Math.trunc(nowMs), invite.memberId);
    startPersonalAgentsInMembership(storage, invite.workspaceId, userId);
  }
}

// --- Groups -----------------------------------------------------------------

export type WorkspaceGroupType = "posts" | "chat" | "both";

export type CreateWorkspaceGroupResult =
  | { ok: true; workspaceId: string; channelWireId: string }
  | { ok: false; reason: "not-found" | "forbidden" | "workspace-quota" };

/**
 * An ordinary Group in the owner's workspace, created by the owner or an
 * admin through the membership share. The role is read here, inside the
 * write. The relay writes the create from the admin's own origin, so the
 * owner's computer accepts it like any op in the log. The relay mints the
 * Group's id, so this never creates General, a direct message or an agent
 * chat, and every member reaches the Group as they reach any other.
 *
 * The Group names no folder. A folder exists in a workspace only through the
 * files in it, and nothing here writes a file.
 */
function createWorkspaceGroup(
  storage: StorageContext,
  input: {
    /** The membership share, or, for the owner's own computer, the workspace. */
    shareId?: string;
    workspaceId?: string;
    actorUserId: string;
    name: string;
    slug: string;
    type: WorkspaceGroupType | undefined;
    purpose: string | undefined;
    /** The members' level, kept as the Group's rule. Undefined leaves the Group at the member level. */
    level?: GroupMembersLevel;
    nowMs: number;
  },
): CreateWorkspaceGroupResult {
  return storage.tx((): CreateWorkspaceGroupResult => {
    // The owner needs no membership record yet, so a hidden Group can exist before the first invite.
    const workspaceId =
      input.shareId !== undefined
        ? getWorkspaceMembershipByShare(storage, input.shareId)?.workspaceId
        : input.workspaceId;
    if (workspaceId === undefined) return { ok: false, reason: "not-found" };
    const actor = standingFor(storage, workspaceId, input.actorUserId, "groups");
    if (!actor.ok) return actor;
    const createdAtMs = Math.trunc(input.nowMs);
    const channelWireId = `channel_${randomUUID().replaceAll("-", "")}`;
    const originId = workspaceAdminOrigin(actor.standing.memberId);
    const payloadJson = JSON.stringify({
      channelId: channelWireId,
      wireId: channelWireId,
      name: input.name,
      slug: input.slug,
      kind: "channel",
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      createdAtMs,
    });
    if (
      workspaceUsageBytes(storage, workspaceId) + Buffer.byteLength(payloadJson) >
      storage.options.workspaceQuotaBytes
    ) {
      return { ok: false, reason: "workspace-quota" };
    }
    appendLogBatchInTransaction(storage, {
      workspaceId,
      originId,
      ops: [
        {
          originSeq: maxOriginSeq(storage, workspaceId, originId) + 1,
          opKind: "chat.channel.create",
          payloadJson,
          recordedAtMs: createdAtMs,
        },
      ],
    });
    // In the create's transaction, so a Group created hidden is never served to a member.
    if (input.level !== undefined) {
      insertCreatedGroupRule(storage.db, {
        workspaceId,
        channelWireId,
        level: input.level,
        actorUserId: input.actorUserId,
        nowMs: createdAtMs,
      });
    }
    return { ok: true, workspaceId, channelWireId };
  });
}
