import type { StorageContext } from "./context";
import type { SqliteDb, SyncRelayStorage } from "./types";
import { notFound, relayError } from "../errors";

const MARKER = "phone-app-launches-v1";
export const PHONE_APP_APPROVALS = "sync_relay_phone_app_approvals";
export const PHONE_APP_LAUNCHES = "sync_relay_phone_app_launches";

// An approval is the owner's yes, from a phone, to one publication at one
// authority revision. A launch row starts as a one-use grant with no host, and
// share-web's redemption swaps the grant's hash for the launch ID's and
// records the launch host. Deleting an approval ends its launches.
const SCHEMA = [
  `CREATE TABLE ${PHONE_APP_APPROVALS} (
  approval_id TEXT NOT NULL PRIMARY KEY CHECK (length(approval_id) = 32),
  user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 1024),
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  publication_id TEXT NOT NULL CHECK (length(publication_id) = 64),
  authority_revision INTEGER NOT NULL CHECK (authority_revision >= 1),
  approved_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, workspace_id, publication_id)
) STRICT`,
  `CREATE TABLE ${PHONE_APP_LAUNCHES} (
  token_hash TEXT NOT NULL PRIMARY KEY CHECK (length(token_hash) = 64),
  launch_host TEXT UNIQUE CHECK (launch_host IS NULL OR length(launch_host) BETWEEN 1 AND 253),
  approval_id TEXT NOT NULL REFERENCES ${PHONE_APP_APPROVALS}(approval_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 1024),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 1024),
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  publication_id TEXT NOT NULL CHECK (length(publication_id) = 64),
  authority_revision INTEGER NOT NULL CHECK (authority_revision >= 1),
  expires_at_ms INTEGER NOT NULL
) STRICT`,
  `CREATE INDEX idx_${PHONE_APP_LAUNCHES}_approval ON ${PHONE_APP_LAUNCHES}(approval_id)`,
];

export function initializePhoneAppSchema(db: SqliteDb): void {
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(MARKER)) return;
  for (const sql of SCHEMA) db.exec(sql);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    MARKER,
    Date.now(),
  );
}

/** What a grant and the launch it becomes are bound to. */
export interface PhoneAppBinding {
  userId: string;
  sessionId: string;
  workspaceId: string;
  publicationId: string;
  authorityRevision: number;
  approvalId: string;
}

/** One person's launches, or with `joined`, those of everyone in the workspace but its owner. */
export type PhoneAppLaunchScope =
  | { userId: string; sessionId?: string; workspaceId?: string; publicationId?: string }
  | { joined: true; workspaceId: string; publicationId?: string };

const db = (storage: SyncRelayStorage) => (storage as StorageContext).db;
const context = (storage: SyncRelayStorage) => storage as StorageContext;

type PhoneAppTarget = { userId: string; workspaceId: string; publicationId: string };

function binding(row: Record<string, unknown>): PhoneAppBinding {
  return {
    userId: String(row.user_id),
    sessionId: String(row.session_id),
    workspaceId: String(row.workspace_id),
    publicationId: String(row.publication_id),
    authorityRevision: Number(row.authority_revision),
    approvalId: String(row.approval_id),
  };
}

/** The account's approval of a publication, at whichever revision it was given. */
export function phoneAppApproval(
  storage: SyncRelayStorage,
  input: PhoneAppTarget,
): { approvalId: string; authorityRevision: number; approvedAtMs: number } | null {
  const row = db(storage)
    .prepare(
      `SELECT approval_id, authority_revision, approved_at_ms FROM ${PHONE_APP_APPROVALS}
       WHERE user_id = ? AND workspace_id = ? AND publication_id = ?`,
    )
    .get(input.userId, input.workspaceId, input.publicationId);
  return row
    ? {
        approvalId: String(row.approval_id),
        authorityRevision: Number(row.authority_revision),
        approvedAtMs: Number(row.approved_at_ms),
      }
    : null;
}

export function approvedOwnerAppPredecessor(storage: SyncRelayStorage, input: PhoneAppTarget) {
  return approvedOwnerAppPredecessors(storage, input, false)[0] ?? null;
}

