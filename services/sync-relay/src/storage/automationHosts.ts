import {
  AUTOMATION_COMPUTERS_PER_WORKSPACE,
  AUTOMATION_SERVER_FULL,
  AUTOMATION_SERVER_INSTALL_ID,
  AUTOMATION_SERVER_MAX_WORKSPACES,
  AUTOMATION_SERVER_OFF,
  type RelayAutomationComputer,
  type RelayAutomationHost,
  type RelayAutomationHostState,
} from "@dohc/workspace-contracts/relay";
import { badRequest, notFound, relayError } from "../errors";
import { currentAutomationWorkspace } from "./automationWorkspaces";
import type { StorageContext } from "./context";
import { notRefusedSql } from "./currentFiles";
import type { SqliteDb } from "./types";

// The relay's last release or take over, at most one per workspace: the
// host generation it started, the computer it named, and the Group handover
// a release carried. A take over writes a mark with no handover. A reader
// compares the generation with the one it last watched at to tell whether
// another computer may have run since.
export function initializeAutomationGroupHandoverSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_automation_group_handovers (
      workspace_id TEXT NOT NULL PRIMARY KEY
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      for_install_id TEXT NOT NULL CHECK (length(for_install_id) BETWEEN 1 AND 256),
      took_over INTEGER NOT NULL CHECK (took_over IN (0, 1)),
      groups_json TEXT NOT NULL CHECK (json_valid(groups_json) AND length(groups_json) <= 4194304)
    ) STRICT;
  `);
}

// A computer the relay made the host itself, from a claim that found none.
// The owner's choice and a take over delete it. While the server runs
// automations, only a host placed this way hands over to it.
export function initializeAutomationHostPlacementSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_automation_host_placements (
      workspace_id TEXT NOT NULL PRIMARY KEY
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      install_id TEXT NOT NULL CHECK (length(install_id) BETWEEN 1 AND 256)
    ) STRICT;
  `);
}

// The reach verdicts the relay's last release carried, beside its Group
// handover, as the JSON text they arrived as. Null after a take over, or when
// the computer releasing could not read its own.
export function initializeAutomationReachHandoverSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_automation_reach_handovers (
      workspace_id TEXT NOT NULL PRIMARY KEY
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      reach_json TEXT CHECK (reach_json IS NULL OR (json_valid(reach_json) AND length(reach_json) <= 1048576))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_workspace_editor_history (
      workspace_id TEXT NOT NULL PRIMARY KEY
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS trg_sync_relay_editor_history_insert
      AFTER INSERT ON sync_relay_share_grants
      WHEN NEW.access = 'edit'
        OR (NEW.access = 'read-write' AND EXISTS (
          SELECT 1 FROM sync_relay_shares s
          WHERE s.share_id = NEW.share_id AND json_extract(s.selector_json, '$.kind') = 'group'
        ))
        OR EXISTS (
          SELECT 1 FROM sync_relay_shares s
          WHERE s.share_id = NEW.share_id AND json_extract(s.selector_json, '$.kind') = 'workspace'
        )
      BEGIN
        INSERT OR IGNORE INTO sync_relay_workspace_editor_history (workspace_id)
        SELECT workspace_id FROM sync_relay_shares WHERE share_id = NEW.share_id;
      END;
    CREATE TRIGGER IF NOT EXISTS trg_sync_relay_editor_history_update
      AFTER UPDATE OF access ON sync_relay_share_grants
      WHEN NEW.access = 'edit'
        OR OLD.access = 'edit'
        OR ((NEW.access = 'read-write' OR OLD.access = 'read-write') AND EXISTS (
          SELECT 1 FROM sync_relay_shares s
          WHERE s.share_id = NEW.share_id AND json_extract(s.selector_json, '$.kind') = 'group'
        ))
      BEGIN
        INSERT OR IGNORE INTO sync_relay_workspace_editor_history (workspace_id)
        SELECT workspace_id FROM sync_relay_shares WHERE share_id = NEW.share_id;
      END;
  `);
  // Backfill pre-upgrade Edit/Group-RW/workspace grants only when missing, so
  // reopening an already-initialized database performs zero SQLite writes.
  const needsBackfill = db
    .prepare(
      `SELECT 1 AS hit
       FROM sync_relay_share_grants g
       JOIN sync_relay_shares s ON s.share_id = g.share_id
       WHERE (
         g.access = 'edit'
         OR (g.access = 'read-write' AND json_extract(s.selector_json, '$.kind') = 'group')
         OR json_extract(s.selector_json, '$.kind') = 'workspace'
       )
       AND NOT EXISTS (
         SELECT 1 FROM sync_relay_workspace_editor_history h
         WHERE h.workspace_id = s.workspace_id
       )
       LIMIT 1`,
    )
    .get();
  if (needsBackfill !== undefined) {
    db.exec(`
      INSERT OR IGNORE INTO sync_relay_workspace_editor_history (workspace_id)
        SELECT DISTINCT s.workspace_id
        FROM sync_relay_share_grants g
        JOIN sync_relay_shares s ON s.share_id = g.share_id
        WHERE g.access = 'edit'
          OR (g.access = 'read-write' AND json_extract(s.selector_json, '$.kind') = 'group')
          OR json_extract(s.selector_json, '$.kind') = 'workspace';
    `);
  }
}

export function initializeAutomationServerScheduleSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_automation_server_schedules (
      workspace_id TEXT NOT NULL PRIMARY KEY
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
      host_generation INTEGER CHECK (host_generation IS NULL OR host_generation BETWEEN 1 AND 9007199254740991),
      host_released_ms INTEGER CHECK (host_released_ms IS NULL OR host_released_ms BETWEEN 0 AND 9007199254740991),
      through_ms INTEGER CHECK (through_ms IS NULL OR through_ms BETWEEN 0 AND 9007199254740991),
      taken_generation INTEGER CHECK (taken_generation IS NULL OR taken_generation BETWEEN 1 AND 9007199254740991),
      fence_generation INTEGER CHECK (fence_generation IS NULL OR fence_generation BETWEEN 1 AND 9007199254740991)
    ) STRICT;
  `);
}

