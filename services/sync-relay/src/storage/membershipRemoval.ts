import type { StorageContext } from "./context";
import { revokeShareInTransaction } from "./shares";
import type { SqliteDb } from "./types";

// Workspace membership was removed (ADR 0023). A relay that ran it still held its tables, and shares of the whole
// workspace that only membership made. Starting this relay drops the tables and ends those shares.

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
 * a table clears the removal marker too, so whole-workspace shares an earlier release made since are ended again.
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
 * Ends every share of a whole workspace, once. They open nothing, but while active they still counted as sharing
 * the owner's Rooms and as a pending invitation.
 */
export function endWorkspaceShares(storage: StorageContext, nowMs: number): void {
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
    storage.db
      .prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)")
      .run(REMOVED, nowMs);
  });
}
