import type { StorageContext } from "./context";
import type { SqliteDb } from "./types";
import { accountIsFenced } from "./accountDeletion";
import { notFound } from "../errors";

const MARKER = "owner-app-send-failures-v1";
const TABLE = "sync_relay_owner_app_send_failures";
export const UNSENT_APPS_PER_REPORT = 50;
export const UNSENT_APPS_PER_WORKSPACE = 200;
export const UNSENT_APP_KEPT_MS = 14 * 24 * 60 * 60_000;

export function initializeOwnerAppSendFailureSchema(db: SqliteDb): void {
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(MARKER)) return;
  db.exec(`CREATE TABLE ${TABLE} (
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  install_id TEXT NOT NULL CHECK (length(install_id) BETWEEN 1 AND 256),
  app_root TEXT NOT NULL CHECK (length(app_root) BETWEEN 1 AND 4096),
  reported_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, install_id, app_root)
) STRICT`);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    MARKER,
    Date.now(),
  );
}

/** The newest owner copy of an app the computer saw: its pending one, else its newest current one. */
export interface OwnerVersion {
  publicationId: string;
  ownerState: "pending" | "current";
}

export interface UnsentAppReport {
  workspaceId: string;
  ownerUserId: string;
  installId: string;
  apps: readonly { appRoot: string; newest: OwnerVersion | null }[];
  nowMs: number;
}

/**
 * Replaces one of the owner's computers' report of the apps it could not send to their phones. An app whose newest
 * owner copy changed since the computer looked is left out: another computer sent or withdrew it. Answers how many
 * were left out.
 */
export function reportUnsentApps(storage: StorageContext, report: UnsentAppReport): number {
  const { db } = storage;
  const { workspaceId, ownerUserId, installId, nowMs } = report;
  return storage.tx(() => {
    if (
      accountIsFenced(storage, ownerUserId) ||
      !storage.workspaces.isOwnedBy(workspaceId, ownerUserId)
    )
      throw notFound();
    db.prepare(`DELETE FROM ${TABLE} WHERE workspace_id=? AND install_id=?`).run(
      workspaceId,
      installId,
    );
    const newest = db.prepare(
      `SELECT publication_id, owner_state FROM sync_relay_app_publications WHERE workspace_id=? AND owner_user_id=?
       AND audience='owner' AND active=1 AND app_root=? AND owner_state IN ('pending','current')
       ORDER BY owner_state='pending' DESC, created_at_ms DESC, rowid DESC LIMIT 1`,
    );
    const insert = db.prepare(`INSERT INTO ${TABLE} VALUES (?,?,?,?)`);
    let skipped = 0;
    for (const app of report.apps) {
      const row = newest.get(workspaceId, ownerUserId, app.appRoot);
      if (
        (row?.publication_id ?? null) === (app.newest?.publicationId ?? null) &&
        (row?.owner_state ?? null) === (app.newest?.ownerState ?? null)
      )
        insert.run(workspaceId, installId, app.appRoot, nowMs);
      else skipped++;
    }
    db.prepare(`DELETE FROM ${TABLE} WHERE workspace_id=? AND reported_at_ms<=?`).run(
      workspaceId,
      nowMs - UNSENT_APP_KEPT_MS,
    );
    db.prepare(
      `DELETE FROM ${TABLE} WHERE rowid IN (SELECT rowid FROM ${TABLE} WHERE workspace_id=?
       ORDER BY reported_at_ms DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    ).run(workspaceId, UNSENT_APPS_PER_WORKSPACE);
    return skipped;
  });
}

/** Clears every computer's report for an app once a copy of it reaches the phones or is withdrawn. */
export function clearUnsentApp(
  storage: StorageContext,
  workspaceId: string,
  appRoot: string,
): void {
  storage.db
    .prepare(`DELETE FROM ${TABLE} WHERE workspace_id=? AND app_root=?`)
    .run(workspaceId, appRoot);
}

/** The app roots some computer could not send, newest report first. */
export function unsentApps(storage: StorageContext, workspaceId: string, nowMs: number): string[] {
  return storage.db
    .prepare(
      `SELECT app_root FROM ${TABLE} WHERE workspace_id=? AND reported_at_ms>?
       GROUP BY app_root ORDER BY max(reported_at_ms) DESC, app_root`,
    )
    .all(workspaceId, nowMs - UNSENT_APP_KEPT_MS)
    .map((row) => String((row as { app_root: string }).app_root));
}