export interface AutomationServerSchedules {
  incarnation: number;
  hostGeneration: number | null;
  hostReleasedMs: number | null;
  throughMs: number | null;
  takenGeneration: number | null;
  fenceGeneration: number | null;
}

export function readAutomationServerSchedules(
  storage: StorageContext,
  workspaceId: string,
): AutomationServerSchedules | null {
  const row = storage.db
    .prepare(
      "SELECT incarnation, host_generation, host_released_ms, through_ms, taken_generation, fence_generation FROM sync_relay_automation_server_schedules WHERE workspace_id = ?",
    )
    .get(workspaceId);
  if (!row) return null;
  const optional = (value: unknown) => (value === null ? null : Number(value));
  return {
    incarnation: Number(row.incarnation),
    hostGeneration: optional(row.host_generation),
    hostReleasedMs: optional(row.host_released_ms),
    throughMs: optional(row.through_ms),
    takenGeneration: optional(row.taken_generation),
    fenceGeneration: optional(row.fence_generation),
  };
}

/**
 * The server opened this copy of the workspace. A copy with another
 * incarnation than the row's replaces an earlier one: the latest release
 * that copy was given becomes the fence, and the new copy has started and
 * taken nothing yet. The progress stays, since the server ran nothing after it.
 */
export function beginAutomationServerCopy(
  storage: StorageContext,
  input: { workspaceId: string; incarnation: number },
): void {
  storage.tx(() =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_automation_server_schedules (workspace_id, incarnation, host_generation, host_released_ms, through_ms, taken_generation, fence_generation)
     VALUES (?, ?, NULL, NULL, NULL, NULL, NULL)
     ON CONFLICT(workspace_id) DO UPDATE SET
       fence_generation = CASE WHEN incarnation = excluded.incarnation THEN fence_generation
         WHEN coalesce(fence_generation, taken_generation) IS NULL THEN NULL
         ELSE max(coalesce(fence_generation, 0), coalesce(taken_generation, 0)) END,
       taken_generation = CASE WHEN incarnation = excluded.incarnation THEN taken_generation END,
       host_generation = CASE WHEN incarnation = excluded.incarnation THEN host_generation END,
       host_released_ms = CASE WHEN incarnation = excluded.incarnation THEN host_released_ms END,
       incarnation = excluded.incarnation`,
      )
      .run(input.workspaceId, input.incarnation),
  );
}

/** The server started its schedules from this host record, in this copy of the workspace. */
export function recordAutomationServerStart(
  storage: StorageContext,
  input: {
    workspaceId: string;
    incarnation: number;
    generation: number;
    releasedThroughMs: number | null;
  },
): void {
  storage.tx(() =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_automation_server_schedules (workspace_id, incarnation, host_generation, host_released_ms, through_ms, taken_generation, fence_generation)
     VALUES (?, ?, ?, ?, NULL, NULL, NULL)
     ON CONFLICT(workspace_id) DO UPDATE SET
       incarnation = excluded.incarnation, host_generation = excluded.host_generation,
       host_released_ms = excluded.host_released_ms`,
      )
      .run(input.workspaceId, input.incarnation, input.generation, input.releasedThroughMs),
  );
}

/** The server's schedules reached this mark. The progress never goes back. */
export function recordAutomationServerProgress(
  storage: StorageContext,
  input: { workspaceId: string; throughMs: number },
): void {
  storage.tx(() =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_automation_server_schedules (workspace_id, incarnation, host_generation, host_released_ms, through_ms, taken_generation, fence_generation)
     VALUES (?, 0, NULL, NULL, ?, NULL, NULL)
     ON CONFLICT(workspace_id) DO UPDATE SET through_ms = max(coalesce(through_ms, excluded.through_ms), excluded.through_ms)`,
      )
      .run(input.workspaceId, input.throughMs),
  );
}

// Each server run whose changes the relay may not have yet, kept here
// because the copy that made them is lost with the server's host data. A
// run's row is written before each attempt first changes its copy, and goes
// once that attempt ended and a sync that began after that succeeded. `touch` rises on
// each write, so a sync removes a row only as it found it. A copy with a
// later incarnation marks the rows of earlier ones lost, which run history
// shows for as long as it keeps a run.
export function initializeAutomationServerUnsentRunSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_automation_server_unsent_runs (
      workspace_id TEXT NOT NULL
        REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
      automation_id TEXT NOT NULL CHECK (length(automation_id) >= 1),
      claim_id TEXT NOT NULL CHECK (length(claim_id) >= 1),
      automation_name TEXT CHECK (automation_name IS NULL OR length(automation_name) BETWEEN 1 AND 256),
      collection_path TEXT CHECK (collection_path IS NULL OR length(collection_path) >= 1),
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms BETWEEN 0 AND 9007199254740991),
      unsent_since_ms INTEGER NOT NULL CHECK (unsent_since_ms BETWEEN 0 AND 9007199254740991),
      ended INTEGER NOT NULL CHECK (ended IN (0, 1)),
      touch INTEGER NOT NULL CHECK (touch BETWEEN 1 AND 9007199254740991),
      lost_at_ms INTEGER CHECK (lost_at_ms IS NULL OR lost_at_ms BETWEEN 0 AND 9007199254740991),
      reported INTEGER NOT NULL CHECK (reported IN (0, 1)),
      PRIMARY KEY (workspace_id, incarnation, automation_id, claim_id)
    ) STRICT;
  `);
}

