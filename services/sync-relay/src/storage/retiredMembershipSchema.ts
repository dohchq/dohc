import { initializeMarkedTable } from "./publicationSchema";
import type { SqliteDb } from "./types";

// Workspace membership was removed (ADR 0023). Its tables stay on a relay that
// had them, and a new relay still creates them, so every relay has one schema
// until a later migration drops them. Nothing reads them, and only account
// deletion writes them, to delete the account's rows.

const MARKER = "workspace-members-v1";
const MEMBERSHIPS = "sync_relay_workspace_memberships";
const MEMBERS = "sync_relay_workspace_members";
const INVITE_LINKS = "sync_relay_workspace_invite_links";
const WORKSPACE_NAME_MAX_CHARS = 160;
const WORKSPACE_SHARE_SELECTOR_JSON = '{"kind":"workspace"}';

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

const MEMBER_APPS = "sync_relay_member_apps";
const CONSENTS = "sync_relay_app_viewer_consents";
const SETTINGS = "sync_relay_member_app_settings";
const MEMBER_APPS_SQL = `CREATE TABLE ${MEMBER_APPS} (
  publication_id TEXT PRIMARY KEY REFERENCES sync_relay_app_publications(publication_id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  publisher_user_id TEXT NOT NULL,
  publisher_kind TEXT NOT NULL CHECK (publisher_kind IN ('owner', 'member')),
  slug TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 64 AND slug NOT GLOB '*[^a-z0-9-]*'),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms BETWEEN 0 AND 9007199254740991)
) STRICT`;
const CONSENTS_SQL = `CREATE TABLE ${CONSENTS} (
  workspace_id TEXT NOT NULL,
  viewer_user_id TEXT NOT NULL,
  publication_id TEXT NOT NULL REFERENCES sync_relay_app_publications(publication_id) ON DELETE CASCADE,
  scope_digest TEXT NOT NULL CHECK (scope_digest = '' OR length(scope_digest) = 64),
  operations_json TEXT NOT NULL,
  consented_at_ms INTEGER NOT NULL CHECK (consented_at_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (workspace_id, viewer_user_id, publication_id)
) STRICT`;
const SETTINGS_SQL = `CREATE TABLE ${SETTINGS} (
  workspace_id TEXT PRIMARY KEY REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  members_can_share INTEGER NOT NULL CHECK (members_can_share IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991)
) STRICT`;