export function currentOwnerApp(
  storage: SyncRelayStorage,
  input: { userId: string; workspaceId: string; appRoot: string },
): string | null {
  const row = db(storage)
    .prepare(
      `SELECT p.publication_id FROM sync_relay_app_publications p
       WHERE p.workspace_id=? AND p.owner_user_id=? AND p.app_root=? AND p.audience='owner'
         AND p.active=1 AND p.owner_state='current'
         AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id)
       ORDER BY p.created_at_ms DESC, p.rowid DESC LIMIT 1`,
    )
    .get(input.workspaceId, input.userId, input.appRoot);
  return row ? String(row.publication_id) : null;
}

export function currentApprovedOwnerApp(
  storage: SyncRelayStorage,
  input: { userId: string; workspaceId: string; appRoot: string },
): string | null {
  return currentOwnerApp(storage, input);
}

export function retainedOwnerRollbackCandidates(
  storage: SyncRelayStorage,
  input: { userId: string; workspaceId: string; appRoot: string; excludePublicationId: string },
): string[] {
  return db(storage)
    .prepare(
      `SELECT p.publication_id FROM sync_relay_app_publications p WHERE p.workspace_id=? AND p.owner_user_id=? AND p.app_root=? AND p.audience='owner' AND p.active=1 AND p.owner_state='replaced' AND p.last_approved_at_ms IS NOT NULL AND p.publication_id<>? AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id) ORDER BY p.last_approved_at_ms DESC, p.created_at_ms DESC, p.rowid DESC LIMIT 10`,
    )
    .all(input.workspaceId, input.userId, input.appRoot, input.excludePublicationId)
    .map((row) => String(row.publication_id));
}

function demoteIfNewerCurrent(storage: SyncRelayStorage, input: PhoneAppTarget): void {
  db(storage)
    .prepare(
      `UPDATE sync_relay_app_publications AS p SET owner_state='replaced' WHERE p.publication_id=? AND p.workspace_id=? AND p.owner_user_id=? AND p.audience='owner' AND p.active=1 AND p.owner_state='current' AND EXISTS (SELECT 1 FROM sync_relay_app_publications next WHERE next.workspace_id=p.workspace_id AND next.owner_user_id=p.owner_user_id AND next.app_root=p.app_root AND next.audience='owner' AND next.active=1 AND next.owner_state='current' AND (p.created_at_ms,p.rowid)<(next.created_at_ms,next.rowid))`,
    )
    .run(input.publicationId, input.workspaceId, input.userId);
}

function approvedOwnerAppPredecessors(
  storage: SyncRelayStorage,
  input: PhoneAppTarget,
  includeReplaced: boolean,
): string[] {
  return db(storage)
    .prepare(`SELECT p.publication_id FROM sync_relay_app_publications next
      JOIN sync_relay_app_publications p USING (workspace_id, owner_user_id, app_root, audience)
      JOIN ${PHONE_APP_APPROVALS} a ON a.publication_id=p.publication_id AND a.workspace_id=p.workspace_id
        AND a.user_id=p.owner_user_id AND a.authority_revision=p.authority_revision
      WHERE next.publication_id=? AND next.workspace_id=? AND next.owner_user_id=? AND next.audience='owner'
      AND next.active=1 AND next.owner_state='current' AND p.active=1
      AND (p.owner_state='current' AND (p.created_at_ms,p.rowid)<(next.created_at_ms,next.rowid)
        OR ? AND p.owner_state='replaced')`)
    .all(input.publicationId, input.workspaceId, input.userId, includeReplaced ? 1 : 0)
    .map((row) => String(row.publication_id));
}

function deletePhoneAppApproval(storage: SyncRelayStorage, input: PhoneAppTarget): boolean {
  return (
    db(storage)
      .prepare(
        `DELETE FROM ${PHONE_APP_APPROVALS} WHERE user_id=? AND workspace_id=? AND publication_id=?`,
      )
      .run(input.userId, input.workspaceId, input.publicationId).changes > 0
  );
}

