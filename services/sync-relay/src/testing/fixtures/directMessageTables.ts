// The relay's Direct message tables, as relays that ran Direct messages created them before they were removed.
// Frozen copies of the CREATE statements behind each migration marker, so tests can build an old relay.
// Never edit them: a relay that ran them keeps exactly these tables.

/** direct-messages-v1. */
export const DIRECT_MESSAGES_V1 = [
  `CREATE TABLE sync_relay_direct_conversations (
  conversation_id TEXT PRIMARY KEY CHECK (length(conversation_id) BETWEEN 1 AND 128),
  people_key TEXT NOT NULL UNIQUE CHECK (json_valid(people_key) AND json_type(people_key) = 'array' AND json_array_length(people_key) = 2),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
) STRICT`,
  `CREATE TABLE sync_relay_direct_people (
  conversation_id TEXT NOT NULL REFERENCES sync_relay_direct_conversations(conversation_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  read_seq INTEGER NOT NULL DEFAULT 0 CHECK (read_seq >= 0),
  PRIMARY KEY (conversation_id, user_id)
) STRICT, WITHOUT ROWID`,
  `CREATE INDEX idx_sync_relay_direct_people_account ON sync_relay_direct_people(user_id)`,
  `CREATE TABLE sync_relay_direct_messages (
  conversation_id TEXT NOT NULL REFERENCES sync_relay_direct_conversations(conversation_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  message_id TEXT NOT NULL CHECK (length(message_id) BETWEEN 1 AND 128),
  author_user_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  PRIMARY KEY (conversation_id, seq),
  UNIQUE (conversation_id, message_id)
) STRICT`,
  `CREATE INDEX idx_sync_relay_direct_messages_author ON sync_relay_direct_messages(author_user_id, created_at_ms)`,
  `CREATE INDEX idx_sync_relay_direct_messages_started ON sync_relay_direct_messages(author_user_id, created_at_ms) WHERE seq = 1`,
  `CREATE TABLE sync_relay_direct_blocks (
  blocker_user_id TEXT NOT NULL,
  blocked_user_id TEXT NOT NULL CHECK (blocked_user_id <> blocker_user_id),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  PRIMARY KEY (blocker_user_id, blocked_user_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE sync_relay_direct_revisions (
  user_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE sync_relay_direct_usage (
  user_id TEXT PRIMARY KEY,
  stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0)
) STRICT, WITHOUT ROWID`,
] as const;

/** direct-messages-v2. */
export const DIRECT_MESSAGES_V2 = [
  `CREATE TABLE sync_relay_direct_attachments (
  attachment_id TEXT PRIMARY KEY CHECK (length(attachment_id) BETWEEN 1 AND 128),
  uploader_user_id TEXT NOT NULL,
  conversation_id TEXT,
  message_seq INTEGER,
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL CHECK (length(mime_type) BETWEEN 3 AND 127),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 10485760),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  previewable INTEGER NOT NULL CHECK (previewable IN (0, 1)),
  content BLOB NOT NULL CHECK (length(content) = byte_length),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms INTEGER CHECK (expires_at_ms IS NULL OR expires_at_ms >= 0),
  CHECK (
    (conversation_id IS NULL AND message_seq IS NULL AND expires_at_ms IS NOT NULL)
    OR
    (conversation_id IS NOT NULL AND message_seq IS NOT NULL AND message_seq >= 1 AND expires_at_ms IS NULL)
  ),
  FOREIGN KEY (conversation_id, message_seq)
    REFERENCES sync_relay_direct_messages(conversation_id, seq) ON DELETE CASCADE
) STRICT`,
  `CREATE INDEX idx_sync_relay_direct_attachments_message ON sync_relay_direct_attachments(conversation_id, message_seq, position) WHERE conversation_id IS NOT NULL`,
  `CREATE INDEX idx_sync_relay_direct_attachments_staged_uploader ON sync_relay_direct_attachments(uploader_user_id, created_at_ms) WHERE conversation_id IS NULL`,
  `CREATE INDEX idx_sync_relay_direct_attachments_staged_expiry ON sync_relay_direct_attachments(expires_at_ms) WHERE conversation_id IS NULL`,
  `CREATE TABLE sync_relay_direct_attachment_usage (user_id TEXT PRIMARY KEY, stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0)) STRICT, WITHOUT ROWID`,
  `CREATE TABLE sync_relay_direct_message_attachment_receipts (
  conversation_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL CHECK (message_seq >= 1),
  attachment_ids_json TEXT NOT NULL CHECK (json_valid(attachment_ids_json) AND json_type(attachment_ids_json) = 'array'),
  PRIMARY KEY (conversation_id, message_seq),
  FOREIGN KEY (conversation_id, message_seq) REFERENCES sync_relay_direct_messages(conversation_id, seq) ON DELETE CASCADE
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE sync_relay_direct_upload_events (
  event_id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT`,
  `CREATE INDEX idx_sync_relay_direct_upload_events_user ON sync_relay_direct_upload_events(user_id, created_at_ms)`,
] as const;

/** push-direct-deliveries-v1. */
export const DIRECT_PUSH_DELIVERIES_V1 = [
  `CREATE TABLE sync_relay_direct_push_deliveries (
    delivery_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES sync_relay_direct_conversations(conversation_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    message_id TEXT NOT NULL,
    account_user_id TEXT NOT NULL,
    generation INTEGER NOT NULL REFERENCES sync_relay_push_subscriptions(generation) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('pending','sent','dropped')),
    attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 5),
    created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
    available_at_ms INTEGER NOT NULL, last_attempt_at_ms INTEGER,
    lease_token TEXT, lease_until_ms INTEGER,
    sender_key TEXT NOT NULL DEFAULT '',
    UNIQUE (conversation_id, message_id, generation)
  ) STRICT`,
  `CREATE INDEX idx_direct_push_deliveries_due ON sync_relay_direct_push_deliveries(state, available_at_ms)`,
  `CREATE INDEX idx_direct_push_deliveries_recipient ON sync_relay_direct_push_deliveries(account_user_id, state, last_attempt_at_ms)`,
] as const;

export const DIRECT_MESSAGE_MARKERS = [
  "direct-messages-v1",
  "direct-messages-v2",
  "push-direct-deliveries-v1",
] as const;

/** Every table the markers above created. */
export const DIRECT_MESSAGE_TABLES = [
  "sync_relay_direct_conversations",
  "sync_relay_direct_people",
  "sync_relay_direct_messages",
  "sync_relay_direct_blocks",
  "sync_relay_direct_revisions",
  "sync_relay_direct_usage",
  "sync_relay_direct_attachments",
  "sync_relay_direct_attachment_usage",
  "sync_relay_direct_message_attachment_receipts",
  "sync_relay_direct_upload_events",
  "sync_relay_direct_push_deliveries",
] as const;
