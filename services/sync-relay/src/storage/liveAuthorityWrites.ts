import type { SqliteDb } from "./types";

/**
 * Every table a live connection's standing check reads: the owner, named,
 * member, link and agent paths of `resolveCurrentLiveDocumentBinding`,
 * which calls `authorizeNamedLiveEditShareGrant`. A write to one may change
 * a live connection's authority. New log rows cannot: a check reads only the
 * log row its document's baseline already names.
 */
export const LIVE_AUTHORITY_TABLES = [
  "sync_relay_workspaces",
  "sync_relay_shares",
  "sync_relay_share_grants",
  "sync_relay_workspace_memberships",
  "sync_relay_workspace_members",
  "sync_relay_access_rules",
  "sync_relay_group_rules",
  "sync_relay_account_emails",
  "sync_relay_retired_rule_emails",
  "sync_relay_link_sessions",
  "sync_relay_link_principals",
  "sync_relay_link_credentials",
  "sync_relay_agent_connections",
  "sync_relay_agent_tokens",
  "sync_relay_session_host_control",
  "sync_relay_service_host_enrollments",
  "sync_relay_service_activations",
  "sync_relay_live_documents",
  "sync_relay_live_document_baseline_ranges",
  "sync_relay_live_document_ordinary_bases",
  "sync_relay_live_delivery_owners",
  "sync_relay_object_moments",
  "sync_relay_blobs",
  "sync_relay_log",
  "sync_relay_folder_rules",
  "sync_relay_folder_rule_bindings",
  // A new list folder leaves its files out of a share of the canvas.
  "sync_relay_canvas_list_folders",
  // A canvas layout is never a live page.
  "sync_relay_layout_revisions",
  // A list a canvas share includes is shared while its definition stays where it was.
  "sync_relay_canvas_share_collections",
  "sync_relay_current_files",
] as const;

const WRITES = "sync_relay_live_authority_writes";

/** This connection's count of writes to those tables. Each write transaction compares it. */
export const LIVE_AUTHORITY_WRITE_COUNT = `(SELECT count FROM temp.${WRITES})`;

/**
 * The tables a waiting open's check (`namedDesktopLive.ts`) reads that can
 * narrow it, the Share or Workspace a row names, and the columns an update
 * must touch. The check's other tables cannot narrow a waiting open alone.
 */
const READINESS_WRITES: ReadonlyArray<readonly [table: string, key: string, columns?: string]> = [
  [
    "sync_relay_shares",
    "SELECT 'share', $.share_id",
    "share_id, workspace_id, granter_user_id, selector_json",
  ],
  ["sync_relay_share_grants", "SELECT 'share', $.share_id"],
  ["sync_relay_workspace_memberships", "SELECT 'share', $.share_id"],
  ["sync_relay_workspace_members", "SELECT 'workspace', $.workspace_id"],
  ["sync_relay_access_rules", "SELECT 'workspace', $.workspace_id"],
  ["sync_relay_canvas_list_folders", "SELECT 'workspace', $.workspace_id"],
  ["sync_relay_canvas_share_collections", "SELECT 'share', $.share_id"],
  // A list's definition leaving ends the list.
  [
    "sync_relay_object_moments",
    "SELECT 'share', share_id FROM sync_relay_canvas_share_collections WHERE object_id = $.object_id",
  ],
  ["sync_relay_workspaces", "SELECT 'workspace', $.workspace_id", "workspace_id, owner_user_id"],
  // A rule's person entries match the verified email.
  [
    "sync_relay_account_emails",
    "SELECT 'share', share_id FROM sync_relay_share_grants WHERE principal_user_id = $.user_id AND status = 'active'",
  ],
];
const READINESS = "sync_relay_readiness_writes";

/** Temp triggers count every such write made on this connection, so a write classed as changing no live authority is checked. */
export function watchLiveAuthorityWrites(db: SqliteDb): void {
  db.exec(`CREATE TEMP TABLE ${WRITES} (count INTEGER NOT NULL)`);
  db.exec(`INSERT INTO temp.${WRITES} (count) VALUES (0)`);
  for (const table of LIVE_AUTHORITY_TABLES) {
    for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
      if (table === "sync_relay_log" && event === "INSERT") continue;
      db.exec(`CREATE TEMP TRIGGER ${WRITES}_${table}_${event.toLowerCase()} AFTER ${event} ON ${table}
        BEGIN UPDATE ${WRITES} SET count = count + 1; END`);
    }
  }
  // No constraints: a trigger takes the conflict policy of the write that
  // fired it, so a conflict here could fail that write. Waking dedupes keys.
  db.exec(`CREATE TEMP TABLE ${READINESS} (kind TEXT, id TEXT)`);
  for (const [table, key, columns] of READINESS_WRITES) {
    const add = (row: string) => `INSERT INTO ${READINESS} ${key.replaceAll("$.", `${row}.`)};`;
    const trigger = `CREATE TEMP TRIGGER ${READINESS}_${table}`;
    db.exec(`${trigger}_insert AFTER INSERT ON ${table} BEGIN ${add("NEW")} END;
      ${trigger}_update AFTER UPDATE ${columns ? `OF ${columns} ` : ""}ON ${table} BEGIN ${add("OLD")} ${add("NEW")} END;
      ${trigger}_delete AFTER DELETE ON ${table} BEGIN ${add("OLD")} END`);
  }
  // Every reader of a Workspace's log waits for its next row, once per transaction.
  db.exec(`CREATE TEMP TRIGGER sync_relay_log_appended AFTER INSERT ON sync_relay_log
    WHEN NOT EXISTS (SELECT 1 FROM ${READINESS} WHERE kind = 'log' AND id = NEW.workspace_id)
    BEGIN INSERT INTO ${READINESS} VALUES ('log', NEW.workspace_id); END`);
}

/**
 * Takes, inside the transaction so a rollback keeps none, the Shares and
 * Workspaces whose access it wrote to and the Workspaces whose log it grew.
 */
export function drainCommitWakes(db: SqliteDb): {
  readiness: Array<{ shareId: string } | { workspaceId: string }>;
  logs: string[];
} {
  const readiness: Array<{ shareId: string } | { workspaceId: string }> = [];
  const logs: string[] = [];
  for (const row of db.prepare(`DELETE FROM temp.${READINESS} RETURNING kind, id`).all()) {
    const id = String(row.id);
    if (row.kind === "log") logs.push(id);
    else readiness.push(row.kind === "share" ? { shareId: id } : { workspaceId: id });
  }
  return { readiness, logs };
}