export function approvePhoneApp(
  storage: SyncRelayStorage,
  input: PhoneAppTarget & {
    authorityRevision: number;
    newApprovalId: string;
    nowMs: number;
    restore?: { appRoot: string; expectedApprovedPublicationId: string | null };
  },
) {
  if (input.restore)
    return finishApproval(storage, input, prepareRestore(storage, input, input.restore));
  if (
    !db(storage)
      .prepare(`SELECT 1 FROM sync_relay_app_publications WHERE publication_id=? AND workspace_id=?
      AND active=1 AND authority_revision=? AND (owner_state IS NULL OR owner_state='current' AND owner_user_id=?)`)
      .get(input.publicationId, input.workspaceId, input.authorityRevision, input.userId)
  )
    throw notFound();
  const current = phoneAppApproval(storage, input);
  if (current?.authorityRevision === input.authorityRevision)
    return { approval: current, launchHashes: [] };
  const launchHashes = current ? deletePhoneAppLaunches(storage, input) : [];
  if (current) deletePhoneAppApproval(storage, input);
  for (const publicationId of approvedOwnerAppPredecessors(storage, input, true)) {
    const previous = { ...input, publicationId };
    launchHashes.push(...deletePhoneAppLaunches(storage, previous));
    deletePhoneAppApproval(storage, previous);
    db(storage)
      .prepare(
        "UPDATE sync_relay_app_publications SET owner_state='replaced' WHERE publication_id=? AND owner_state='current'",
      )
      .run(publicationId);
  }
  return finishApproval(storage, input, launchHashes);
}

function finishApproval(
  storage: SyncRelayStorage,
  input: PhoneAppTarget & { authorityRevision: number; newApprovalId: string; nowMs: number },
  launchHashes: string[],
) {
  db(storage)
    .prepare(`INSERT INTO ${PHONE_APP_APPROVALS} VALUES (?, ?, ?, ?, ?, ?)`)
    .run(
      input.newApprovalId,
      input.userId,
      input.workspaceId,
      input.publicationId,
      input.authorityRevision,
      input.nowMs,
    );
  db(storage)
    .prepare(
      "UPDATE sync_relay_app_publications SET last_approved_at_ms=? WHERE publication_id=? AND audience='owner'",
    )
    .run(input.nowMs, input.publicationId);
  return {
    approval: {
      approvalId: input.newApprovalId,
      authorityRevision: input.authorityRevision,
      approvedAtMs: input.nowMs,
    },
    launchHashes,
  };
}

/**
 * Ensures an approval row exists at `authorityRevision` so a directly-launchable app can bind launches
 * without retiring or altering other publications.
 */
