import type { SqliteDb } from "../../storage/types";

// The relay's workspace membership tables, as relays that ran membership created them before it was removed.
// Frozen copies of the CREATE statements, so tests can build an old relay.
// Never edit them: a relay that ran them keeps exactly these tables until it drops them.

const MARKERS = [
  "workspace-members-v1",
  "workspace-level-changes-v1",
  "member-apps-v1",
  "member-app-consents-v1",
  "member-app-settings-v1",
  "workspace-group-rules-v2",
];

const STATEMENTS = [
  `CREATE TABLE sync_relay_workspace_memberships (
  workspace_id TEXT PRIMARY KEY REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  share_id TEXT NOT NULL UNIQUE REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
  member_level TEXT NOT NULL DEFAULT 'comment' CHECK (member_level IN ('view', 'comment', 'edit')),
  workspace_name TEXT NOT NULL CHECK (length(workspace_name) BETWEEN 1 AND 160),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT`,
  `CREATE TABLE sync_relay_workspace_members (
  member_id TEXT PRIMARY KEY CHECK (length(member_id) BETWEEN 1 AND 128 AND member_id <> 'owner'),
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspace_memberships(workspace_id) ON DELETE CASCADE,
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
  `CREATE UNIQUE INDEX idx_sync_relay_workspace_members_account
  ON sync_relay_workspace_members(workspace_id, user_id) WHERE user_id IS NOT NULL`,
  `CREATE UNIQUE INDEX idx_sync_relay_workspace_members_invite
  ON sync_relay_workspace_members(workspace_id, email) WHERE state = 'invited'`,
  `CREATE INDEX idx_sync_relay_workspace_members_email
  ON sync_relay_workspace_members(email) WHERE state = 'invited'`,
  `CREATE TABLE sync_relay_workspace_invite_links (
  workspace_id TEXT PRIMARY KEY REFERENCES sync_relay_workspace_memberships(workspace_id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL UNIQUE,
  secret_sealed TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
) STRICT`,
  `CREATE TRIGGER sync_relay_workspace_membership_share
  BEFORE INSERT ON sync_relay_workspace_memberships BEGIN
  SELECT RAISE(ABORT, 'workspace membership needs its workspace share') WHERE NOT EXISTS (
    SELECT 1 FROM sync_relay_shares AS s JOIN sync_relay_workspaces AS w ON w.workspace_id = s.workspace_id
    WHERE s.share_id = NEW.share_id AND s.workspace_id = NEW.workspace_id
      AND s.selector_json = '{"kind":"workspace"}' AND s.granter_user_id = w.owner_user_id); END`,
  `CREATE TABLE sync_relay_workspace_level_changes (
  workspace_id TEXT PRIMARY KEY REFERENCES sync_relay_workspace_memberships(workspace_id) ON DELETE CASCADE,
  member_level TEXT NOT NULL CHECK (member_level IN ('view', 'comment', 'edit')),
  changed_by_user_id TEXT NOT NULL,
  changed_at_ms INTEGER NOT NULL CHECK (changed_at_ms >= 0)
) STRICT`,
  `CREATE TABLE sync_relay_member_apps (
  publication_id TEXT PRIMARY KEY REFERENCES sync_relay_app_publications(publication_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  publisher_user_id TEXT NOT NULL,
  publisher_kind TEXT NOT NULL CHECK (publisher_kind IN ('owner', 'member')),
  slug TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 64 AND slug NOT GLOB '*[^a-z0-9-]*'),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT`,
  `CREATE TABLE sync_relay_app_viewer_consents (
  workspace_id TEXT NOT NULL,
  viewer_user_id TEXT NOT NULL,
  publication_id TEXT NOT NULL REFERENCES sync_relay_app_publications(publication_id) ON DELETE CASCADE,
  scope_digest TEXT NOT NULL CHECK (scope_digest = '' OR length(scope_digest) = 64),
  operations_json TEXT NOT NULL,
  consented_at_ms INTEGER NOT NULL CHECK (consented_at_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (workspace_id, viewer_user_id, publication_id)
) STRICT`,
  `CREATE TABLE sync_relay_member_app_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  members_can_share INTEGER NOT NULL CHECK (members_can_share IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991)
) STRICT`,
  `CREATE INDEX idx_sync_relay_member_app_slots
    ON sync_relay_member_apps(workspace_id, publisher_user_id, slug)`,
  `CREATE INDEX idx_sync_relay_app_viewer_consents_publication
    ON sync_relay_app_viewer_consents(publication_id)`,
  `CREATE TABLE sync_relay_group_rules (
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  channel_wire_id TEXT NOT NULL CHECK (length(channel_wire_id) BETWEEN 1 AND 256),
  rule_text TEXT,
  created_rule_text TEXT,
  changed_by_user_id TEXT,
  changed_at_ms INTEGER NOT NULL CHECK (changed_at_ms >= 0),
  PRIMARY KEY (workspace_id, channel_wire_id)
) STRICT`,
  `CREATE TABLE sync_relay_access_rules (
      workspace_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      rule_text TEXT,
      from_seq INTEGER NOT NULL,
      to_seq INTEGER,
      PRIMARY KEY (workspace_id, folder, from_seq),
      FOREIGN KEY (workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE
    ) STRICT`,
  `CREATE INDEX idx_sync_relay_access_rules_open
      ON sync_relay_access_rules(workspace_id, folder) WHERE to_seq IS NULL`,
  `CREATE TABLE sync_relay_folder_rules (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      rule_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      rule_text TEXT,
      changed_by_user_id TEXT,
      changed_at_ms INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, rule_id)
    ) STRICT`,
  `CREATE TABLE sync_relay_folder_rule_bindings (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      rule_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      PRIMARY KEY (workspace_id, rule_id, folder)
    ) STRICT`,
  `CREATE INDEX idx_sync_relay_folder_rule_bindings_folder
      ON sync_relay_folder_rule_bindings(workspace_id, folder)`,
  `CREATE TRIGGER sync_relay_access_rules_usage_insert
      AFTER INSERT ON sync_relay_access_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        + length(CAST(NEW.folder AS BLOB)) + COALESCE(length(CAST(NEW.rule_text AS BLOB)), 0)
      WHERE workspace_id = NEW.workspace_id; END`,
  `CREATE TRIGGER sync_relay_access_rules_usage_delete
      AFTER DELETE ON sync_relay_access_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        - length(CAST(OLD.folder AS BLOB)) - COALESCE(length(CAST(OLD.rule_text AS BLOB)), 0)
      WHERE workspace_id = OLD.workspace_id; END`,
  `CREATE TRIGGER sync_relay_folder_rules_usage_insert
      AFTER INSERT ON sync_relay_folder_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        + COALESCE(length(CAST(NEW.rule_text AS BLOB)), 0)
      WHERE workspace_id = NEW.workspace_id; END`,
  `CREATE TRIGGER sync_relay_folder_rules_usage_update
      AFTER UPDATE OF rule_text ON sync_relay_folder_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        + COALESCE(length(CAST(NEW.rule_text AS BLOB)), 0) - COALESCE(length(CAST(OLD.rule_text AS BLOB)), 0)
      WHERE workspace_id = NEW.workspace_id; END`,
  `CREATE TRIGGER sync_relay_folder_rules_usage_delete
      AFTER DELETE ON sync_relay_folder_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        - COALESCE(length(CAST(OLD.rule_text AS BLOB)), 0)
      WHERE workspace_id = OLD.workspace_id; END`,
  `CREATE TRIGGER sync_relay_folder_rule_bindings_usage_insert
      AFTER INSERT ON sync_relay_folder_rule_bindings BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes + length(CAST(NEW.folder AS BLOB))
      WHERE workspace_id = NEW.workspace_id; END`,
  `CREATE TRIGGER sync_relay_folder_rule_bindings_usage_delete
      AFTER DELETE ON sync_relay_folder_rule_bindings BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes - length(CAST(OLD.folder AS BLOB))
      WHERE workspace_id = OLD.workspace_id; END`,
  `CREATE TABLE sync_relay_account_emails (
    user_id TEXT PRIMARY KEY, verified_email TEXT, refreshed_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE sync_relay_retired_rule_emails (email_sha256 TEXT PRIMARY KEY) STRICT`,
];

/** Puts an open relay back to how a release with membership left it. */
export function createMembershipTables(db: SqliteDb): void {
  for (const sql of STATEMENTS) db.exec(sql);
  const mark = db.prepare(
    "INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, 0)",
  );
  for (const marker of MARKERS) mark.run(marker);
  db.exec(
    "DELETE FROM sync_relay_migrations WHERE migration_id = 'workspace-membership-removed-v1'",
  );
}