/** How long run history shows a run a lost copy had not sent, as it keeps any run that ended. */
export const AUTOMATION_SERVER_LOST_RUN_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export interface AutomationServerRun {
  workspaceId: string;
  incarnation: number;
  automationId: string;
  claimId: string;
}

export interface LostAutomationServerRun {
  claimId: string;
  /** When it first started in a copy that lost it. */
  startedAtMs: number;
  /** Its changes from this time on may not have reached the relay. */
  unsentSinceMs: number;
}

/** Before a run's first change to the copy since the relay last had all of them. */
export function recordAutomationServerRunChanging(
  storage: StorageContext,
  input: AutomationServerRun & {
    automationName: string | null;
    collectionPath: string | null;
    startedAtMs: number;
    nowMs: number;
  },
): void {
  storage.tx(() =>
    storage.db
      .prepare(
        `INSERT INTO sync_relay_automation_server_unsent_runs (workspace_id, incarnation, automation_id, claim_id, automation_name,
       collection_path, started_at_ms, unsent_since_ms, ended, touch, lost_at_ms, reported)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, NULL, 0)
     ON CONFLICT(workspace_id, incarnation, automation_id, claim_id) DO UPDATE SET
       automation_name = coalesce(excluded.automation_name, automation_name),
       collection_path = coalesce(excluded.collection_path, collection_path), ended = 0, touch = touch + 1`,
      )
      .run(
        input.workspaceId,
        input.incarnation,
        input.automationId,
        input.claimId,
        input.automationName,
        input.collectionPath,
        input.startedAtMs,
        input.nowMs,
      ),
  );
}

/** The run ended, so it changes its copy no more. Answers whether the relay may lack its changes. */
export function endAutomationServerRun(
  storage: StorageContext,
  input: AutomationServerRun,
): boolean {
  return storage.tx(
    () =>
      storage.db
        .prepare(
          `UPDATE sync_relay_automation_server_unsent_runs SET ended = 1, touch = touch + 1
     WHERE workspace_id = ? AND incarnation = ? AND automation_id = ? AND claim_id = ? AND lost_at_ms IS NULL`,
        )
        .run(input.workspaceId, input.incarnation, input.automationId, input.claimId).changes > 0,
  );
}

/** The ended runs of this copy whose changes the relay may lack, as a sync about to begin finds them. */
export function endedAutomationServerRuns(
  storage: StorageContext,
  input: { workspaceId: string; incarnation: number },
) {
  return storage.db
    .prepare(
      `SELECT automation_id, claim_id, touch FROM sync_relay_automation_server_unsent_runs
     WHERE workspace_id = ? AND incarnation = ? AND ended = 1 AND lost_at_ms IS NULL`,
    )
    .all(input.workspaceId, input.incarnation)
    .map((row) => ({
      automationId: String(row.automation_id),
      claimId: String(row.claim_id),
      touch: Number(row.touch),
    }));
}

/** A sync that began after these runs ended succeeded: the relay has their changes. */
export function confirmAutomationServerRunsSent(
  storage: StorageContext,
  input: {
    workspaceId: string;
    incarnation: number;
    runs: ReadonlyArray<{ automationId: string; claimId: string; touch: number }>;
  },
): void {
  if (input.runs.length === 0) return;
  storage.tx(() => {
    const remove = storage.db.prepare(
      `DELETE FROM sync_relay_automation_server_unsent_runs
       WHERE workspace_id = ? AND incarnation = ? AND automation_id = ? AND claim_id = ? AND touch = ? AND lost_at_ms IS NULL`,
    );
    for (const run of input.runs)
      remove.run(input.workspaceId, input.incarnation, run.automationId, run.claimId, run.touch);
  });
}

/**
 * This copy replaced an earlier one, whose engine is gone: what that copy had
 * not sent is lost. Rows lost longer ago than run history keeps a run go.
 */