/** Runs after the audience rebuild, which would drop references to it, and before the owner rebuild, which names them. */
export function initializeMemberAppSchema(db: SqliteDb): void {
  initializeMarkedTable(db, "member-apps-v1", MEMBER_APPS, MEMBER_APPS_SQL, "Member app");
  initializeMarkedTable(db, "member-app-consents-v1", CONSENTS, CONSENTS_SQL, "Member app consent");
  initializeMarkedTable(db, "member-app-settings-v1", SETTINGS, SETTINGS_SQL, "Member app setting");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_relay_member_app_slots
    ON ${MEMBER_APPS}(workspace_id, publisher_user_id, slug);
  CREATE INDEX IF NOT EXISTS idx_sync_relay_app_viewer_consents_publication
    ON ${CONSENTS}(publication_id)`);
}

const V1_MARKER = "workspace-group-rules-v1";
const GROUP_RULES_MARKER = "workspace-group-rules-v2";
const GROUP_RULES = "sync_relay_group_rules";
const groupRulesSql = (changedBy: string) => `CREATE TABLE ${GROUP_RULES} (
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  channel_wire_id TEXT NOT NULL CHECK (length(channel_wire_id) BETWEEN 1 AND 256),
  rule_text TEXT,
  created_rule_text TEXT,
  changed_by_user_id ${changedBy},
  changed_at_ms INTEGER NOT NULL CHECK (changed_at_ms >= 0),
  PRIMARY KEY (workspace_id, channel_wire_id)
) STRICT`;
const V1_SQL = groupRulesSql("TEXT NOT NULL");
const GROUP_RULES_SQL = groupRulesSql("TEXT");

export function initializeGroupRuleSchema(db: SqliteDb): void {
  const assert = (expected: string) => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(GROUP_RULES);
    if (typeof row?.sql !== "string" || normalize(row.sql) !== normalize(expected)) {
      throw new Error("group rule schema is missing or damaged");
    }
  };
  const marked = (marker: string) =>
    db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(marker) !==
    undefined;
  if (marked(GROUP_RULES_MARKER)) return assert(GROUP_RULES_SQL);
  if (marked(V1_MARKER)) {
    assert(V1_SQL);
    db.exec(`ALTER TABLE ${GROUP_RULES} RENAME TO ${GROUP_RULES}_v1;
      ${GROUP_RULES_SQL};
      INSERT INTO ${GROUP_RULES} SELECT * FROM ${GROUP_RULES}_v1;
      DROP TABLE ${GROUP_RULES}_v1;`);
  } else if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(GROUP_RULES)) {
    throw new Error("unmarked group rule schema already exists");
  } else {
    db.exec(GROUP_RULES_SQL);
  }
  assert(GROUP_RULES_SQL);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    GROUP_RULES_MARKER,
    Date.now(),
  );
}

export function initializeAccessRuleSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_access_rules (
      workspace_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      rule_text TEXT,
      from_seq INTEGER NOT NULL,
      to_seq INTEGER,
      PRIMARY KEY (workspace_id, folder, from_seq),
      FOREIGN KEY (workspace_id) REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_sync_relay_access_rules_open
      ON sync_relay_access_rules(workspace_id, folder) WHERE to_seq IS NULL;
    CREATE TABLE IF NOT EXISTS sync_relay_folder_rules (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      rule_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      rule_text TEXT,
      changed_by_user_id TEXT,
      changed_at_ms INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, rule_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_folder_rule_bindings (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      rule_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      PRIMARY KEY (workspace_id, rule_id, folder)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_sync_relay_folder_rule_bindings_folder
      ON sync_relay_folder_rule_bindings(workspace_id, folder);
    -- Rule rows and spans outlive the change that made them, so the workspace pays for them.
    CREATE TRIGGER IF NOT EXISTS sync_relay_access_rules_usage_insert
      AFTER INSERT ON sync_relay_access_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        + length(CAST(NEW.folder AS BLOB)) + COALESCE(length(CAST(NEW.rule_text AS BLOB)), 0)
      WHERE workspace_id = NEW.workspace_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_relay_access_rules_usage_delete
      AFTER DELETE ON sync_relay_access_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        - length(CAST(OLD.folder AS BLOB)) - COALESCE(length(CAST(OLD.rule_text AS BLOB)), 0)
      WHERE workspace_id = OLD.workspace_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_relay_folder_rules_usage_insert
      AFTER INSERT ON sync_relay_folder_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        + COALESCE(length(CAST(NEW.rule_text AS BLOB)), 0)
      WHERE workspace_id = NEW.workspace_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_relay_folder_rules_usage_update
      AFTER UPDATE OF rule_text ON sync_relay_folder_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        + COALESCE(length(CAST(NEW.rule_text AS BLOB)), 0) - COALESCE(length(CAST(OLD.rule_text AS BLOB)), 0)
      WHERE workspace_id = NEW.workspace_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_relay_folder_rules_usage_delete
      AFTER DELETE ON sync_relay_folder_rules BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes
        - COALESCE(length(CAST(OLD.rule_text AS BLOB)), 0)
      WHERE workspace_id = OLD.workspace_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_relay_folder_rule_bindings_usage_insert
      AFTER INSERT ON sync_relay_folder_rule_bindings BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes + length(CAST(NEW.folder AS BLOB))
      WHERE workspace_id = NEW.workspace_id; END;
    CREATE TRIGGER IF NOT EXISTS sync_relay_folder_rule_bindings_usage_delete
      AFTER DELETE ON sync_relay_folder_rule_bindings BEGIN
      UPDATE sync_relay_workspace_usage SET usage_bytes = usage_bytes - length(CAST(OLD.folder AS BLOB))
      WHERE workspace_id = OLD.workspace_id; END;
  `);
}
