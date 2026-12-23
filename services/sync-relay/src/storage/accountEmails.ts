import type { SqliteDb } from "./types";

// What the relay learned of each account's verified email, and the deleted
// accounts' addresses, for access rules' person entries. Rules were removed
// with workspace membership (ADR 0023). The tables stay until a later
// migration drops them. Nothing writes them now except account deletion,
// which still clears a deleted account's own row.
export function initializeAccountEmails(db: SqliteDb): void {
  db.exec(`CREATE TABLE IF NOT EXISTS sync_relay_account_emails (
    user_id TEXT PRIMARY KEY, verified_email TEXT, refreshed_at_ms INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sync_relay_retired_rule_emails (email_sha256 TEXT PRIMARY KEY) STRICT`);
}