export function markAutomationServerRunsLost(
  storage: StorageContext,
  input: { workspaceId: string; incarnation: number; nowMs: number },
): void {
  const cutoff = input.nowMs - AUTOMATION_SERVER_LOST_RUN_KEEP_MS;
  const stale = storage.db
    .prepare(
      `SELECT 1 FROM sync_relay_automation_server_unsent_runs
     WHERE workspace_id = ? AND ((incarnation <> ? AND lost_at_ms IS NULL) OR lost_at_ms <= ?) LIMIT 1`,
    )
    .get(input.workspaceId, input.incarnation, cutoff);
  if (!stale) return;
  storage.tx(() => {
    storage.db
      .prepare(
        "DELETE FROM sync_relay_automation_server_unsent_runs WHERE workspace_id = ? AND lost_at_ms <= ?",
      )
      .run(input.workspaceId, cutoff);
    storage.db
      .prepare(
        `UPDATE sync_relay_automation_server_unsent_runs SET lost_at_ms = ?
       WHERE workspace_id = ? AND incarnation <> ? AND lost_at_ms IS NULL`,
      )
      .run(input.nowMs, input.workspaceId, input.incarnation);
  });
}

/** Where a page of lost runs ends: the next page lists the runs after this one. */
export type LostAutomationServerRunCursor = Pick<
  LostAutomationServerRun,
  "startedAtMs" | "claimId"
>;

/**
 * Runs whose changes a lost copy may not have sent, newest first: one
 * automation's, or one claim's. A claim lost in several copies is one run.
 */
export function lostAutomationServerRuns(
  storage: StorageContext,
  input: {
    workspaceId: string;
    nowMs: number;
    limit: number;
    automationId: string;
    claimId?: string;
    after?: LostAutomationServerRunCursor;
  },
): LostAutomationServerRun[] {
  const after = input.after ?? null;
  return storage.db
    .prepare(
      `SELECT claim_id, min(started_at_ms) AS first_started_at_ms, min(unsent_since_ms) AS first_unsent_since_ms
     FROM sync_relay_automation_server_unsent_runs
     WHERE workspace_id = ? AND lost_at_ms > ? AND automation_id = ? AND (? IS NULL OR claim_id = ?)
     GROUP BY claim_id
     HAVING ? IS NULL OR (min(started_at_ms), claim_id) < (?, ?)
     ORDER BY min(started_at_ms) DESC, claim_id DESC LIMIT ?`,
    )
    .all(
      input.workspaceId,
      input.nowMs - AUTOMATION_SERVER_LOST_RUN_KEEP_MS,
      input.automationId,
      input.claimId ?? null,
      input.claimId ?? null,
      after === null ? null : 1,
      after?.startedAtMs ?? null,
      after?.claimId ?? null,
      input.limit,
    )
    .map((row) => ({
      claimId: String(row.claim_id),
      startedAtMs: Number(row.first_started_at_ms),
      unsentSinceMs: Number(row.first_unsent_since_ms),
    }));
}

/** The lost runs no Notice told of yet, for each lost copy and automation: how many, and the newest. */
export function unreportedLostAutomationServerRuns(
  storage: StorageContext,
  input: { workspaceId: string; nowMs: number },
) {
  // SQLite takes the bare columns from the row with the latest start.
  return storage.db
    .prepare(
      `SELECT incarnation, automation_id, count(*) AS runs, max(started_at_ms) AS started_at_ms, claim_id, automation_name, collection_path
     FROM sync_relay_automation_server_unsent_runs
     WHERE workspace_id = ? AND lost_at_ms > ? AND reported = 0
     GROUP BY incarnation, automation_id ORDER BY incarnation, automation_id`,
    )
    .all(input.workspaceId, input.nowMs - AUTOMATION_SERVER_LOST_RUN_KEEP_MS)
    .map((row) => ({
      incarnation: Number(row.incarnation),
      automationId: String(row.automation_id),
      runs: Number(row.runs),
      newestClaimId: String(row.claim_id),
      automationName: row.automation_name === null ? null : String(row.automation_name),
      collectionPath: row.collection_path === null ? null : String(row.collection_path),
    }));
}

/** A Notice told the owner of every lost run of this copy and automation. */
export function reportAutomationServerRunsLost(
  storage: StorageContext,
  input: { workspaceId: string; incarnation: number; automationId: string },
): void {
  storage.tx(() => {
    storage.db
      .prepare(
        `UPDATE sync_relay_automation_server_unsent_runs SET reported = 1
       WHERE workspace_id = ? AND incarnation = ? AND automation_id = ? AND lost_at_ms IS NOT NULL AND reported = 0`,
      )
      .run(input.workspaceId, input.incarnation, input.automationId);
  });
}

/** The server gave its current copy the release at this generation to take. It never goes back. */
export function recordAutomationServerTaken(
  storage: StorageContext,
  input: { workspaceId: string; generation: number },
): void {
  storage.tx(() =>
    storage.db
      .prepare(
        "UPDATE sync_relay_automation_server_schedules SET taken_generation = max(coalesce(taken_generation, 0), ?) WHERE workspace_id = ?",
      )
      .run(input.generation, input.workspaceId),
  );
}

function serverProgress(storage: StorageContext, workspaceId: string): number | null {
  return readAutomationServerSchedules(storage, workspaceId)?.throughMs ?? null;
}

function keepGroupHandover(
  storage: StorageContext,
  workspaceId: string,
  row: {
    generation: number;
    forInstallId: string;
    tookOver: boolean;
    groups: string;
    reach: string | null;
  },
): void {
  storage.db
    .prepare(
      `INSERT INTO sync_relay_automation_group_handovers
       (workspace_id, generation, for_install_id, took_over, groups_json)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET
       generation = excluded.generation, for_install_id = excluded.for_install_id,
       took_over = excluded.took_over, groups_json = excluded.groups_json`,
    )
    .run(workspaceId, row.generation, row.forInstallId, row.tookOver ? 1 : 0, row.groups);
  storage.db
    .prepare(
      `INSERT INTO sync_relay_automation_reach_handovers (workspace_id, reach_json) VALUES (?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET reach_json = excluded.reach_json`,
    )
    .run(workspaceId, row.reach);
}

