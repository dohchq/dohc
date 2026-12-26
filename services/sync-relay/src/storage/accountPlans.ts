import type { StorageContext } from "./context";
import { SyncRelayQuotaExceededError } from "./errors";
import { DEFAULT_WORKSPACE_QUOTA_BYTES } from "./limits";
import { initializeMarkedTable } from "./publicationSchema";
import type { SqliteDb } from "./types";
import { assertWorkspaceQuota, workspaceUsageBytes } from "./workspaces";

/** An account's limits. Null is unlimited. */
export interface AccountLimits {
  storageQuotaBytes: number | null;
  maxWorkspaces: number | null;
  /** Live link and Workspace Publications. 0 turns publishing off. */
  maxPublications: number | null;
}

export const UNLIMITED_ACCOUNT: AccountLimits = Object.freeze({
  storageQuotaBytes: null,
  maxWorkspaces: null,
  maxPublications: null,
});

/**
 * A plan the server's billing set for one account. A row whose `planName` is
 * null is a cancelled plan: the server's defaults apply, and its `updatedAtMs`
 * keeps an older plan change that arrives late from bringing the plan back.
 */
export interface StoredAccountPlan extends AccountLimits {
  planName: string | null;
  updatedAtMs: number;
}

const PLANS = "sync_relay_account_plans";
const PLANS_SQL = `CREATE TABLE sync_relay_account_plans (
  user_id TEXT PRIMARY KEY CHECK (length(user_id) BETWEEN 1 AND 256),
  plan_name TEXT CHECK (plan_name IS NULL OR length(plan_name) BETWEEN 1 AND 64),
  storage_quota_bytes INTEGER CHECK (storage_quota_bytes IS NULL OR storage_quota_bytes BETWEEN 1 AND 9007199254740991),
  max_workspaces INTEGER CHECK (max_workspaces IS NULL OR max_workspaces BETWEEN 1 AND 9007199254740991),
  max_publications INTEGER CHECK (max_publications IS NULL OR max_publications BETWEEN 0 AND 9007199254740991),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT`;

export function initializeAccountPlanSchema(db: SqliteDb): void {
  initializeMarkedTable(db, "account-plans-v1", PLANS, PLANS_SQL, "Account plan");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_sync_relay_workspaces_owner ON sync_relay_workspaces(owner_user_id)",
  );
}

/** The bytes an account's workspaces hold, as account deletion and the storage limit count them. */
export const ACCOUNT_STORAGE_BYTES_SQL =
  "SELECT coalesce(sum(u.usage_bytes),0) AS n FROM sync_relay_workspace_usage u JOIN sync_relay_workspaces w USING(workspace_id) WHERE w.owner_user_id=?";
// Intake workspaces serve one dataset revision for their owner and never count as homes.
const WORKSPACES_SQL = `SELECT count(*) AS n FROM sync_relay_workspaces w WHERE w.owner_user_id=?
  AND NOT EXISTS (SELECT 1 FROM sync_relay_intake_scopes i WHERE i.workspace_id=w.workspace_id)`;
// Each app live on a link or a canvas recipient's grant counts once, however many versions it keeps.
// A phone-only Owner Publication, a Workspace Publication or Member app (which no one opens now), a revoked/rotated
// grant and an app the operator took down don't count.
const PUBLICATIONS_SQL = `SELECT count(*) AS n FROM (SELECT DISTINCT p.workspace_id,p.audience,p.share_id,p.grant_id,p.grant_generation,
    CASE WHEN json_valid(CAST(b.content AS TEXT)) THEN json_extract(CAST(b.content AS TEXT),'$.appRoot') END
  FROM sync_relay_app_publications p
  JOIN sync_relay_blobs b ON b.workspace_id=p.workspace_id AND b.sha256=p.manifest_sha256
  WHERE p.owner_user_id=? AND p.active=1 AND p.audience<>'owner'
    AND p.audience='link' AND EXISTS (
      SELECT 1 FROM sync_relay_share_grants g
      WHERE g.grant_id=p.grant_id AND g.share_id=p.share_id
        AND g.status='active' AND g.revoked_at_ms IS NULL AND g.generation=p.grant_generation
    )
    AND NOT EXISTS (SELECT 1 FROM sync_relay_app_publication_takedowns t WHERE t.publication_id=p.publication_id))`;