export function ensurePhoneAppApproval(
  storage: SyncRelayStorage,
  input: PhoneAppTarget & {
    authorityRevision: number;
    newApprovalId: string;
    nowMs: number;
  },
): {
  approval: { approvalId: string; authorityRevision: number; approvedAtMs: number };
  launchHashes: string[];
} {
  return context(storage).tx(() => {
    const current = phoneAppApproval(storage, input);
    if (current?.authorityRevision === input.authorityRevision)
      return { approval: current, launchHashes: [] };
    const launchHashes = current ? deletePhoneAppLaunches(storage, input) : [];
    if (current) deletePhoneAppApproval(storage, input);
    db(storage)
      .prepare(`INSERT INTO ${PHONE_APP_APPROVALS} VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        input.newApprovalId,
        input.userId,
        input.workspaceId,
        input.publicationId,
        input.authorityRevision,
        input.nowMs,
      );
    db(storage)
      .prepare(
        "UPDATE sync_relay_app_publications SET last_approved_at_ms=COALESCE(last_approved_at_ms, ?) WHERE publication_id=? AND audience='owner'",
      )
      .run(input.nowMs, input.publicationId);
    return {
      approval: {
        approvalId: input.newApprovalId,
        authorityRevision: input.authorityRevision,
        approvedAtMs: input.nowMs,
      },
      launchHashes,
    };
  });
}

function prepareRestore(
  storage: SyncRelayStorage,
  input: PhoneAppTarget & { authorityRevision: number },
  restore: { appRoot: string; expectedApprovedPublicationId: string | null },
): string[] {
  const { workspaceId, userId, publicationId, authorityRevision } = input;
  const { appRoot, expectedApprovedPublicationId } = restore;
  const ok = db(storage)
    .prepare(
      `SELECT 1 FROM sync_relay_app_publications p WHERE p.publication_id=? AND p.workspace_id=? AND p.owner_user_id=? AND p.audience='owner' AND p.app_root=? AND p.active=1 AND p.owner_state='replaced' AND p.authority_revision=? AND p.last_approved_at_ms IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id)`,
    )
    .get(publicationId, workspaceId, userId, appRoot, authorityRevision);
  if (
    !ok ||
    currentOwnerApp(storage, { workspaceId, userId, appRoot }) !== expectedApprovedPublicationId
  )
    throw relayError("conflict", "This app changed. Review it again.");
  const launchHashes = deletePhoneAppLaunches(storage, input);
  deletePhoneAppApproval(storage, input);
  for (const row of db(storage)
    .prepare(
      `SELECT p.publication_id FROM sync_relay_app_publications p
       WHERE p.workspace_id=? AND p.owner_user_id=? AND p.app_root=? AND p.audience='owner'
         AND p.active=1 AND p.owner_state='current' AND p.publication_id<>?`,
    )
    .all(workspaceId, userId, appRoot, publicationId)) {
    const previous = { workspaceId, userId, publicationId: String(row.publication_id) };
    launchHashes.push(...deletePhoneAppLaunches(storage, previous));
    deletePhoneAppApproval(storage, previous);
    db(storage)
      .prepare(
        "UPDATE sync_relay_app_publications SET owner_state='replaced', last_approved_at_ms=COALESCE(last_approved_at_ms, created_at_ms) WHERE publication_id=?",
      )
      .run(previous.publicationId);
  }
  db(storage)
    .prepare("UPDATE sync_relay_app_publications SET owner_state='current' WHERE publication_id=?")
    .run(publicationId);
  return launchHashes;
}

/**
 * Deletes the account's approval of a publication, with every grant and launch, and the account's allowing of it
 * as a Member app, which holds on every device.
 */
export function revokePhoneApp(
  storage: SyncRelayStorage,
  input: PhoneAppTarget,
): { revoked: boolean; launchHashes: string[] } {
  return context(storage).tx(() => {
    const ended = deletePhoneAppLaunches(storage, input);
    const revoked = deletePhoneAppApproval(storage, input);
    const consent = db(storage)
      .prepare(
        `DELETE FROM sync_relay_app_viewer_consents WHERE viewer_user_id=? AND workspace_id=? AND publication_id=?`,
      )
      .run(input.userId, input.workspaceId, input.publicationId);
    return { revoked: revoked || consent.changes > 0, launchHashes: ended };
  });
}

/** Stores a grant's hash, after clearing every grant and launch that has expired. */
export function issuePhoneAppGrant(
  storage: SyncRelayStorage,
  input: PhoneAppBinding & { grantHash: string; expiresAtMs: number; nowMs: number },
): void {
  context(storage).tx(() => {
    db(storage)
      .prepare(`DELETE FROM ${PHONE_APP_LAUNCHES} WHERE expires_at_ms <= ?`)
      .run(input.nowMs);
    db(storage)
      .prepare(`INSERT INTO ${PHONE_APP_LAUNCHES} VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.grantHash,
        input.approvalId,
        input.userId,
        input.sessionId,
        input.workspaceId,
        input.publicationId,
        input.authorityRevision,
        input.expiresAtMs,
      );
  });
}

/**
 * Consumes a grant: one statement turns it into a launch for `launchHost`, so
 * of two redemptions one wins. A grant that has expired, that names another
 * workspace or publication, or whose Owner Publication is no longer current, is
 * consumed and refused.
 */
export function redeemPhoneAppGrant(
  storage: SyncRelayStorage,
  input: {
    grantHash: string;
    launchHash: string;
    launchHost: string;
    workspaceId: string;
    publicationId: string;
    nowMs: number;
    expiresAtMs: number;
  },
): PhoneAppBinding | null {
  return context(storage).tx(() => {
    const row = db(storage)
      .prepare(
        `UPDATE ${PHONE_APP_LAUNCHES} SET token_hash = ?, launch_host = ?
         WHERE token_hash = ? AND launch_host IS NULL RETURNING *`,
      )
      .get(input.launchHash, input.launchHost, input.grantHash);
    if (!row) return null;
    const publication = db(storage)
      .prepare("SELECT owner_state FROM sync_relay_app_publications WHERE publication_id = ?")
      .get(input.publicationId);
    if (
      Number(row.expires_at_ms) <= input.nowMs ||
      row.workspace_id !== input.workspaceId ||
      row.publication_id !== input.publicationId ||
      !publication ||
      (publication.owner_state ?? "current") !== "current"
    ) {
      db(storage)
        .prepare(`DELETE FROM ${PHONE_APP_LAUNCHES} WHERE token_hash = ?`)
        .run(input.launchHash);
      return null;
    }
    db(storage)
      .prepare(`UPDATE ${PHONE_APP_LAUNCHES} SET expires_at_ms = ? WHERE token_hash = ?`)
      .run(input.expiresAtMs, input.launchHash);
    return binding(row);
  });
}