function heldReach(storage: StorageContext, workspaceId: string): string | null {
  const row = storage.db
    .prepare("SELECT reach_json FROM sync_relay_automation_reach_handovers WHERE workspace_id = ?")
    .get(workspaceId);
  return row?.reach_json === undefined || row.reach_json === null ? null : String(row.reach_json);
}

// Every input names the owner the route authenticated. Each call checks
// ownership again inside its transaction, because reading the request body
// can yield.
interface OwnerScope {
  workspaceId: string;
  ownerUserId: string;
}

// The dohc server while it runs automations, as its deployment configures
// it; null when it does not.
export interface AutomationServer {
  label: string;
}

export interface AutomationHostReadInput extends OwnerScope {
  server: AutomationServer | null;
  nowMs: number;
}

export interface AutomationHostCheckInInput extends AutomationHostReadInput {
  installId: string;
  label: string;
  claim: boolean;
}

export interface AutomationHostChooseInput extends AutomationHostReadInput {
  installId: string;
  generation: number;
}

export interface AutomationHostReleaseInput extends AutomationHostReadInput {
  installId: string;
  generation: number;
  releasedThroughMs: number;
  /** The Group handover, as JSON text. */
  groups: string;
  /** The releasing computer's reach verdicts, as JSON text, or null. */
  reach: string | null;
  /** The host generation the releasing computer last watched its Group subscriptions at. */
  groupsWatched: number;
}

export interface AutomationGroupHandoverInput extends OwnerScope {
  generation: number;
}

export interface AutomationHostTakeOverInput extends AutomationHostReadInput {
  generation: number;
}

function requireOwner(storage: StorageContext, scope: OwnerScope): void {
  if (!storage.workspaces.isOwnedBy(scope.workspaceId, scope.ownerUserId)) throw notFound();
}

function readHost(storage: StorageContext, workspaceId: string): RelayAutomationHost | null {
  const row = storage.db
    .prepare(
      `SELECT install_id, generation, handover_from, released_through_ms
     FROM sync_relay_automation_hosts WHERE workspace_id = ?`,
    )
    .get(workspaceId);
  if (!row) return null;
  return {
    installId: String(row.install_id),
    generation: Number(row.generation),
    handoverFrom: row.handover_from === null ? null : String(row.handover_from),
    releasedThroughMs: row.released_through_ms === null ? null : Number(row.released_through_ms),
  };
}

function readState(
  storage: StorageContext,
  input: AutomationHostReadInput,
): RelayAutomationHostState {
  const computers: RelayAutomationComputer[] = storage.db
    .prepare(
      `SELECT install_id, label, last_seen_ms FROM sync_relay_automation_computers
     WHERE workspace_id = ? ORDER BY last_seen_ms DESC, install_id`,
    )
    .all(input.workspaceId)
    .map((row) => ({
      installId: String(row.install_id),
      kind: "computer",
      label: String(row.label),
      lastSeenMs: Number(row.last_seen_ms),
    }));
  if (input.server) {
    computers.unshift({
      installId: AUTOMATION_SERVER_INSTALL_ID,
      kind: "server",
      label: input.server.label,
      lastSeenMs: input.nowMs,
    });
  }
  return { host: readHost(storage, input.workspaceId), computers };
}

// The computer the relay placed as the host itself, or null.
function placement(storage: StorageContext, workspaceId: string): string | null {
  const row = storage.db
    .prepare("SELECT install_id FROM sync_relay_automation_host_placements WHERE workspace_id = ?")
    .get(workspaceId);
  return row ? String(row.install_id) : null;
}

function place(storage: StorageContext, workspaceId: string, installId: string | null): void {
  if (installId === null) {
    storage.db
      .prepare("DELETE FROM sync_relay_automation_host_placements WHERE workspace_id = ?")
      .run(workspaceId);
    return;
  }
  storage.db
    .prepare(
      `INSERT INTO sync_relay_automation_host_placements (workspace_id, install_id) VALUES (?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET install_id = excluded.install_id`,
    )
    .run(workspaceId, installId);
}

const AUTOMATIONS_FILE = "(path='automations.yaml' OR path GLOB '*/automations.yaml')";

// Whether workspace `h` had an automations file, in any version, before the change ?2.
const hadAutomations =
  () => `(EXISTS (SELECT 1 FROM sync_relay_object_moments m INDEXED BY idx_sync_relay_object_moments_automations
       WHERE workspace_id = h.workspace_id AND ${AUTOMATIONS_FILE} AND relay_seq < ?2 AND ${notRefusedSql("m")})
     OR EXISTS (SELECT 1 FROM sync_relay_current_files
       WHERE workspace_id = h.workspace_id AND ${AUTOMATIONS_FILE} AND state_relay_seq < ?2))`;