const count = (storage: StorageContext, sql: string, userId: string) =>
  Number(storage.db.prepare(sql).get(userId)!.n);

export function readAccountPlan(storage: StorageContext, userId: string): StoredAccountPlan | null {
  const row = storage.db.prepare(`SELECT * FROM ${PLANS} WHERE user_id=?`).get(userId);
  if (!row) return null;
  const limit = (value: unknown) => (value === null ? null : Number(value));
  return {
    planName: row.plan_name === null ? null : String(row.plan_name),
    storageQuotaBytes: limit(row.storage_quota_bytes),
    maxWorkspaces: limit(row.max_workspaces),
    maxPublications: limit(row.max_publications),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/** The limits that hold for an account now: its plan's, or the server's defaults. */
export function accountLimits(
  storage: StorageContext,
  userId: string,
): AccountLimits & { planName: string | null } {
  const plan = readAccountPlan(storage, userId);
  if (plan?.planName == null) return { planName: null, ...storage.options.accountLimits };
  const { updatedAtMs: _, ...limits } = plan;
  return limits;
}

export type AccountPlanWrite =
  | { ok: true; plan: StoredAccountPlan }
  | { ok: false; storedUpdatedAtMs: number };

/**
 * Stores a plan change unless a later one is stored. The same change sent
 * again is accepted, so billing can retry.
 */
export function writeAccountPlan(
  storage: StorageContext,
  userId: string,
  plan: StoredAccountPlan,
): AccountPlanWrite {
  const stored = readAccountPlan(storage, userId);
  if (stored) {
    const same = (Object.keys(plan) as (keyof StoredAccountPlan)[]).every(
      (key) => stored[key] === plan[key],
    );
    if (plan.updatedAtMs < stored.updatedAtMs || (plan.updatedAtMs === stored.updatedAtMs && !same))
      return { ok: false, storedUpdatedAtMs: stored.updatedAtMs };
  }
  storage.db
    .prepare(
      `INSERT INTO ${PLANS} VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET plan_name=excluded.plan_name,
      storage_quota_bytes=excluded.storage_quota_bytes,max_workspaces=excluded.max_workspaces,
      max_publications=excluded.max_publications,updated_at_ms=excluded.updated_at_ms`,
    )
    .run(
      userId,
      plan.planName,
      plan.storageQuotaBytes,
      plan.maxWorkspaces,
      plan.maxPublications,
      plan.updatedAtMs,
    );
  return { ok: true, plan };
}

export function forgetAccountPlan(storage: StorageContext, userId: string): void {
  storage.db.prepare(`DELETE FROM ${PLANS} WHERE user_id=?`).run(userId);
}

export interface AccountUsage {
  planName: string | null;
  storageBytes: number;
  storageLimitBytes: number | null;
  workspaces: number;
  workspaceLimit: number | null;
  publications: number;
  publicationLimit: number | null;
}

export function readAccountUsage(storage: StorageContext, userId: string): AccountUsage {
  const limits = accountLimits(storage, userId);
  return {
    planName: limits.planName,
    storageBytes: count(storage, ACCOUNT_STORAGE_BYTES_SQL, userId),
    storageLimitBytes: limits.storageQuotaBytes,
    workspaces: count(storage, WORKSPACES_SQL, userId),
    workspaceLimit: limits.maxWorkspaces,
    publications: count(storage, PUBLICATIONS_SQL, userId),
    publicationLimit: limits.maxPublications,
  };
}

/** What a refusal says to anyone, owner or not. Only the owner's own routes add the figures. */
export const ACCOUNT_LIMIT_MESSAGE = "This workspace has reached its storage limit.";

const refuse = (unit: "bytes" | "workspaces" | "publications", limit: number, actual: number) =>
  new SyncRelayQuotaExceededError(ACCOUNT_LIMIT_MESSAGE, {
    scope: "account",
    unit,
    limit,
    actual,
  });

/**
 * Checks the owner's account storage limit inside the write's transaction.
 */
export function assertAccountStorageQuota(
  storage: StorageContext,
  workspaceId: string,
  addedBytes: number,
  overLimitBytes = 0,
): void {
  if (addedBytes <= 0) return;
  const owner = storage.db
    .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id=?")
    .get(workspaceId)?.owner_user_id;
  if (typeof owner !== "string") return;
  const limit = accountLimits(storage, owner).storageQuotaBytes;
  if (limit === null) return;
  const used = count(storage, ACCOUNT_STORAGE_BYTES_SQL, owner);
  if (used + addedBytes > limit + overLimitBytes) throw refuse("bytes", limit, used);
}

/**
 * The workspace quota, then its owner's storage limit, inside the write's
 * transaction. Settlement, deletes, conflict resolution and recovery bypass
 * the account cap so an account over its limit can still read, export,
 * delete and settle what it has.
 */
export function assertContentQuota(
  storage: StorageContext,
  workspaceId: string,
  addedBytes: number,
): void {
  assertWorkspaceQuota(storage, workspaceId, addedBytes);
  assertAccountStorageQuota(storage, workspaceId, addedBytes);
}

/** What `assertContentQuota` counts, for the limit with the least room left. Only the owner may read it. */
export function contentUsage(
  storage: StorageContext,
  workspaceId: string,
): { usedBytes: number; limitBytes: number } {
  const workspace = {
    usedBytes: workspaceUsageBytes(storage, workspaceId),
    limitBytes: storage.options.workspaceQuotaBytes,
  };
  const owner = String(
    storage.db
      .prepare("SELECT owner_user_id FROM sync_relay_workspaces WHERE workspace_id=?")
      .get(workspaceId)?.owner_user_id,
  );
  const limitBytes = accountLimits(storage, owner).storageQuotaBytes;
  if (limitBytes === null) return workspace;
  const account = { usedBytes: count(storage, ACCOUNT_STORAGE_BYTES_SQL, owner), limitBytes };
  const room = (usage: typeof account) => usage.limitBytes - usage.usedBytes;
  return room(account) < room(workspace) ? account : workspace;
}

/** How far past its storage limit an account may go for copies its Collections need to open. */
const REOPEN_COPY_OVER_LIMIT_BYTES = DEFAULT_WORKSPACE_QUOTA_BYTES;
/** Workspace room such a copy leaves for edits already accepted, which must still settle. One can need over 20 MiB. */
const REOPEN_COPY_WORKSPACE_HEADROOM_BYTES = 64 * 1024 * 1024;

/**
 * The quota for a copy a Collection cannot open without. An account over its
 * limit can still read what it has, so the copy may pass the account's limit,
 * but not the workspace's. `assertDiskRoom` runs only for a copy that does.
 */
export function assertReopenCopyQuota(
  storage: StorageContext,
  workspaceId: string,
  addedBytes: number,
  assertDiskRoom: () => void,
): void {
  if (addedBytes <= 0) return;
  assertWorkspaceQuota(storage, workspaceId, addedBytes);
  try {
    assertAccountStorageQuota(storage, workspaceId, addedBytes);
  } catch (error) {
    if (!(error instanceof SyncRelayQuotaExceededError)) throw error;
    assertAccountStorageQuota(storage, workspaceId, addedBytes, REOPEN_COPY_OVER_LIMIT_BYTES);
    assertWorkspaceQuota(storage, workspaceId, addedBytes + REOPEN_COPY_WORKSPACE_HEADROOM_BYTES);
    assertDiskRoom();
  }
}

/** Refuses a new workspace past the account's limit. */
export function assertWorkspaceRoom(storage: StorageContext, userId: string): void {
  const limit = accountLimits(storage, userId).maxWorkspaces;
  if (limit === null) return;
  const used = count(storage, WORKSPACES_SQL, userId);
  if (used >= limit) throw refuse("workspaces", limit, used);
}

/**
 * Refuses publishing a link or Workspace Publication past the account's
 * limit. `adding`: the app isn't live yet, so it would count. At 0 every
 * new version is refused.
 */
export function assertPublicationRoom(
  storage: StorageContext,
  userId: string,
  adding: boolean,
): void {
  const limit = accountLimits(storage, userId).maxPublications;
  if (limit === null) return;
  const used = count(storage, PUBLICATIONS_SQL, userId);
  if (limit === 0 || (adding && used >= limit)) throw refuse("publications", limit, used);
}

/** Undo can bring back several apps at once. Count them inside its transaction. */
export function assertRestoredPublicationLimit(storage: StorageContext, userId: string): void {
  const limit = accountLimits(storage, userId).maxPublications;
  if (limit === null) return;
  const used = count(storage, PUBLICATIONS_SQL, userId);
  if (used > limit) throw refuse("publications", limit, used);
}