/**
 * An unexpired launch whose approval still stands at the launch's revision,
 * for the account's publication, one of the workspace's official apps or a
 * Member app in its workspace, while it is
 * active at that revision. One statement and no transaction of its own, so it
 * runs inside a commit.
 */
export function phoneAppLaunch(
  storage: SyncRelayStorage,
  launchHash: string,
  nowMs: number,
): (PhoneAppBinding & { expiresAtMs: number }) | null {
  const row = db(storage)
    .prepare(
      `SELECT l.* FROM ${PHONE_APP_LAUNCHES} l JOIN ${PHONE_APP_APPROVALS} a USING (approval_id)
       JOIN sync_relay_app_publications p ON p.publication_id = l.publication_id
       WHERE l.token_hash = ? AND l.launch_host IS NOT NULL AND l.expires_at_ms > ?
         AND a.authority_revision = l.authority_revision
         AND p.workspace_id = l.workspace_id
         AND p.active = 1 AND p.authority_revision = l.authority_revision
         AND (p.owner_user_id = l.user_id OR p.audience = 'workspace' OR EXISTS (SELECT 1 FROM sync_relay_member_apps m
           WHERE m.publication_id = p.publication_id AND m.workspace_id = l.workspace_id))`,
    )
    .get(launchHash, nowMs);
  return row ? { ...binding(row), expiresAtMs: Number(row.expires_at_ms) } : null;
}

/** Extends an active redeemed launch's idle expiry, up to the caller's cap. */
export function renewPhoneAppLaunch(
  storage: SyncRelayStorage,
  input: { launchHash: string; nowMs: number; expiresAtMs: number },
): boolean {
  return (
    db(storage)
      .prepare(
        `UPDATE ${PHONE_APP_LAUNCHES} SET expires_at_ms = max(expires_at_ms, ?)
         WHERE token_hash = ? AND launch_host IS NOT NULL AND expires_at_ms > ?`,
      )
      .run(input.expiresAtMs, input.launchHash, input.nowMs).changes === 1
  );
}

// The hashes of the redeemed launch IDs a deletion removed. An unredeemed grant has no app session to end.
function launchHashes(rows: Record<string, unknown>[]): string[] {
  return rows.flatMap((row) => (row.launch_host === null ? [] : [String(row.token_hash)]));
}

/** Deletes the grants and launches in `scope`, and answers the launch IDs' hashes it ended. */
export function endPhoneAppLaunches(
  storage: SyncRelayStorage,
  scope: PhoneAppLaunchScope,
): string[] {
  return context(storage).tx(() => deletePhoneAppLaunches(storage, scope));
}

export function deletePhoneAppLaunches(
  storage: SyncRelayStorage,
  scope: PhoneAppLaunchScope,
): string[] {
  return launchHashes(
    db(storage)
      .prepare(
        `DELETE FROM ${PHONE_APP_LAUNCHES} WHERE (?1 IS NULL OR user_id = ?1)
       AND (?1 IS NOT NULL OR user_id IS NOT (SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id = ?3))
       AND (?2 IS NULL OR session_id = ?2) AND (?3 IS NULL OR workspace_id = ?3) AND (?4 IS NULL OR publication_id = ?4)
       RETURNING token_hash, launch_host`,
      )
      .all(
        "joined" in scope ? null : scope.userId,
        ("sessionId" in scope ? scope.sessionId : undefined) ?? null,
        scope.workspaceId ?? null,
        scope.publicationId ?? null,
      ),
  );
}