// The workspaces that need one of the server's places: it is handing them over, or it is
// their host and they have an incoming webhook or ever had an automations file.
export function needPlaces(storage: StorageContext): string[] {
  return storage.db
    .prepare(
      `SELECT h.workspace_id FROM sync_relay_automation_hosts h
     WHERE h.handover_from = ?1 OR (h.install_id = ?1 AND (${hadAutomations()}
       OR EXISTS (SELECT 1 FROM sync_relay_incoming_webhooks WHERE workspace_id = h.workspace_id)))
     ORDER BY h.workspace_id`,
    )
    .all(AUTOMATION_SERVER_INSTALL_ID, Number.MAX_SAFE_INTEGER)
    .map((row) => String(row.workspace_id));
}

// The change `seq` wrote an automations file. When it is the first of a workspace the server
// runs, no schedule ran there before the relay's now, and a copy that opens later goes on from it.
export function noteFirstAutomations(storage: StorageContext, workspaceId: string, seq: number) {
  storage.db
    .prepare(
      `INSERT INTO sync_relay_automation_server_schedules (workspace_id, incarnation, through_ms)
     SELECT workspace_id, 0, ?4 FROM sync_relay_automation_hosts h
     WHERE workspace_id = ?1 AND install_id = ?3 AND handover_from IS NULL AND NOT ${hadAutomations()}
     ON CONFLICT(workspace_id) DO UPDATE SET through_ms = max(coalesce(through_ms, 0), excluded.through_ms)`,
    )
    .run(workspaceId, seq, AUTOMATION_SERVER_INSTALL_ID, Date.now());
}

// Whether a place is free for the workspace, or its copy already holds one.
export function serverHasRoom(storage: StorageContext, workspaceId: string): boolean {
  const need = needPlaces(storage);
  const others = need.filter((id) => id !== workspaceId);
  if (others.length < AUTOMATION_SERVER_MAX_WORKSPACES) return true;
  const copy = currentAutomationWorkspace(storage, workspaceId);
  const holds = copy?.unwantedSinceMs === null && copy.reasons.includes("automation");
  return holds && need.length > others.length;
}

// `installId` starts because the server stopped running automations
// without a release. The server ran in this process, so it ran nothing after
// this process's clock reads now, nor after the latest schedule mark it
// recorded, which guards against a clock that went back across a restart:
// the relay records the later of the two as released, and the computer
// starts after it, as after a release. The progress never goes back, and a
// computer whose clock runs behind never runs again what the server ran.
function startWithoutHandover(
  storage: StorageContext,
  workspaceId: string,
  host: RelayAutomationHost,
  installId: string,
  nowMs: number,
): void {
  writeHost(
    storage,
    workspaceId,
    {
      installId,
      handoverFrom: null,
      releasedThroughMs: laterProgress(
        host.releasedThroughMs,
        Math.max(nowMs, serverProgress(storage, workspaceId) ?? nowMs),
      ),
    },
    host,
  );
  keepGroupHandover(storage, workspaceId, {
    generation: host.generation + 1,
    forInstallId: installId,
    tookOver: true,
    groups: "{}",
    reach: null,
  });
}

// While the server runs no automations, a record that still counts on it is
// repaired. When the server was the one running, it cannot be now, since it
// is this process: the host becomes `claimant`, or the computer the server
// was handing over to, and starts after now. When a computer was handing over
// to the server, that computer never stopped: the handover is called off,
// as choosing that computer back does.
function repairWithoutServer(
  storage: StorageContext,
  workspaceId: string,
  claimant: string | null,
  nowMs: number,
): void {
  const host = readHost(storage, workspaceId);
  if (!host) return;
  const running = host.handoverFrom ?? host.installId;
  if (running === AUTOMATION_SERVER_INSTALL_ID) {
    if (host.installId !== AUTOMATION_SERVER_INSTALL_ID) {
      startWithoutHandover(storage, workspaceId, host, host.installId, nowMs);
    } else if (claimant !== null) {
      startWithoutHandover(storage, workspaceId, host, claimant, nowMs);
      place(storage, workspaceId, claimant);
    }
  } else if (host.installId === AUTOMATION_SERVER_INSTALL_ID) {
    writeHost(
      storage,
      workspaceId,
      {
        installId: running,
        handoverFrom: null,
        releasedThroughMs: host.releasedThroughMs,
      },
      host,
    );
  }
}

// A change names the generation it read: 0 when there was no host.
function requireGeneration(host: RelayAutomationHost | null, generation: number): void {
  if ((host?.generation ?? 0) !== generation) throw relayError("conflict");
}

function writeHost(
  storage: StorageContext,
  workspaceId: string,
  next: Omit<RelayAutomationHost, "generation">,
  previous: RelayAutomationHost | null,
): void {
  storage.db
    .prepare(
      `INSERT INTO sync_relay_automation_hosts
       (workspace_id, install_id, generation, handover_from, released_through_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET
       install_id = excluded.install_id, generation = excluded.generation,
       handover_from = excluded.handover_from, released_through_ms = excluded.released_through_ms`,
    )
    .run(
      workspaceId,
      next.installId,
      (previous?.generation ?? 0) + 1,
      next.handoverFrom,
      next.releasedThroughMs,
    );
}

// The latest progress any computer that handed over reported. A later
// release can only move it forward.
function laterProgress(previous: number | null, reported: number): number {
  return previous === null ? reported : Math.max(previous, reported);
}

