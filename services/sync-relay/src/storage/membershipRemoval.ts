import type { StorageContext } from "./context";
import { revokeShareInTransaction } from "./shares";
import type { SqliteDb } from "./types";

// Workspace membership was removed (ADR 0023). A relay that ran it still held its tables, and shares and apps for the
// whole workspace that only membership made. Starting this relay drops the tables and ends those shares and apps.

/** Children before the tables they reference, so dropping one never runs a cascading delete. */
const TABLES = [
  "sync_relay_workspace_level_changes",
  "sync_relay_workspace_invite_links",
  "sync_relay_workspace_members",
  "sync_relay_workspace_memberships",
  "sync_relay_app_viewer_consents",
  "sync_relay_member_apps",
  "sync_relay_member_app_settings",
  "sync_relay_group_rules",
  "sync_relay_folder_rule_bindings",
  "sync_relay_folder_rules",
  "sync_relay_access_rules",
  // Verified emails, and deleted accounts' hashed addresses, kept only for the rules' person entries.
  "sync_relay_account_emails",
  "sync_relay_retired_rule_emails",
];
/** Deleting their rows gives the workspace its bytes back. Dropping a table runs no trigger. */
const CHARGED = [
  "sync_relay_folder_rule_bindings",
  "sync_relay_folder_rules",
  "sync_relay_access_rules",
];
const REMOVED = "workspace-membership-removed-v1";
// The old markers go with the tables, so an earlier release put back after this one creates them empty and starts.
const MARKERS = [
  "workspace-members-v1",
  "workspace-level-changes-v1",
  "member-apps-v1",
  "member-app-consents-v1",
  "member-app-settings-v1",
  "workspace-group-rules-v1",
  "workspace-group-rules-v2",
  REMOVED,
];

/**
 * Runs at every start, inside the schema transaction and before any step rebuilds a table these reference. Finding
 * a table clears the removal marker too, so whole-workspace shares and apps an earlier release made since are ended
 * again.
 */
export function dropMembershipTables(db: SqliteDb): void {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const present = TABLES.filter((table) => exists.get(table) !== undefined);
  if (!present.length) return;
  for (const table of CHARGED) if (present.includes(table)) db.exec(`DELETE FROM ${table}`);
  for (const table of present) db.exec(`DROP TABLE ${table}`);
  const unmark = db.prepare("DELETE FROM sync_relay_migrations WHERE migration_id = ?");
  for (const marker of MARKERS) unmark.run(marker);
}

/**
 * Ends every share of a whole workspace and every app published to one, once. They open nothing, but an active share
 * still counted as sharing the owner's Rooms and as a pending invitation, and an active app kept its Collections bound.
 */
export function endWorkspaceAccess(storage: StorageContext, nowMs: number): void {
  if (storage.db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(REMOVED))
    return;
  storage.tx(() => {
    const active = storage.db
      .prepare(
        `SELECT s.share_id FROM sync_relay_shares AS s
         WHERE s.selector_json = '{"kind":"workspace"}' AND EXISTS (
           SELECT 1 FROM sync_relay_share_grants AS g
            WHERE g.share_id = s.share_id AND g.status = 'active')`,
      )
      .all();
    for (const row of active) revokeShareInTransaction(storage, String(row.share_id), nowMs);
    // Undo of an earlier removal would make one active again.
    storage.db.exec(`UPDATE sync_relay_share_removals SET voided = 1 WHERE share_id IN (
      SELECT share_id FROM sync_relay_shares WHERE selector_json = '{"kind":"workspace"}')`);
    // Unbinds their Collections and gives the bytes back. An earlier release put back later finds a deleted account's
    // apps through the dropped tables, so it would leave these bound.
    storage.db.exec(`UPDATE sync_relay_app_publications
      SET active = 0, authority_revision = authority_revision + 1 WHERE audience = 'workspace' AND active = 1`);
    storage.db
      .prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)")
      .run(REMOVED, nowMs);
  });
}