/** The workspace's host record, for the server that runs its automations in this process. */
export function automationHostRecord(
  storage: StorageContext,
  workspaceId: string,
): RelayAutomationHost | null {
  return storage.readTx(() => readHost(storage, workspaceId));
}

export function readAutomationHost(
  storage: StorageContext,
  input: AutomationHostReadInput,
): RelayAutomationHostState {
  return storage.readTx(() => {
    requireOwner(storage, input);
    return readState(storage, input);
  });
}

// Records the computer as seen now. A new computer past the bound makes room
// by forgetting the one seen longest ago that is neither the host nor
// handing over. With `claim`, a host is recorded if none is: the server
// while it runs automations and has room, or else this computer. While the
// server runs automations, a computer the relay placed as the host hands
// over to it now, since that computer is on to release. While it does not,
// a record that still counts on the server is repaired first.
export function checkInAutomationComputer(
  storage: StorageContext,
  input: AutomationHostCheckInInput,
): RelayAutomationHostState {
  return storage.tx(() => {
    requireOwner(storage, input);
    const { workspaceId, installId } = input;
    if (installId === AUTOMATION_SERVER_INSTALL_ID)
      throw badRequest("installId is reserved for the server");
    if (!input.server)
      repairWithoutServer(storage, workspaceId, input.claim ? installId : null, input.nowMs);
    const host = readHost(storage, workspaceId);
    const known = storage.db
      .prepare(
        "SELECT 1 FROM sync_relay_automation_computers WHERE workspace_id = ? AND install_id = ?",
      )
      .get(workspaceId, installId);
    if (!known) {
      const count = Number(
        storage.db
          .prepare(
            "SELECT COUNT(*) AS n FROM sync_relay_automation_computers WHERE workspace_id = ?",
          )
          .get(workspaceId)?.n,
      );
      if (count >= AUTOMATION_COMPUTERS_PER_WORKSPACE) {
        storage.db
          .prepare(
            `DELETE FROM sync_relay_automation_computers WHERE workspace_id = ? AND install_id = (
             SELECT install_id FROM sync_relay_automation_computers
             WHERE workspace_id = ? AND install_id IS NOT ? AND install_id IS NOT ?
             ORDER BY last_seen_ms, install_id LIMIT 1)`,
          )
          .run(workspaceId, workspaceId, host?.installId ?? null, host?.handoverFrom ?? null);
      }
    }
    storage.db
      .prepare(
        `INSERT INTO sync_relay_automation_computers (workspace_id, install_id, label, last_seen_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, install_id) DO UPDATE SET
         label = excluded.label, last_seen_ms = excluded.last_seen_ms`,
      )
      .run(workspaceId, installId, input.label, input.nowMs);
    if (input.claim && !host) {
      const toServer = input.server !== null && serverHasRoom(storage, workspaceId);
      writeHost(
        storage,
        workspaceId,
        {
          installId: toServer ? AUTOMATION_SERVER_INSTALL_ID : installId,
          handoverFrom: null,
          releasedThroughMs: null,
        },
        null,
      );
      place(storage, workspaceId, toServer ? null : installId);
    } else if (
      input.server &&
      host?.installId === installId &&
      host.handoverFrom === null &&
      placement(storage, workspaceId) === installId &&
      serverHasRoom(storage, workspaceId)
    ) {
      // The placement stays through the handover, so a handover called off
      // leaves the computer placed, not chosen.
      writeHost(
        storage,
        workspaceId,
        {
          installId: AUTOMATION_SERVER_INSTALL_ID,
          handoverFrom: installId,
          releasedThroughMs: host.releasedThroughMs,
        },
        host,
      );
    }
    return readState(storage, input);
  });
}

// The owner picks another checked-in computer, or the server while it runs
// automations and has room. The computer running now hands over to it; while
// a handover waits, the computer still running keeps handing over, and
// choosing it back cancels the handover. When the server was running and no
// longer runs automations, it cannot hand over, so the chosen computer
// starts after now. The progress earlier handovers reported stays. The choice
// is the owner's, so the relay's own placement ends.
export function chooseAutomationHost(
  storage: StorageContext,
  input: AutomationHostChooseInput,
): RelayAutomationHostState {
  return storage.tx(() => {
    requireOwner(storage, input);
    const { workspaceId, installId } = input;
    const host = readHost(storage, workspaceId);
    requireGeneration(host, input.generation);
    if (installId === AUTOMATION_SERVER_INSTALL_ID) {
      if (!input.server) throw badRequest(AUTOMATION_SERVER_OFF);
      if (!serverHasRoom(storage, workspaceId)) {
        throw badRequest(AUTOMATION_SERVER_FULL);
      }
    } else {
      const known = storage.db
        .prepare(
          "SELECT 1 FROM sync_relay_automation_computers WHERE workspace_id = ? AND install_id = ?",
        )
        .get(workspaceId, installId);
      if (!known) throw badRequest("installId is not one of this workspace's computers");
    }
    place(storage, workspaceId, null);
    const running = host === null ? null : (host.handoverFrom ?? host.installId);
    if (host !== null && running === AUTOMATION_SERVER_INSTALL_ID && !input.server) {
      startWithoutHandover(storage, workspaceId, host, installId, input.nowMs);
      return readState(storage, input);
    }
    if (host?.installId === installId) return readState(storage, input);
    writeHost(
      storage,
      workspaceId,
      {
        installId,
        handoverFrom: running === installId ? null : running,
        releasedThroughMs: host?.releasedThroughMs ?? null,
      },
      host,
    );
    return readState(storage, input);
  });
}

// The computer handing over has stopped. The host starts after the latest
// progress any computer that handed over reported, so a computer that
// missed an earlier release cannot move it back.
export function releaseAutomationHost(
  storage: StorageContext,
  input: AutomationHostReleaseInput,
): RelayAutomationHostState {
  return storage.tx(() => {
    requireOwner(storage, input);
    const host = readHost(storage, input.workspaceId);
    requireGeneration(host, input.generation);
    if (!host || host.handoverFrom !== input.installId) throw relayError("conflict");
    writeHost(
      storage,
      input.workspaceId,
      {
        installId: host.installId,
        handoverFrom: null,
        releasedThroughMs: laterProgress(host.releasedThroughMs, input.releasedThroughMs),
      },
      host,
    );
    // A computer that has not watched since the relay's last record ran
    // nothing since, so its own handover is stale. The record goes on
    // instead: a handover that computer never took, or, after a take over
    // it never watched at, a mark, so the next computer starts from now.
    const held = storage.db
      .prepare(
        "SELECT generation, took_over, groups_json FROM sync_relay_automation_group_handovers WHERE workspace_id = ?",
      )
      .get(input.workspaceId);
    const stale = held !== undefined && input.groupsWatched < Number(held.generation);
    keepGroupHandover(storage, input.workspaceId, {
      generation: host.generation + 1,
      forInstallId: host.installId,
      tookOver: stale && held.took_over === 1,
      groups: stale ? String(held.groups_json) : input.groups,
      reach: stale ? heldReach(storage, input.workspaceId) : input.reach,
    });
    return readState(storage, input);
  });
}

/** Whether any share grant in this workspace ever carried Edit, Group read-write, workspace, or direct-write access. */
export function workspaceEverHadEditor(storage: StorageContext, workspaceId: string): boolean {
  const row = storage.db
    .prepare(
      `SELECT 1 FROM sync_relay_workspace_editor_history WHERE workspace_id = ?
       UNION ALL
       SELECT 1 FROM sync_relay_shares s
       JOIN sync_relay_share_grants g ON g.share_id = s.share_id
       WHERE s.workspace_id = ?
         AND (
           g.access = 'edit'
           OR (g.access = 'read-write' AND json_extract(s.selector_json, '$.kind') = 'group')
           OR json_extract(s.selector_json, '$.kind') = 'workspace'
           OR g.generation > 1
         )
       UNION ALL
       SELECT 1 FROM sync_relay_collection_writes WHERE workspace_id = ?
       LIMIT 1`,
    )
    .get(workspaceId, workspaceId, workspaceId);
  return row !== undefined;
}

// The relay's last release or take over, read at the current host's
// generation: the generation it started, and the Group handover when a
// release left it for the current host. It stays across a handover the owner
// called off, until the next release or take over replaces it.
export function readAutomationGroupHandover(
  storage: StorageContext,
  input: AutomationGroupHandoverInput,
): AutomationGroupHandover {
  return storage.readTx(() => {
    requireOwner(storage, input);
    const host = readHost(storage, input.workspaceId);
    if (!host || host.generation !== input.generation) throw relayError("conflict");
    const everShared = workspaceEverHadEditor(storage, input.workspaceId);
    const row = storage.db
      .prepare(
        "SELECT generation, for_install_id, took_over, groups_json FROM sync_relay_automation_group_handovers WHERE workspace_id = ?",
      )
      .get(input.workspaceId);
    if (!row) return { generation: null, groups: null, reach: null, everShared };
    const mine = row.took_over === 0 && row.for_install_id === host.installId;
    const reach = mine ? heldReach(storage, input.workspaceId) : null;
    return {
      generation: Number(row.generation),
      groups: mine ? (JSON.parse(String(row.groups_json)) as Record<string, unknown>) : null,
      reach: reach === null ? null : (JSON.parse(reach) as Record<string, unknown>),
      everShared,
    };
  });
}

export interface AutomationGroupHandover {
  generation: number | null;
  groups: Record<string, unknown> | null;
  reach: Record<string, unknown> | null;
  everShared: boolean;
}

// The owner ends a handover without the old computer's release. The
// progress earlier handovers reported stays. The server takes over only
// while it runs automations.
export function takeOverAutomationHost(
  storage: StorageContext,
  input: AutomationHostTakeOverInput,
): RelayAutomationHostState {
  return storage.tx(() => {
    requireOwner(storage, input);
    const host = readHost(storage, input.workspaceId);
    requireGeneration(host, input.generation);
    if (!host?.handoverFrom) throw relayError("conflict");
    if (host.installId === AUTOMATION_SERVER_INSTALL_ID && !input.server) {
      throw badRequest(AUTOMATION_SERVER_OFF);
    }
    writeHost(
      storage,
      input.workspaceId,
      {
        installId: host.installId,
        handoverFrom: null,
        releasedThroughMs: host.releasedThroughMs,
      },
      host,
    );
    keepGroupHandover(storage, input.workspaceId, {
      generation: host.generation + 1,
      forInstallId: host.installId,
      tookOver: true,
      groups: "{}",
      reach: null,
    });
    place(storage, input.workspaceId, null);
    return readState(storage, input);
  });
}
