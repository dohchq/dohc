CREATE TABLE engine_migrations (
    ordinal          INTEGER NOT NULL UNIQUE,
    id               TEXT    NOT NULL PRIMARY KEY,
    checksum         TEXT    NOT NULL,
    engine_build     TEXT    NOT NULL,
    protocol_version INTEGER NOT NULL,
    transactional    INTEGER NOT NULL,
    started_at       INTEGER NOT NULL,
    completed_at     INTEGER,
    integrity_ok     INTEGER
) STRICT;
CREATE TABLE engine_ownership (
    rowid_guard   INTEGER NOT NULL PRIMARY KEY CHECK (rowid_guard = 1),
    engine_uuid   TEXT    NOT NULL,
    created_at_ms INTEGER NOT NULL,
    engine_build  TEXT    NOT NULL,
    schema_version INTEGER NOT NULL
, store_role TEXT NOT NULL DEFAULT 'owner' CHECK (store_role IN ('owner','passive'))) STRICT;
CREATE TABLE engine_requests (
    request_id   TEXT    NOT NULL PRIMARY KEY,
    payload_hash TEXT    NOT NULL,
    result_seq   INTEGER NOT NULL,
    committed_at INTEGER NOT NULL,
    kind         TEXT
, publication_outcome TEXT
    CHECK (publication_outcome IN ('applied', 'skipped', 'conflict', 'superseded'))) STRICT;
CREATE TABLE versioned_workspaces (
    workspace_id    TEXT NOT NULL PRIMARY KEY,
    main_version_id TEXT NOT NULL
) STRICT;
CREATE TABLE versions (
    workspace_id    TEXT    NOT NULL,
    version_id      TEXT    NOT NULL,
    kind            TEXT    NOT NULL,
    name            TEXT    NOT NULL,
    created_at_ms   INTEGER NOT NULL,
    fork_version_id TEXT,
    fork_moment_id  TEXT, archived_at_ms INTEGER,
    PRIMARY KEY (workspace_id, version_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE active_versions (
    workspace_id TEXT NOT NULL PRIMARY KEY,
    version_id   TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE file_objects (
    workspace_id  TEXT    NOT NULL,
    object_id     TEXT    NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, object_id),
    UNIQUE (object_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE blobs (
    sha256      TEXT    NOT NULL PRIMARY KEY,
    byte_length INTEGER NOT NULL,
    text        TEXT    NOT NULL
) STRICT;
CREATE TABLE binary_blobs (
    sha256      TEXT NOT NULL PRIMARY KEY,
    byte_length INTEGER NOT NULL,
    bytes       BLOB NOT NULL
) STRICT;
CREATE TABLE path_aliases (
    workspace_id TEXT NOT NULL,
    version_id   TEXT NOT NULL,
    path         TEXT NOT NULL,
    object_id    TEXT NOT NULL,
    PRIMARY KEY (workspace_id, version_id, path),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id) REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE secret_files (
    workspace_id     TEXT    NOT NULL,
    version_id       TEXT    NOT NULL,
    path             TEXT    NOT NULL,
    iv_base64        TEXT    NOT NULL,
    auth_tag_base64  TEXT    NOT NULL,
    ciphertext_base64 TEXT   NOT NULL,
    byte_length      INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL,
    latest_moment_id TEXT    NOT NULL,
    PRIMARY KEY (workspace_id, version_id, path),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE secret_fork_bases (
    workspace_id      TEXT    NOT NULL,
    version_id        TEXT    NOT NULL,
    path              TEXT    NOT NULL,
    iv_base64         TEXT    NOT NULL,
    auth_tag_base64   TEXT    NOT NULL,
    ciphertext_base64 TEXT    NOT NULL,
    byte_length       INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, version_id, path),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE secret_moments (
    workspace_id            TEXT    NOT NULL,
    moment_order            INTEGER NOT NULL,
    moment_id               TEXT    NOT NULL,
    version_id              TEXT    NOT NULL,
    path                    TEXT    NOT NULL,
    recorded_at_ms          INTEGER NOT NULL,
    operation               TEXT    NOT NULL,
    metadata_origin         TEXT    NOT NULL,
    metadata_summary        TEXT,
    metadata_correlation_id TEXT,
    after_present           INTEGER NOT NULL,
    after_iv_base64         TEXT,
    after_auth_tag_base64   TEXT,
    after_ciphertext_base64 TEXT,
    after_byte_length       INTEGER,
    capture_owned INTEGER NOT NULL DEFAULT 0,
    source_origin_id TEXT,
    source_origin_seq INTEGER,
    PRIMARY KEY (workspace_id, moment_id),
    UNIQUE (workspace_id, moment_order),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_secret_moments_version_order
    ON secret_moments(workspace_id, version_id, moment_order);
CREATE INDEX idx_secret_moments_path_order
    ON secret_moments(workspace_id, version_id, path, moment_order);
CREATE TABLE chat_channels (
    workspace_id  TEXT    NOT NULL,
    channel_id    TEXT    NOT NULL,
    name          TEXT    NOT NULL,
    slug          TEXT    NOT NULL,
    kind          TEXT    NOT NULL CHECK (kind IN ('channel', 'dm', 'agent')),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'posts'
    CHECK (type IN ('posts', 'chat', 'both')), purpose TEXT NOT NULL DEFAULT '', folder_path TEXT, agent_id TEXT,
    PRIMARY KEY (workspace_id, channel_id)
) STRICT;
CREATE UNIQUE INDEX idx_chat_channels_slug ON chat_channels(workspace_id, slug);
CREATE TABLE chat_thread_read_state (
    workspace_id       TEXT    NOT NULL,
    thread_id          TEXT    NOT NULL,
    last_read_sequence INTEGER NOT NULL,
    revision           INTEGER NOT NULL,
    updated_at_ms      INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, thread_id)
) STRICT;
CREATE TABLE chat_channel_wire_ids (
    workspace_id TEXT NOT NULL,
    wire_id      TEXT NOT NULL,
    channel_id   TEXT NOT NULL,
    PRIMARY KEY (workspace_id, wire_id)
) STRICT;
CREATE INDEX idx_chat_channel_wire_ids_channel
    ON chat_channel_wire_ids(workspace_id, channel_id);
CREATE TABLE chat_channel_placeholders (
    workspace_id TEXT NOT NULL,
    channel_id   TEXT NOT NULL,
    wire_id      TEXT NOT NULL,
    PRIMARY KEY (workspace_id, channel_id),
    UNIQUE (workspace_id, wire_id)
) STRICT;
CREATE TABLE chat_threads (
    workspace_id     TEXT    NOT NULL,
    thread_id        TEXT    NOT NULL,
    title            TEXT    NOT NULL,
    created_at_ms    INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL,
    linked_object_id TEXT,
    linked_path_hint TEXT,
    linked_at_ms     INTEGER,
    channel_id       TEXT, lane TEXT NOT NULL DEFAULT 'posts'
    CHECK (lane IN ('posts', 'chat')),
    PRIMARY KEY (workspace_id, thread_id)
) STRICT;
CREATE INDEX idx_chat_threads_workspace_created
    ON chat_threads(workspace_id, created_at_ms, thread_id);
CREATE INDEX idx_chat_threads_linked_file
    ON chat_threads(workspace_id, linked_object_id, created_at_ms, thread_id);
CREATE INDEX idx_chat_threads_channel
    ON chat_threads(workspace_id, channel_id, updated_at_ms, thread_id);
CREATE TABLE chat_decisions (
    workspace_id           TEXT    NOT NULL,
    thread_id              TEXT    NOT NULL,
    message_id             TEXT    NOT NULL,
    state                  TEXT    NOT NULL CHECK (state IN ('open', 'resolved')),
    resolved_by_message_id TEXT,
    at_ms                  INTEGER NOT NULL,
    origin_id              TEXT    NOT NULL,
    origin_seq             INTEGER NOT NULL, options_json TEXT, chosen_option TEXT, option_details_json TEXT,
    PRIMARY KEY (workspace_id, message_id)
) STRICT;
CREATE INDEX idx_chat_decisions_thread_state
    ON chat_decisions(workspace_id, thread_id, state, message_id);
CREATE TABLE chat_attachments (
    workspace_id       TEXT    NOT NULL,
    attachment_id      TEXT    NOT NULL,
    thread_id          TEXT    NOT NULL,
    message_id         TEXT    NOT NULL,
    target_kind        TEXT    NOT NULL CHECK (target_kind = 'file'),
    object_id          TEXT,
    path_hint          TEXT,
    heading_text       TEXT,
    heading_anchor     TEXT,
    heading_occurrence INTEGER,
    created_at_ms      INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, attachment_id)
) STRICT;
CREATE INDEX idx_chat_attachments_thread_message
    ON chat_attachments(workspace_id, thread_id, message_id, created_at_ms, attachment_id);
CREATE INDEX idx_chat_attachments_file_object
    ON chat_attachments(workspace_id, object_id, created_at_ms DESC, attachment_id DESC);
CREATE INDEX idx_chat_attachments_file_path
    ON chat_attachments(workspace_id, path_hint, created_at_ms DESC, attachment_id DESC);
CREATE TABLE chat_pending_message_parents (
    workspace_id      TEXT NOT NULL,
    child_message_id  TEXT NOT NULL,
    thread_id         TEXT NOT NULL,
    parent_message_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, child_message_id)
) STRICT;
CREATE INDEX idx_chat_pending_message_parents_parent
    ON chat_pending_message_parents(workspace_id, thread_id, parent_message_id);
CREATE TABLE chat_follows (
    workspace_id  TEXT    NOT NULL,
    owner_user_id TEXT    NOT NULL,
    target_kind   TEXT    NOT NULL CHECK (target_kind IN ('person', 'agent', 'channel', 'thread')),
    target_id     TEXT    NOT NULL,
    state         TEXT    NOT NULL CHECK (state IN ('following', 'unfollowed')),
    updated_at_ms INTEGER NOT NULL,
    origin_id     TEXT    NOT NULL,
    origin_seq    INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, owner_user_id, target_kind, target_id)
) STRICT;
CREATE INDEX idx_chat_follows_active
    ON chat_follows(workspace_id, owner_user_id, state, target_kind, target_id);
CREATE TABLE chat_feed_read_state (
    workspace_id            TEXT    NOT NULL,
    owner_user_id           TEXT    NOT NULL,
    last_seen_created_at_ms INTEGER NOT NULL,
    last_seen_message_id    TEXT    NOT NULL,
    updated_at_ms           INTEGER NOT NULL,
    origin_id               TEXT    NOT NULL,
    origin_seq              INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, owner_user_id)
) STRICT;
CREATE TABLE chat_bookmarks (
    workspace_id     TEXT    NOT NULL,
    bookmark_id      TEXT    NOT NULL,
    owner_user_id    TEXT    NOT NULL,
    target_kind      TEXT    NOT NULL CHECK (target_kind IN ('message', 'thread')),
    target_id        TEXT    NOT NULL,
    thread_id        TEXT    NOT NULL,
    message_id       TEXT,
    mode             TEXT    NOT NULL CHECK (mode IN ('live', 'snapshot')),
    destination_path TEXT    NOT NULL,
    state            TEXT    NOT NULL CHECK (state IN ('active', 'archived')),
    created_at_ms    INTEGER NOT NULL,
    updated_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, bookmark_id),
    UNIQUE (workspace_id, owner_user_id, target_kind, target_id)
) STRICT;
CREATE INDEX idx_chat_bookmarks_owner_state
    ON chat_bookmarks(workspace_id, owner_user_id, state, updated_at_ms DESC, bookmark_id);
CREATE INDEX idx_chat_bookmarks_live_thread
    ON chat_bookmarks(workspace_id, thread_id, mode, state);
CREATE TABLE chat_bookmark_outbox (
    workspace_id         TEXT    NOT NULL,
    bookmark_id          TEXT    NOT NULL,
    generation           INTEGER NOT NULL,
    projected_generation INTEGER NOT NULL DEFAULT 0,
    projection_state     TEXT    NOT NULL CHECK (projection_state IN ('pending', 'ready', 'failed', 'stale')),
    last_projected_at_ms INTEGER,
    projection_object_id TEXT,
    failure_reason       TEXT,
    updated_at_ms        INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, bookmark_id)
) STRICT;
CREATE INDEX idx_chat_bookmark_outbox_pending
    ON chat_bookmark_outbox(workspace_id, projection_state, updated_at_ms, bookmark_id);
CREATE TABLE agent_run_records (
    workspace_id        TEXT    NOT NULL,
    run_id              TEXT    NOT NULL,
    thread_id           TEXT    NOT NULL,
    trigger_message_id  TEXT    NOT NULL,
    command             TEXT    NOT NULL,
    started_at_ms       INTEGER NOT NULL,
    ended_at_ms         INTEGER,
    exit_code           INTEGER,
    failure_reason      TEXT,
    log_path            TEXT,
    failure_handled INTEGER NOT NULL DEFAULT 0, agent_id TEXT NOT NULL DEFAULT 'default',
    PRIMARY KEY (workspace_id, run_id)
) STRICT;
CREATE INDEX idx_agent_run_records_thread_started
    ON agent_run_records(workspace_id, thread_id, started_at_ms);
CREATE UNIQUE INDEX idx_agent_run_records_run_id ON agent_run_records(run_id);
CREATE TABLE run_message_links (
    workspace_id TEXT NOT NULL,
    message_id   TEXT NOT NULL,
    run_id       TEXT NOT NULL,
    PRIMARY KEY (workspace_id, message_id)
) STRICT;
CREATE INDEX idx_run_message_links_run
    ON run_message_links(workspace_id, run_id, message_id);
CREATE TABLE chat_dispatch_pause (
    workspace_id  TEXT    NOT NULL,
    thread_id     TEXT    NOT NULL,
    paused        INTEGER NOT NULL,
    reason        TEXT,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, thread_id)
) STRICT;
CREATE VIRTUAL TABLE engine_search_files_fts USING fts5(
    workspace_id UNINDEXED,
    version_id UNINDEXED,
    object_id UNINDEXED,
    path UNINDEXED,
    text,
    tokenize='trigram'
);
CREATE VIRTUAL TABLE engine_search_chat_messages_fts USING fts5(
    workspace_id UNINDEXED,
    thread_id UNINDEXED,
    message_id UNINDEXED,
    text,
    tokenize='trigram'
);
CREATE TABLE engine_search_index_state (
    workspace_id         TEXT    NOT NULL,
    version_id           TEXT    NOT NULL,
    indexed_at_ms        INTEGER NOT NULL,
    file_policy_degraded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, version_id)
) STRICT;
CREATE TABLE sync_identity (
    workspace_id       TEXT    NOT NULL PRIMARY KEY,
    origin_id          TEXT    NOT NULL,
    replication_epoch  TEXT    NOT NULL,
    stream_identity    TEXT    NOT NULL,
    created_at_ms      INTEGER NOT NULL
, claim_state TEXT CHECK (claim_state IN ('pending','workspace-unavailable','epoch-superseded','identity-not-recognized','identity-required','stream-identity-mismatch')), claim_account_id TEXT, ordinary_pull_token TEXT
    CHECK (ordinary_pull_token IS NULL OR length(ordinary_pull_token) > 0)) STRICT;
CREATE TABLE replication_log (
    workspace_id   TEXT    NOT NULL,
    origin_id      TEXT    NOT NULL,
    origin_seq     INTEGER NOT NULL CHECK (origin_seq >= 0),
    op_kind        TEXT    NOT NULL,
    payload_json   TEXT    NOT NULL,
    recorded_at_ms INTEGER NOT NULL,
    imported       INTEGER NOT NULL CHECK (imported IN (0, 1)),
    apply_disposition TEXT NOT NULL DEFAULT 'applied'
      CHECK (apply_disposition IN ('applied', 'refused')),
    PRIMARY KEY (workspace_id, origin_id, origin_seq)
) STRICT;
CREATE INDEX idx_replication_log_order
    ON replication_log(workspace_id, recorded_at_ms, origin_id, origin_seq);
CREATE TABLE replication_refused_moment_blobs (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    role TEXT NOT NULL CHECK (role IN ('payload-before', 'payload-after', 'before')),
    text_sha256 TEXT REFERENCES blobs(sha256) ON DELETE RESTRICT,
    binary_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY (workspace_id, origin_id, origin_seq, role),
    CHECK ((text_sha256 IS NOT NULL) != (binary_sha256 IS NOT NULL)),
    FOREIGN KEY (workspace_id, origin_id, origin_seq)
      REFERENCES replication_log(workspace_id, origin_id, origin_seq) ON DELETE RESTRICT
) STRICT;
CREATE INDEX replication_refused_moment_text_blobs
    ON replication_refused_moment_blobs(text_sha256) WHERE text_sha256 IS NOT NULL;
CREATE INDEX replication_refused_moment_binary_blobs
    ON replication_refused_moment_blobs(binary_sha256) WHERE binary_sha256 IS NOT NULL;
CREATE TABLE replication_refused_ydoc_blobs (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    update_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT, reason TEXT, relay_seq INTEGER
    CHECK (relay_seq IS NULL OR relay_seq >= 0), replication_epoch TEXT, stream_identity TEXT, replayed INTEGER NOT NULL DEFAULT 0
    CHECK (replayed IN (0, 1)), counted INTEGER NOT NULL DEFAULT 0
    CHECK (counted IN (0, 1)),
    PRIMARY KEY (workspace_id, origin_id, origin_seq),
    FOREIGN KEY (workspace_id, origin_id, origin_seq)
      REFERENCES replication_log(workspace_id, origin_id, origin_seq) ON DELETE RESTRICT
) STRICT;
CREATE INDEX replication_refused_ydoc_binary_blobs
    ON replication_refused_ydoc_blobs(update_sha256);
CREATE TABLE replication_peers (
    workspace_id TEXT    NOT NULL,
    origin_id    TEXT    NOT NULL,
    acked_seq    INTEGER NOT NULL CHECK (acked_seq >= -1),
    retry_origin_seq INTEGER
    CHECK (retry_origin_seq IS NULL OR retry_origin_seq >= 0),
    retry_count INTEGER NOT NULL DEFAULT 0
    CHECK (retry_count >= 0),
    PRIMARY KEY (workspace_id, origin_id)
) STRICT;
CREATE TABLE sync_relay_cursors (
    workspace_id       TEXT NOT NULL PRIMARY KEY,
    cursor             TEXT NOT NULL,
    replication_epoch  TEXT NOT NULL,
    stream_identity    TEXT NOT NULL
, bootstrap_complete INTEGER NOT NULL DEFAULT 1 CHECK (bootstrap_complete IN (0, 1))) STRICT;
CREATE TABLE sync_relay_push_state (
    workspace_id TEXT    NOT NULL,
    origin_id    TEXT    NOT NULL,
    pushed_seq   INTEGER NOT NULL CHECK (pushed_seq >= -1),
    PRIMARY KEY (workspace_id, origin_id)
) STRICT;
CREATE TABLE shared_channel_cursors (
    workspace_id TEXT NOT NULL,
    share_id     TEXT NOT NULL,
    cursor       TEXT NOT NULL,
    PRIMARY KEY (workspace_id, share_id)
) STRICT;
CREATE TABLE shared_channel_peers (
    workspace_id       TEXT    NOT NULL,
    share_id           TEXT    NOT NULL,
    origin_id          TEXT    NOT NULL,
    applied_origin_seq INTEGER NOT NULL CHECK (applied_origin_seq >= -1),
    dense_seq          INTEGER NOT NULL CHECK (dense_seq >= -1),
    PRIMARY KEY (workspace_id, share_id, origin_id)
) STRICT;
CREATE TABLE shared_channel_push_state (
    workspace_id TEXT    NOT NULL,
    share_id     TEXT    NOT NULL,
    pushed_seq   INTEGER NOT NULL CHECK (pushed_seq >= -1),
    dense_seq INTEGER
    CHECK (dense_seq IS NULL OR dense_seq >= -1), unanswered_after INTEGER CHECK (unanswered_after IS NULL OR unanswered_after >= -1), unanswered_through INTEGER CHECK (unanswered_through IS NULL OR (unanswered_after IS NOT NULL AND unanswered_through > unanswered_after AND unanswered_through <= pushed_seq)), unanswered_dense INTEGER CHECK ((unanswered_after IS NULL) = (unanswered_through IS NULL) AND (unanswered_after IS NULL) = (unanswered_dense IS NULL) AND (unanswered_dense IS NULL OR (unanswered_dense >= -1 AND dense_seq IS NOT NULL))),
    PRIMARY KEY (workspace_id, share_id)
) STRICT;
CREATE TABLE share_view_cursors (
    workspace_id TEXT NOT NULL,
    share_id     TEXT NOT NULL,
    cursor       TEXT NOT NULL,
    PRIMARY KEY (workspace_id, share_id)
) STRICT;
CREATE TABLE shadow_clone (
    rowid_guard INTEGER NOT NULL PRIMARY KEY CHECK (rowid_guard = 1),
    token TEXT NOT NULL
) STRICT;
CREATE TABLE conflicts (
    workspace_id TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    path TEXT NOT NULL,
    target_version_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL,
    chosen_from TEXT NOT NULL,
    resolution TEXT,
    metadata_origin TEXT NOT NULL,
    metadata_summary TEXT,
    metadata_correlation_id TEXT,
    base_exists INTEGER NOT NULL,
    base_path TEXT NOT NULL,
    base_object_id TEXT,
    base_content_kind TEXT DEFAULT 'text',
    base_blob_sha256 TEXT,
    base_updated_at_ms INTEGER,
    base_latest_moment_id TEXT,
    base_metadata_origin TEXT,
    base_metadata_summary TEXT,
    base_metadata_correlation_id TEXT,
    current_exists INTEGER NOT NULL,
    current_path TEXT NOT NULL,
    current_object_id TEXT,
    current_content_kind TEXT DEFAULT 'text',
    current_blob_sha256 TEXT,
    current_updated_at_ms INTEGER,
    current_latest_moment_id TEXT,
    current_metadata_origin TEXT,
    current_metadata_summary TEXT,
    current_metadata_correlation_id TEXT,
    incoming_exists INTEGER NOT NULL,
    incoming_path TEXT NOT NULL,
    incoming_object_id TEXT,
    incoming_content_kind TEXT DEFAULT 'text',
    incoming_blob_sha256 TEXT,
    incoming_updated_at_ms INTEGER,
    incoming_latest_moment_id TEXT,
    incoming_metadata_origin TEXT,
    incoming_metadata_summary TEXT,
    incoming_metadata_correlation_id TEXT,
    base_binary_sha256 TEXT,
    current_binary_sha256 TEXT,
    incoming_binary_sha256 TEXT,
    PRIMARY KEY (workspace_id, conflict_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (base_blob_sha256) REFERENCES blobs(sha256),
    FOREIGN KEY (current_blob_sha256) REFERENCES blobs(sha256),
    FOREIGN KEY (incoming_blob_sha256) REFERENCES blobs(sha256),
    FOREIGN KEY (base_binary_sha256) REFERENCES binary_blobs(sha256),
    FOREIGN KEY (current_binary_sha256) REFERENCES binary_blobs(sha256),
    FOREIGN KEY (incoming_binary_sha256) REFERENCES binary_blobs(sha256)
) STRICT;
CREATE INDEX idx_conflicts_workspace_status ON conflicts(workspace_id, status, created_at_ms, conflict_id);
CREATE TABLE snapshots (
    workspace_id     TEXT    NOT NULL,
    version_id       TEXT    NOT NULL,
    object_id        TEXT    NOT NULL,
    path             TEXT    NOT NULL,
    blob_sha256      TEXT,
    updated_at_ms    INTEGER NOT NULL,
    latest_moment_id TEXT    NOT NULL,
    metadata_origin  TEXT    NOT NULL,
    content_kind     TEXT    NOT NULL DEFAULT 'text'
                             CHECK (content_kind IN ('text', 'binary')),
    binary_sha256    TEXT    REFERENCES binary_blobs(sha256),
    metadata_summary TEXT,
    metadata_correlation_id TEXT,
    -- A head carries EXACTLY the digest for its kind: a text head has its text
    -- blob and no binary ref; a binary head has its binary ref and no text blob.
    -- Fail-closed at the DB level so a malformed dual/absent-digest union can
    -- never become durable state.
    CHECK (
        (content_kind = 'text'   AND blob_sha256   IS NOT NULL AND binary_sha256 IS NULL)
     OR (content_kind = 'binary' AND binary_sha256 IS NOT NULL AND blob_sha256   IS NULL)
    ),
    PRIMARY KEY (workspace_id, version_id, object_id),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id) REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE,
    FOREIGN KEY (blob_sha256) REFERENCES blobs(sha256)
) STRICT;
CREATE TABLE fork_base_snapshots (
    workspace_id     TEXT    NOT NULL,
    version_id       TEXT    NOT NULL,
    object_id        TEXT    NOT NULL,
    path             TEXT    NOT NULL,
    blob_sha256      TEXT,
    updated_at_ms    INTEGER NOT NULL,
    latest_moment_id TEXT    NOT NULL,
    metadata_origin  TEXT    NOT NULL,
    content_kind     TEXT    NOT NULL DEFAULT 'text'
                             CHECK (content_kind IN ('text', 'binary')),
    binary_sha256    TEXT    REFERENCES binary_blobs(sha256),
    metadata_summary TEXT,
    metadata_correlation_id TEXT,
    CHECK (
        (content_kind = 'text'   AND blob_sha256   IS NOT NULL AND binary_sha256 IS NULL)
     OR (content_kind = 'binary' AND binary_sha256 IS NOT NULL AND blob_sha256   IS NULL)
    ),
    PRIMARY KEY (workspace_id, version_id, object_id),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id) REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE,
    FOREIGN KEY (blob_sha256) REFERENCES blobs(sha256)
) STRICT;
CREATE TABLE moments (
    workspace_id      TEXT    NOT NULL,
    moment_order      INTEGER NOT NULL,
    moment_id         TEXT    NOT NULL,
    version_id        TEXT    NOT NULL,
    object_id         TEXT    NOT NULL,
    path              TEXT    NOT NULL,
    recorded_at_ms    INTEGER NOT NULL,
    operation         TEXT    NOT NULL,
    after_blob_sha256 TEXT,
    before_present    INTEGER NOT NULL,
    before_blob_sha256 TEXT,
    metadata_origin   TEXT    NOT NULL,
    author_json       TEXT,
    sync_record_only  INTEGER,
    before_latest_moment_id TEXT,
    after_content_kind TEXT NOT NULL DEFAULT 'text'
                       CHECK (after_content_kind IN ('text', 'binary')),
    after_binary_sha256 TEXT REFERENCES binary_blobs(sha256),
    before_content_kind TEXT NOT NULL DEFAULT 'text'
                        CHECK (before_content_kind IN ('text', 'binary')),
    before_binary_sha256 TEXT REFERENCES binary_blobs(sha256),
    payload_before_path TEXT,
    payload_before_content_kind TEXT,
    payload_before_blob_sha256 TEXT,
    payload_after_path TEXT,
    payload_after_content_kind TEXT,
    payload_after_blob_sha256 TEXT,
    metadata_summary TEXT,
    metadata_correlation_id TEXT,
    before_object_id TEXT,
    before_version_id TEXT,
    before_path TEXT,
    before_updated_at_ms INTEGER,
    before_metadata_origin TEXT,
    before_metadata_summary TEXT,
    before_metadata_correlation_id TEXT,
    -- The AFTER content of every moment carries exactly the digest matching its
    -- kind (a text moment its text blob, a binary moment its binary ref) and
    -- never the other kind's digest.
    CHECK (
        (after_content_kind = 'text'   AND after_blob_sha256   IS NOT NULL AND after_binary_sha256 IS NULL)
     OR (after_content_kind = 'binary' AND after_binary_sha256 IS NOT NULL AND after_blob_sha256   IS NULL)
    ),
    -- The BEFORE (rollback preimage) may be ABSENT (first write / no preimage),
    -- so only forbid the WRONG-kind digest: a text preimage never carries a
    -- binary ref and a binary preimage never carries a text blob.
    CHECK (
        (before_content_kind = 'text'   AND before_binary_sha256 IS NULL)
     OR (before_content_kind = 'binary' AND before_blob_sha256   IS NULL)
    ),
    PRIMARY KEY (workspace_id, moment_id),
    UNIQUE (workspace_id, moment_order),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id) REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE,
    FOREIGN KEY (after_blob_sha256) REFERENCES blobs(sha256),
    FOREIGN KEY (before_blob_sha256) REFERENCES blobs(sha256)
) STRICT;
CREATE INDEX idx_moments_workspace_order ON moments(workspace_id, moment_order DESC);
CREATE INDEX idx_moments_version_order ON moments(workspace_id, version_id, moment_order DESC);
CREATE INDEX idx_moments_object_order ON moments(workspace_id, object_id, moment_order DESC);
CREATE INDEX idx_path_aliases_workspace_object ON path_aliases(workspace_id, object_id);
CREATE TABLE ydoc_deferred_updates (
    workspace_id     TEXT    NOT NULL,
    version_id       TEXT    NOT NULL,
    object_id        TEXT    NOT NULL,
    origin_id        TEXT    NOT NULL,
    origin_seq       INTEGER NOT NULL CHECK (origin_seq >= 0),
    recorded_at_ms   INTEGER NOT NULL,
    lineage_claim_id TEXT
      CHECK (lineage_claim_id IS NULL OR (
        length(lineage_claim_id) = 64
        AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'
      )),
    relay_seq INTEGER
      CHECK (relay_seq IS NULL OR relay_seq >= 0),
    record_facts_json TEXT, relay_namespace TEXT
    CHECK (relay_namespace IS NULL OR length(CAST(relay_namespace AS BLOB)) > 0), replication_epoch TEXT
    CHECK (replication_epoch IS NULL OR length(CAST(replication_epoch AS BLOB)) > 0), stream_identity TEXT
    CHECK (stream_identity IS NULL OR length(CAST(stream_identity AS BLOB)) > 0), ingress_kind TEXT NOT NULL DEFAULT 'legacy-unknown'
    CHECK (ingress_kind IN ('local','hosted','legacy-unknown')
      AND (ingress_kind <> 'hosted' OR (relay_namespace IS NOT NULL AND replication_epoch IS NOT NULL
        AND stream_identity IS NOT NULL AND relay_seq IS NOT NULL AND relay_seq > 0))), lineage_replacement_json TEXT
    CHECK (lineage_replacement_json IS NULL OR json_valid(lineage_replacement_json)), applied_refusal TEXT
    CHECK (applied_refusal IS NULL OR length(applied_refusal) > 0), deferred_while_bound INTEGER NOT NULL DEFAULT 0
    CHECK (deferred_while_bound IN (0, 1)),
    PRIMARY KEY (workspace_id, origin_id, origin_seq),
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX ydoc_deferred_updates_by_doc
    ON ydoc_deferred_updates(workspace_id, version_id, object_id);
CREATE INDEX ydoc_deferred_updates_by_lineage
    ON ydoc_deferred_updates(
      workspace_id, version_id, object_id, lineage_claim_id, origin_id, origin_seq
    ) WHERE lineage_claim_id IS NOT NULL;
CREATE TABLE replication_pending_conflict_bundles (
    bundle_order            INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id            TEXT    NOT NULL,
    conflict_id             TEXT    NOT NULL,
    format_version          INTEGER NOT NULL CHECK (format_version = 1),
    pre_effect_moment_order INTEGER NOT NULL CHECK (pre_effect_moment_order >= 0),
    created_at_ms           INTEGER NOT NULL,
    UNIQUE (workspace_id, conflict_id),
    UNIQUE (bundle_order, workspace_id),
    FOREIGN KEY (workspace_id)
      REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX replication_pending_conflict_bundles_by_cut
    ON replication_pending_conflict_bundles(
      workspace_id, pre_effect_moment_order, bundle_order
    );
CREATE TABLE replication_pending_conflict_ops (
    bundle_order  INTEGER NOT NULL,
    op_index      INTEGER NOT NULL CHECK (op_index BETWEEN 0 AND 2),
    op_kind       TEXT    NOT NULL,
    payload_json  TEXT    NOT NULL
      CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    recorded_at_ms INTEGER NOT NULL,
    PRIMARY KEY (bundle_order, op_index),
    CHECK (
      (op_index = 0 AND op_kind = 'conflict.resolve')
      OR (op_index IN (1, 2) AND op_kind = 'moment.append')
    ),
    FOREIGN KEY (bundle_order)
      REFERENCES replication_pending_conflict_bundles(bundle_order)
      ON DELETE CASCADE
) STRICT;
CREATE TABLE replication_pending_conflict_moments (
    workspace_id TEXT    NOT NULL,
    bundle_order INTEGER NOT NULL,
    op_index     INTEGER NOT NULL CHECK (op_index IN (1, 2)),
    moment_id    TEXT    NOT NULL,
    PRIMARY KEY (workspace_id, moment_id),
    UNIQUE (bundle_order, op_index),
    FOREIGN KEY (bundle_order, workspace_id)
      REFERENCES replication_pending_conflict_bundles(bundle_order, workspace_id)
      ON DELETE CASCADE,
    FOREIGN KEY (bundle_order, op_index)
      REFERENCES replication_pending_conflict_ops(bundle_order, op_index)
      ON DELETE CASCADE
) STRICT;
CREATE INDEX replication_pending_conflict_moments_by_bundle
    ON replication_pending_conflict_moments(bundle_order, op_index);
CREATE TABLE replication_pending_conflict_text_blobs (
    bundle_order INTEGER NOT NULL,
    blob_sha256  TEXT    NOT NULL,
    PRIMARY KEY (bundle_order, blob_sha256),
    FOREIGN KEY (bundle_order)
      REFERENCES replication_pending_conflict_bundles(bundle_order)
      ON DELETE CASCADE,
    FOREIGN KEY (blob_sha256)
      REFERENCES blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE replication_pending_conflict_binary_blobs (
    bundle_order INTEGER NOT NULL,
    blob_sha256  TEXT    NOT NULL,
    PRIMARY KEY (bundle_order, blob_sha256),
    FOREIGN KEY (bundle_order)
      REFERENCES replication_pending_conflict_bundles(bundle_order)
      ON DELETE CASCADE,
    FOREIGN KEY (blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE ydoc_base_relay_candidates (
    workspace_id     TEXT    NOT NULL,
    version_id       TEXT    NOT NULL,
    object_id        TEXT    NOT NULL,
    lineage_claim_id TEXT    NOT NULL
      CHECK (length(lineage_claim_id) = 64
             AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'),
    origin_id        TEXT    NOT NULL CHECK (length(origin_id) > 0),
    origin_seq       INTEGER NOT NULL CHECK (origin_seq >= 0),
    PRIMARY KEY (workspace_id, version_id, object_id, origin_id, origin_seq),
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE,
    FOREIGN KEY (lineage_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ydoc_base_relay_candidates_by_doc
    ON ydoc_base_relay_candidates(workspace_id, version_id, object_id);
CREATE TABLE scene_asset_delete_authorities (
    workspace_id             TEXT NOT NULL,
    version_id               TEXT NOT NULL,
    drawing_object_id        TEXT NOT NULL,
    drawing_delete_moment_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, version_id, drawing_delete_moment_id),
    FOREIGN KEY (workspace_id, version_id)
        REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, drawing_object_id)
        REFERENCES file_objects(workspace_id, object_id) ON DELETE RESTRICT
) STRICT;
CREATE TABLE scene_asset_delete_authority_items (
    workspace_id             TEXT NOT NULL,
    version_id               TEXT NOT NULL,
    drawing_delete_moment_id TEXT NOT NULL,
    asset_delete_moment_id   TEXT NOT NULL,
    asset_path               TEXT NOT NULL,
    asset_sha256             TEXT NOT NULL
        CHECK (length(asset_sha256) = 64
           AND asset_sha256 NOT GLOB '*[^0-9a-f]*'),
    PRIMARY KEY (workspace_id, version_id, drawing_delete_moment_id, asset_path),
    UNIQUE (workspace_id, asset_delete_moment_id),
    FOREIGN KEY (workspace_id, version_id, drawing_delete_moment_id)
        REFERENCES scene_asset_delete_authorities(
            workspace_id, version_id, drawing_delete_moment_id
        ) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_scene_asset_delete_authority_parent
    ON scene_asset_delete_authority_items (
        workspace_id,
        version_id,
        drawing_delete_moment_id
    );
CREATE TABLE ydoc_docs (
    workspace_id            TEXT    NOT NULL,
    version_id              TEXT    NOT NULL,
    object_id               TEXT    NOT NULL,
    content_kind            TEXT    NOT NULL DEFAULT 'richdoc'
                                    CHECK (content_kind IN ('plaintext', 'richdoc', 'scene')),
    regime                  TEXT    NOT NULL DEFAULT 'local-only'
                                    CHECK (regime IN ('local-only', 'replicated')),
    head_update_seq         INTEGER NOT NULL DEFAULT 0
                                    CHECK (head_update_seq >= 0),
    head_snapshot_seq       INTEGER NOT NULL DEFAULT 0
                                    CHECK (head_snapshot_seq >= 0),
    settle_seq              INTEGER NOT NULL DEFAULT 0
                                    CHECK (settle_seq >= 0),
    last_settled_sha        TEXT,
    updated_at_ms           INTEGER NOT NULL,
    path                    TEXT,
    lineage_claim_status    TEXT    NOT NULL DEFAULT 'unclaimed'
                                    CHECK (lineage_claim_status IN ('unclaimed', 'exact')),
    lineage_claim_id        TEXT
      CHECK (lineage_claim_id IS NULL OR (
        length(lineage_claim_id) = 64
        AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'
      )),
    lineage_parent_claim_id TEXT
      CHECK (lineage_parent_claim_id IS NULL OR (
        length(lineage_parent_claim_id) = 64
        AND lineage_parent_claim_id NOT GLOB '*[^0-9a-f]*'
      )),
    lineage_epoch_tag       TEXT
      CHECK (lineage_epoch_tag IS NULL OR (
        length(lineage_epoch_tag) = 64
        AND lineage_epoch_tag NOT GLOB '*[^0-9a-f]*'
      )),
    base_origin_id          TEXT,
    base_origin_seq         INTEGER
      CHECK (base_origin_seq IS NULL OR base_origin_seq >= 0),
    base_relay_seq          INTEGER
      CHECK (base_relay_seq IS NULL OR base_relay_seq >= 0),
    base_relay_confirmed_absent INTEGER NOT NULL DEFAULT 0
      CHECK (base_relay_confirmed_absent IN (0, 1)), seed_source_sha256 TEXT, settled_update_seq INTEGER
    CHECK (settled_update_seq IS NULL
        OR (settled_update_seq >= 0 AND settled_update_seq <= head_update_seq)), pending_authors_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(pending_authors_json) AND json_type(pending_authors_json) = 'array'), settle_prior_update_seq INTEGER
    CHECK (settle_prior_update_seq IS NULL OR settle_prior_update_seq >= -1), export_attempt_moment_id TEXT, export_attempt_update_seq INTEGER, export_attempt_snapshot_seq INTEGER, sharing_declined_json TEXT
    CHECK (sharing_declined_json IS NULL OR
        (length(sharing_declined_json) <= 1024 AND json_valid(sharing_declined_json))), export_attempt_lineage_claim_id TEXT, export_wait_asset_sha256 TEXT, export_wait_asset_path TEXT CHECK (export_wait_asset_path IS NULL OR export_wait_asset_sha256 IS NOT NULL), last_local_update_seq INTEGER NOT NULL DEFAULT 0, file_export_lane INTEGER NOT NULL DEFAULT 0 CHECK (file_export_lane IN (0,1,2,3)), private_authors INTEGER NOT NULL DEFAULT 0, private_author_bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, version_id, object_id),
    CHECK (head_snapshot_seq <= head_update_seq),
    CHECK (
      (lineage_claim_status = 'unclaimed'
       AND lineage_claim_id IS NULL
       AND lineage_parent_claim_id IS NULL
       AND lineage_epoch_tag IS NULL)
      OR
      (regime = 'replicated'
       AND lineage_claim_status = 'exact'
       AND lineage_claim_id IS NOT NULL
       AND (
         (lineage_parent_claim_id IS NULL AND lineage_epoch_tag IS NULL)
         OR
         (lineage_parent_claim_id IS NOT NULL AND lineage_epoch_tag IS NOT NULL)
       ))
    ),
    CHECK (
      lineage_parent_claim_id IS NULL
      OR lineage_parent_claim_id <> lineage_claim_id
    ),
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE,
    FOREIGN KEY (lineage_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (lineage_parent_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE ydoc_updates (
    workspace_id       TEXT    NOT NULL,
    version_id         TEXT    NOT NULL,
    object_id          TEXT    NOT NULL,
    seq                INTEGER NOT NULL CHECK (seq > 0),
    update_blob_sha256 TEXT    NOT NULL,
    actor_origin_id    TEXT,
    recorded_at_ms     INTEGER NOT NULL,
    actor_kind TEXT
    CHECK (actor_kind IN ('human','agent','automation')),
    on_behalf_of TEXT,
    chain_depth INTEGER
    CHECK (chain_depth IS NULL OR chain_depth >= 0), is_seed INTEGER NOT NULL DEFAULT 0
    CHECK (is_seed IN (0, 1)), agent_run_id TEXT
    CHECK (agent_run_id IS NULL OR (actor_kind = 'agent' AND length(agent_run_id) > 0)),
    PRIMARY KEY (workspace_id, version_id, object_id, seq),
    FOREIGN KEY (update_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, version_id, object_id)
      REFERENCES ydoc_docs(workspace_id, version_id, object_id)
      ON DELETE CASCADE
) STRICT;
CREATE TABLE ydoc_snapshots (
    workspace_id             TEXT    NOT NULL,
    version_id               TEXT    NOT NULL,
    object_id                TEXT    NOT NULL,
    up_to_seq                INTEGER NOT NULL CHECK (up_to_seq >= 0),
    snapshot_blob_sha256     TEXT    NOT NULL,
    state_vector_blob_sha256 TEXT    NOT NULL,
    recorded_at_ms           INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, version_id, object_id, up_to_seq),
    FOREIGN KEY (snapshot_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (state_vector_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, version_id, object_id)
      REFERENCES ydoc_docs(workspace_id, version_id, object_id)
      ON DELETE CASCADE
) STRICT;
CREATE TABLE ydoc_inactive_lineages (
    workspace_id                           TEXT    NOT NULL,
    version_id                             TEXT    NOT NULL,
    object_id                              TEXT    NOT NULL,
    lineage_claim_id                       TEXT    NOT NULL
      CHECK (length(lineage_claim_id) = 64
             AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'),
    parent_claim_id                        TEXT
      CHECK (parent_claim_id IS NULL OR (
        length(parent_claim_id) = 64
        AND parent_claim_id NOT GLOB '*[^0-9a-f]*'
      )),
    disposition                            TEXT    NOT NULL CHECK (disposition IN (
      'superseded-predecessor', 'conflicting-successor', 'rejected-base'
    )),
    content_kind                           TEXT    NOT NULL
      CHECK (content_kind IN ('plaintext', 'richdoc', 'scene')),
    path                                   TEXT,
    epoch_tag                              TEXT
      CHECK (epoch_tag IS NULL OR (
        length(epoch_tag) = 64 AND epoch_tag NOT GLOB '*[^0-9a-f]*'
      )),
    full_state_blob_sha256                 TEXT    NOT NULL,
    state_vector_blob_sha256               TEXT    NOT NULL,
    last_surfaced_state_vector_blob_sha256 TEXT,
    last_surfaced_projection_sha256        TEXT
      CHECK (last_surfaced_projection_sha256 IS NULL OR (
        length(last_surfaced_projection_sha256) = 64
        AND last_surfaced_projection_sha256 NOT GLOB '*[^0-9a-f]*'
      )),
    open_conflict_id                       TEXT,
    recorded_at_ms                         INTEGER NOT NULL,
    updated_at_ms                          INTEGER NOT NULL, pending_authors_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(pending_authors_json) AND json_type(pending_authors_json) = 'array'),
    PRIMARY KEY (workspace_id, version_id, object_id, lineage_claim_id),
    CHECK (parent_claim_id IS NULL OR parent_claim_id <> lineage_claim_id),
    CHECK (
      (parent_claim_id IS NULL AND epoch_tag IS NULL)
      OR (parent_claim_id IS NOT NULL AND epoch_tag IS NOT NULL)
    ),
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES file_objects(workspace_id, object_id) ON DELETE RESTRICT,
    FOREIGN KEY (lineage_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (parent_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (full_state_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (state_vector_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (last_surfaced_state_vector_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (last_surfaced_projection_sha256)
      REFERENCES blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, open_conflict_id)
      REFERENCES conflicts(workspace_id, conflict_id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_ydoc_updates_doc_seq
    ON ydoc_updates(workspace_id, version_id, object_id, seq);
CREATE INDEX idx_ydoc_snapshots_doc_uptoseq
    ON ydoc_snapshots(workspace_id, version_id, object_id, up_to_seq DESC);
CREATE INDEX ydoc_inactive_lineages_by_disposition
    ON ydoc_inactive_lineages(
      workspace_id, version_id, object_id, disposition, lineage_claim_id
    );
CREATE INDEX ydoc_inactive_lineages_by_parent
    ON ydoc_inactive_lineages(
      workspace_id, version_id, object_id, parent_claim_id, lineage_claim_id
    ) WHERE parent_claim_id IS NOT NULL;
CREATE INDEX ydoc_inactive_lineages_by_open_conflict
    ON ydoc_inactive_lineages(workspace_id, open_conflict_id)
    WHERE open_conflict_id IS NOT NULL;
CREATE TABLE ydoc_recovery_decisions (
    workspace_id                    TEXT    NOT NULL,
    origin_id                       TEXT    NOT NULL CHECK (length(origin_id) > 0),
    origin_seq                      INTEGER NOT NULL CHECK (origin_seq >= 0),
    version_id                      TEXT    NOT NULL CHECK (length(version_id) > 0),
    object_id                       TEXT    NOT NULL CHECK (length(object_id) > 0),
    original_path                   TEXT    NOT NULL CHECK (length(original_path) > 0),
    incoming_content_kind           TEXT    NOT NULL
      CHECK (incoming_content_kind IN ('plaintext', 'richdoc', 'scene')),
    incoming_update_blob_sha256     TEXT    NOT NULL
      CHECK (length(incoming_update_blob_sha256) = 64
             AND incoming_update_blob_sha256 NOT GLOB '*[^0-9a-f]*'),
    incoming_lineage_claim_id       TEXT    NOT NULL
      CHECK (length(incoming_lineage_claim_id) = 64
             AND incoming_lineage_claim_id NOT GLOB '*[^0-9a-f]*'),
    incoming_is_base_state          INTEGER NOT NULL
      CHECK (incoming_is_base_state = 1),
    losing_claim_id                 TEXT    NOT NULL
      CHECK (length(losing_claim_id) = 64
             AND losing_claim_id NOT GLOB '*[^0-9a-f]*'),
    recovered_path                  TEXT    NOT NULL CHECK (length(recovered_path) > 0),
    recovery_collision_ordinal      TEXT    NOT NULL
      CHECK (length(recovery_collision_ordinal) > 0
             AND recovery_collision_ordinal NOT GLOB '*[^0-9]*'),
    recovery_object_id              TEXT    NOT NULL CHECK (length(recovery_object_id) > 0),
    recovery_moment_id              TEXT    NOT NULL CHECK (length(recovery_moment_id) > 0),
    recorded_at_ms                  INTEGER NOT NULL CHECK (recorded_at_ms >= 0), recovery_author_json TEXT
    CHECK (recovery_author_json IS NULL OR json_valid(recovery_author_json)),
    PRIMARY KEY (workspace_id, origin_id, origin_seq),
    UNIQUE (workspace_id, recovery_object_id),
    UNIQUE (workspace_id, recovery_moment_id),
    FOREIGN KEY (workspace_id)
      REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (incoming_update_blob_sha256)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (incoming_lineage_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (losing_claim_id)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE share_view_file_lane (
    workspace_id  TEXT    NOT NULL PRIMARY KEY,
    recorded_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE share_proposal_push_state (
    workspace_id TEXT    NOT NULL,
    share_id     TEXT    NOT NULL,
    scanned_seq  INTEGER NOT NULL CHECK (scanned_seq >= -1),
    PRIMARY KEY (workspace_id, share_id)
) STRICT;
CREATE INDEX idx_secret_moments_history_time
    ON secret_moments(workspace_id, version_id, recorded_at_ms DESC, moment_order DESC);
CREATE TABLE chat_conversation_revisions (
    workspace_id     TEXT    NOT NULL,
    thread_id        TEXT    NOT NULL,
    content_revision INTEGER NOT NULL CHECK (content_revision > 0),
    PRIMARY KEY (workspace_id, thread_id)
) STRICT;
CREATE TABLE collections (
    workspace_id             TEXT NOT NULL,
    version_id               TEXT NOT NULL,
    collection_path          TEXT NOT NULL,
    schema_path              TEXT NOT NULL,
    schema_status            TEXT NOT NULL
      CHECK (schema_status IN ('valid', 'degraded')),
    degradation_reasons_json TEXT NOT NULL CHECK (json_valid(degradation_reasons_json)),
    PRIMARY KEY (workspace_id, version_id, collection_path),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE collection_records (
    workspace_id    TEXT NOT NULL,
    version_id      TEXT NOT NULL,
    record_id       TEXT,
    collection_path TEXT NOT NULL,
    file_path       TEXT NOT NULL,
    object_id       TEXT NOT NULL,
    adoption_state  TEXT NOT NULL
      CHECK (adoption_state IN (
        'pending', 'pending-lossless', 'deferred-conflict', 'deferred-conflict-lossless', 'adopted'
      )),
    index_initialized INTEGER NOT NULL DEFAULT 0
      CHECK (index_initialized IN (0, 1)),
    PRIMARY KEY (workspace_id, version_id, file_path),
    UNIQUE (workspace_id, version_id, record_id),
    FOREIGN KEY (workspace_id, version_id, collection_path)
      REFERENCES collections(workspace_id, version_id, collection_path) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES file_objects(workspace_id, object_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX collection_records_by_collection
    ON collection_records(workspace_id, version_id, collection_path, file_path);
CREATE TABLE collection_record_fields (
    workspace_id          TEXT NOT NULL,
    version_id            TEXT NOT NULL,
    record_id             TEXT NOT NULL,
    field_name            TEXT NOT NULL,
    value_json            TEXT NOT NULL CHECK (json_valid(value_json)),
    validation_status     TEXT NOT NULL
      CHECK (validation_status IN ('valid', 'flagged', 'untyped')),
    validation_reason_json TEXT CHECK (
      validation_reason_json IS NULL OR json_valid(validation_reason_json)
    ),
    PRIMARY KEY (workspace_id, version_id, record_id, field_name),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE collection_field_history (
    history_id             INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id           TEXT NOT NULL,
    version_id             TEXT NOT NULL,
    record_id              TEXT NOT NULL,
    field_name             TEXT NOT NULL,
    previous_value_json    TEXT CHECK (
      previous_value_json IS NULL OR json_valid(previous_value_json)
    ),
    next_value_json        TEXT CHECK (
      next_value_json IS NULL OR json_valid(next_value_json)
    ),
    author_origin_id       TEXT,
    source_origin_id       TEXT,
    source_origin_seq      INTEGER CHECK (
      source_origin_seq IS NULL OR source_origin_seq >= 0
    ),
    recorded_at_ms         INTEGER NOT NULL,
    actor_kind TEXT
    CHECK (actor_kind IN ('human','agent','automation')),
    on_behalf_of TEXT,
    chain_depth INTEGER
    CHECK (chain_depth IS NULL OR chain_depth >= 0), automation_claim_id TEXT
    CHECK (automation_claim_id IS NULL OR actor_kind = 'automation'), automation_name TEXT
    CHECK ((automation_name IS NULL) = (automation_claim_id IS NULL)), link_author_json TEXT,
    CHECK (
      (source_origin_id IS NULL AND source_origin_seq IS NULL) OR
      (source_origin_id IS NOT NULL AND source_origin_seq IS NOT NULL)
    ),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX collection_field_history_by_record
    ON collection_field_history(
      workspace_id, version_id, record_id, recorded_at_ms DESC, history_id DESC
    );
CREATE UNIQUE INDEX collection_field_history_by_source
    ON collection_field_history(
      workspace_id, version_id, record_id, field_name,
      source_origin_id, source_origin_seq
    ) WHERE source_origin_id IS NOT NULL;
CREATE TABLE collection_relation_edges (
    workspace_id          TEXT NOT NULL,
    version_id            TEXT NOT NULL,
    source_record_id      TEXT NOT NULL,
    field_name            TEXT NOT NULL,
    target_record_id      TEXT NOT NULL,
    target_collection_path TEXT NOT NULL,
    many                  INTEGER NOT NULL CHECK (many IN (0, 1)),
    PRIMARY KEY (
      workspace_id, version_id, source_record_id, field_name, target_record_id
    ),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE collection_historical_record_owners (
    workspace_id          TEXT NOT NULL,
    version_id            TEXT NOT NULL,
    object_id             TEXT NOT NULL,
    moment_order          INTEGER NOT NULL CHECK (moment_order >= 0),
    record_id             TEXT NOT NULL,
    collection_path       TEXT NOT NULL,
    PRIMARY KEY (workspace_id, moment_order),
    FOREIGN KEY (workspace_id, moment_order)
      REFERENCES moments(workspace_id, moment_order) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX collection_historical_record_owners_by_record
    ON collection_historical_record_owners(
      workspace_id, version_id, record_id, object_id
    );
CREATE INDEX collection_historical_record_owners_by_object
    ON collection_historical_record_owners(
      workspace_id, version_id, object_id, moment_order DESC
    );
CREATE TABLE collection_historical_record_owner_backfills (
    workspace_id          TEXT NOT NULL,
    version_id            TEXT NOT NULL,
    index_version         INTEGER NOT NULL CHECK (index_version = 1),
    PRIMARY KEY (workspace_id, version_id),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_moments_global_order
    ON moments(moment_order DESC);
CREATE TABLE automation_subscriptions (
    workspace_id  TEXT    NOT NULL,
    automation_id TEXT    NOT NULL,
    prefix        TEXT    NOT NULL,
    created_at_ms INTEGER NOT NULL, on_added INTEGER NOT NULL DEFAULT 1
    CHECK (on_added IN (0, 1)), on_changed INTEGER NOT NULL DEFAULT 1
    CHECK (on_changed IN (0, 1)), on_removed INTEGER NOT NULL DEFAULT 0
    CHECK (on_removed IN (0, 1)), field_names_json TEXT
    CHECK (field_names_json IS NULL OR json_valid(field_names_json)),
    PRIMARY KEY (workspace_id, automation_id, prefix)
) STRICT;
CREATE TABLE ydoc_owner_bindings (
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    relay_database_namespace TEXT NOT NULL,
    binding_revision INTEGER NOT NULL CHECK (binding_revision > 0),
    accepted_cursor INTEGER NOT NULL CHECK (accepted_cursor >= 0),
    native_head_sequence INTEGER NOT NULL CHECK (native_head_sequence >= 0),
    checkpoint_digest TEXT NOT NULL REFERENCES binary_blobs(sha256),
    max_pending_bytes INTEGER NOT NULL CHECK (max_pending_bytes > 0),
    max_pending_age_ms INTEGER NOT NULL CHECK (max_pending_age_ms > 0),
    PRIMARY KEY (workspace_id, main_version_id, object_id, lineage_claim_id)
) STRICT;
CREATE TABLE ydoc_owner_applied_frames (
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    binding_json TEXT NOT NULL CHECK(json_valid(binding_json)),
    relay_database_namespace TEXT NOT NULL,
    journal_cursor INTEGER NOT NULL CHECK(journal_cursor > 0),
    previous_cursor INTEGER NOT NULL CHECK(previous_cursor >= 0 AND previous_cursor < journal_cursor),
    update_digest TEXT NOT NULL,
    previous_revision INTEGER NOT NULL CHECK(previous_revision > 0),
    previous_native_head INTEGER NOT NULL CHECK(previous_native_head >= 0),
    native_head_sequence INTEGER NOT NULL CHECK(native_head_sequence >= 0),
    PRIMARY KEY(workspace_id,main_version_id,object_id,lineage_claim_id,journal_cursor)
) STRICT;
CREATE TABLE live_owner_adoptions (
    relay_database_namespace TEXT NOT NULL,
    adoption_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    source_moment_id TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    source_byte_length INTEGER NOT NULL CHECK (source_byte_length >= 0),
    baseline_moment_relay_sequence INTEGER NOT NULL CHECK (baseline_moment_relay_sequence >= 0),
    baseline_registered_at_ms INTEGER NOT NULL CHECK (baseline_registered_at_ms >= 0),
    evidence_digest TEXT NOT NULL,
    coverage_digest TEXT NOT NULL,
    covered_outbox_sequence INTEGER NOT NULL CHECK (covered_outbox_sequence >= 0),
    local_ydoc_sequence INTEGER NOT NULL CHECK (local_ydoc_sequence >= 0),
    terminal_cursor INTEGER NOT NULL CHECK (terminal_cursor >= 0),
    terminal_receipt_json TEXT NOT NULL CHECK (json_valid(terminal_receipt_json)),
    host_coordinate_json TEXT NOT NULL CHECK (json_valid(host_coordinate_json)),
    max_pending_bytes INTEGER NOT NULL CHECK (max_pending_bytes BETWEEN 1 AND 9007199254740991),
    max_pending_age_ms INTEGER NOT NULL CHECK (max_pending_age_ms BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (relay_database_namespace, adoption_id),
    UNIQUE (workspace_id, main_version_id, object_id, lineage_claim_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (lineage_claim_id) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (source_digest) REFERENCES blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_device_bootstraps (
    relay_database_namespace TEXT NOT NULL CHECK (length(CAST(relay_database_namespace AS BLOB)) > 0),
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    bootstrap_id TEXT NOT NULL CHECK (length(CAST(bootstrap_id AS BLOB)) BETWEEN 1 AND 512),
    bootstrap_moment_id TEXT NOT NULL CHECK (length(CAST(bootstrap_moment_id AS BLOB)) BETWEEN 1 AND 512),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    baseline_digest TEXT NOT NULL CHECK (length(baseline_digest) = 64 AND baseline_digest NOT GLOB '*[^0-9a-f]*'),
    baseline_byte_length INTEGER NOT NULL CHECK (baseline_byte_length BETWEEN 2 AND 20971520),
    baseline_moment_relay_sequence INTEGER NOT NULL CHECK (baseline_moment_relay_sequence BETWEEN 0 AND 9007199254740991),
    baseline_registered_at_ms INTEGER NOT NULL CHECK (baseline_registered_at_ms BETWEEN 0 AND 9007199254740991),
    projected_markdown_digest TEXT NOT NULL CHECK (length(projected_markdown_digest) = 64 AND projected_markdown_digest NOT GLOB '*[^0-9a-f]*'),
    projected_markdown_byte_length INTEGER NOT NULL CHECK (projected_markdown_byte_length BETWEEN 0 AND 10485760),
    local_ydoc_sequence INTEGER NOT NULL CHECK (local_ydoc_sequence BETWEEN 0 AND 9007199254740991),
    host_coordinate_json TEXT NOT NULL CHECK (json_valid(host_coordinate_json)),
    PRIMARY KEY (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id),
    UNIQUE (relay_database_namespace, bootstrap_id),
    UNIQUE (workspace_id, bootstrap_moment_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (baseline_digest) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_accepted_updates (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    event_count INTEGER NOT NULL CHECK (event_count BETWEEN 1 AND 9007199254740991),
    journal_cursor INTEGER NOT NULL CHECK (journal_cursor BETWEEN 1 AND 9007199254740991),
    delivery_id TEXT NOT NULL,
    metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
    update_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    suffix_count INTEGER NOT NULL CHECK (suffix_count BETWEEN 1 AND 4095),
    suffix_bytes INTEGER NOT NULL CHECK (suffix_bytes BETWEEN 1 AND 41943040),
    evidence_digest TEXT NOT NULL CHECK (length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
    PRIMARY KEY (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, event_count),
    UNIQUE (relay_database_namespace, delivery_id),
    UNIQUE (relay_database_namespace, journal_cursor),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX live_accepted_updates_cursor ON live_accepted_updates
    (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,journal_cursor);
CREATE TABLE live_accepted_checkpoints (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    event_count INTEGER NOT NULL CHECK (event_count BETWEEN 0 AND 9007199254740991),
    journal_cursor INTEGER NOT NULL CHECK (journal_cursor BETWEEN 0 AND 9007199254740991),
    terminal_json TEXT NOT NULL CHECK (json_valid(terminal_json)),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    origin_stamp TEXT NOT NULL CHECK (length(origin_stamp)=64 AND origin_stamp NOT GLOB '*[^0-9a-f]*'),
    state_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    evidence_digest TEXT NOT NULL CHECK (length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
    restore_operation_id TEXT,
    restore_stamp TEXT,
    CHECK ((restore_operation_id IS NULL AND restore_stamp IS NULL) OR (event_count>0 AND restore_operation_id IS NOT NULL AND restore_stamp IS NOT NULL AND length(restore_stamp)=64)),
    FOREIGN KEY (relay_database_namespace,restore_operation_id) REFERENCES live_restore_fences(relay_database_namespace,operation_id) ON DELETE RESTRICT,
    PRIMARY KEY (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, event_count),
    UNIQUE (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, journal_cursor),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE live_restore_fences (
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    relay_database_namespace TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    input_json TEXT NOT NULL CHECK (json_valid(input_json)),
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
    proposal_json TEXT CHECK (proposal_json IS NULL OR json_valid(proposal_json)),
    proposal_candidate_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    proposal_frozen_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    proposal_point_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    application_json TEXT CHECK (application_json IS NULL OR json_valid(application_json)),
    application_delivery_id TEXT,
    lineage_claim_id TEXT GENERATED ALWAYS AS (json_extract(input_json,'$.oldBinding.lineageClaimId')) VIRTUAL,
    old_generation INTEGER GENERATED ALWAYS AS (json_extract(input_json,'$.oldBinding.restoreFenceGeneration')) VIRTUAL,
    new_generation INTEGER GENERATED ALWAYS AS (json_extract(input_json,'$.newFence')) VIRTUAL,
    previous_operation_id TEXT,
    resume_receipt_json TEXT CHECK (resume_receipt_json IS NULL OR json_valid(resume_receipt_json)),
    resume_settlement_id TEXT REFERENCES live_device_settlements(settlement_id) ON DELETE RESTRICT,
    resume_evidence_digest TEXT, cancelled_json TEXT CHECK (cancelled_json IS NULL
    OR (json_valid(cancelled_json) AND proposal_json IS NULL AND application_json IS NULL AND resume_receipt_json IS NULL)),
    CHECK ((resume_receipt_json IS NULL AND resume_settlement_id IS NULL AND resume_evidence_digest IS NULL)
        OR (resume_receipt_json IS NOT NULL AND resume_settlement_id IS NOT NULL AND application_json IS NOT NULL
            AND resume_evidence_digest IS NOT NULL AND length(resume_evidence_digest)=64 AND resume_evidence_digest NOT GLOB '*[^0-9a-f]*')),
    CHECK ((application_json IS NULL AND application_delivery_id IS NULL)
        OR (application_json IS NOT NULL AND application_delivery_id IS NOT NULL AND proposal_json IS NOT NULL)),
    CHECK ((proposal_json IS NULL AND proposal_candidate_sha256 IS NULL AND proposal_frozen_sha256 IS NULL AND proposal_point_sha256 IS NULL)
        OR (proposal_json IS NOT NULL AND proposal_candidate_sha256 IS NOT NULL AND proposal_frozen_sha256 IS NOT NULL AND proposal_point_sha256 IS NOT NULL)),
    PRIMARY KEY (relay_database_namespace, operation_id),
    UNIQUE (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, new_generation),
    FOREIGN KEY (relay_database_namespace, previous_operation_id)
        REFERENCES live_restore_fences(relay_database_namespace, operation_id) ON DELETE RESTRICT,
    FOREIGN KEY (relay_database_namespace, workspace_id, application_delivery_id)
        REFERENCES live_device_update_applications(relay_database_namespace, workspace_id, delivery_id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX live_restore_application_delivery ON live_restore_fences(relay_database_namespace,application_delivery_id)
    WHERE application_delivery_id IS NOT NULL;
CREATE TABLE live_device_settlements (
    settlement_id TEXT NOT NULL PRIMARY KEY,
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) BETWEEN 1 AND 512),
    main_version_id TEXT NOT NULL CHECK (length(CAST(main_version_id AS BLOB)) BETWEEN 1 AND 512),
    object_id TEXT NOT NULL CHECK (length(CAST(object_id AS BLOB)) BETWEEN 1 AND 512),
    lineage_claim_id TEXT NOT NULL CHECK (length(CAST(lineage_claim_id AS BLOB)) BETWEEN 1 AND 512),
    previous_cursor INTEGER NOT NULL CHECK (previous_cursor BETWEEN 0 AND 9007199254740991),
    terminal_cursor INTEGER NOT NULL CHECK (terminal_cursor BETWEEN previous_cursor AND 9007199254740991),
    previous_ydoc_sequence INTEGER NOT NULL CHECK (previous_ydoc_sequence BETWEEN 0 AND 9007199254740991),
    local_ydoc_sequence INTEGER NOT NULL CHECK (local_ydoc_sequence BETWEEN previous_ydoc_sequence AND 9007199254740991),
    application_count INTEGER NOT NULL CHECK (application_count BETWEEN 0 AND 9007199254740991),
    interval_digest TEXT NOT NULL CHECK (length(interval_digest)=64 AND interval_digest NOT GLOB '*[^0-9a-f]*'),
    moment_id TEXT NOT NULL CHECK (length(CAST(moment_id AS BLOB)) BETWEEN 1 AND 512),
    markdown_digest TEXT NOT NULL CHECK (length(markdown_digest)=64 AND markdown_digest NOT GLOB '*[^0-9a-f]*'),
    source_state_vector_digest TEXT NOT NULL CHECK (length(source_state_vector_digest)=64 AND source_state_vector_digest NOT GLOB '*[^0-9a-f]*'),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    host_coordinate_json TEXT NOT NULL CHECK (json_valid(host_coordinate_json)),
    recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms BETWEEN 0 AND 9007199254740991),
    settlement_kind TEXT NOT NULL DEFAULT 'ordinary' CHECK (settlement_kind IN ('ordinary','restore')),
    restore_operation_id TEXT,
    CHECK ((settlement_kind='ordinary' AND restore_operation_id IS NULL)
        OR (settlement_kind='restore' AND restore_operation_id IS NOT NULL)),
    UNIQUE (relay_database_namespace, restore_operation_id),
    FOREIGN KEY (relay_database_namespace, restore_operation_id)
        REFERENCES live_restore_fences(relay_database_namespace, operation_id) ON DELETE RESTRICT,
    UNIQUE (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, terminal_cursor),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE ydoc_owner_activation_sources (
    activation_id TEXT PRIMARY KEY,
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    source_moment_id TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    full_state_digest TEXT NOT NULL,
    descriptor_json TEXT NOT NULL CHECK (json_valid(descriptor_json)),
    FOREIGN KEY (lineage_claim_id) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (source_digest) REFERENCES blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (full_state_digest) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ydoc_owner_activation_source_document
    ON ydoc_owner_activation_sources(relay_database_namespace,workspace_id,version_id,object_id,lineage_claim_id);
CREATE TABLE ydoc_owner_base_sources (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    path TEXT NOT NULL,
    source_moment_id TEXT NOT NULL,
    source_blob_sha256 TEXT NOT NULL,
    source_byte_length INTEGER NOT NULL CHECK (source_byte_length >= 0),
    PRIMARY KEY (workspace_id, version_id, object_id, lineage_claim_id),
    FOREIGN KEY (workspace_id, version_id, object_id) REFERENCES ydoc_docs(workspace_id, version_id, object_id) ON DELETE CASCADE,
    FOREIGN KEY (lineage_claim_id) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (source_blob_sha256) REFERENCES blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_device_application_bindings (
    relay_database_namespace TEXT NOT NULL CHECK (length(CAST(relay_database_namespace AS BLOB)) > 0),
    workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) BETWEEN 1 AND 512),
    main_version_id TEXT NOT NULL CHECK (length(CAST(main_version_id AS BLOB)) BETWEEN 1 AND 512),
    object_id TEXT NOT NULL CHECK (length(CAST(object_id AS BLOB)) BETWEEN 1 AND 512),
    lineage_claim_id TEXT NOT NULL CHECK (length(CAST(lineage_claim_id AS BLOB)) BETWEEN 1 AND 512),
    current_path TEXT NOT NULL CHECK (length(CAST(current_path AS BLOB)) BETWEEN 1 AND 1024),
    selector_paths_json TEXT NOT NULL CHECK (json_valid(selector_paths_json)),
    restore_fence_generation INTEGER NOT NULL CHECK (restore_fence_generation BETWEEN 0 AND 9007199254740991),
    host_id TEXT NOT NULL CHECK (length(CAST(host_id AS BLOB)) BETWEEN 1 AND 1024),
    host_epoch INTEGER NOT NULL CHECK (host_epoch BETWEEN 1 AND 9007199254740991),
    instance_id TEXT NOT NULL CHECK (length(CAST(instance_id AS BLOB)) BETWEEN 1 AND 1024),
    connection_id TEXT NOT NULL CHECK (length(CAST(connection_id AS BLOB)) BETWEEN 1 AND 1024),
    available INTEGER NOT NULL CHECK (available IN (0, 1)), activation_id TEXT
    CHECK (length(CAST(activation_id AS BLOB)) BETWEEN 1 AND 1024),
    PRIMARY KEY (relay_database_namespace, workspace_id, main_version_id, object_id)
) STRICT;
CREATE INDEX live_device_bindings_document
    ON live_device_application_bindings(workspace_id, main_version_id, object_id);
CREATE TABLE live_device_application_first_seen (
    relay_database_namespace TEXT NOT NULL CHECK (length(CAST(relay_database_namespace AS BLOB)) > 0),
    workspace_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 9007199254740991),
    client_id INTEGER NOT NULL CHECK (client_id BETWEEN 0 AND 9007199254740991),
    start_clock INTEGER NOT NULL CHECK (start_clock BETWEEN 0 AND 4294967294),
    end_clock INTEGER NOT NULL CHECK (end_clock BETWEEN 1 AND 4294967295),
    CHECK (start_clock < end_clock),
    PRIMARY KEY (relay_database_namespace, workspace_id, delivery_id, ordinal),
    FOREIGN KEY (relay_database_namespace, workspace_id, delivery_id)
        REFERENCES live_device_update_applications(relay_database_namespace, workspace_id, delivery_id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX live_device_application_delivery_ranges
    ON live_device_application_first_seen(relay_database_namespace, delivery_id, ordinal);
CREATE TABLE live_audit_base_publications (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    base_blob_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    PRIMARY KEY (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id),
    FOREIGN KEY (workspace_id,origin_id,origin_seq)
      REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_audit_bases (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    record_digest TEXT NOT NULL,
    record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    base_blob_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id)
) STRICT;
CREATE TABLE live_audit_base_conflicts (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    record_digest TEXT NOT NULL,
    record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    base_blob_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY (workspace_id,origin_id,origin_seq),
    FOREIGN KEY (workspace_id,origin_id,origin_seq)
      REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE live_audit_record_manifests (
    record_digest TEXT PRIMARY KEY NOT NULL,
    manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
    update_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE INDEX live_audit_manifest_updates ON live_audit_record_manifests(update_sha256);
CREATE TABLE live_audit_pending_exports (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    after_event_count INTEGER NOT NULL CHECK(after_event_count BETWEEN 0 AND 9007199254740991),
    after_settlement_cursor INTEGER NOT NULL DEFAULT -1 CHECK(after_settlement_cursor BETWEEN -1 AND 9007199254740991),
    PRIMARY KEY(workspace_id,relay_database_namespace,main_version_id,object_id,lineage_claim_id)
) STRICT;
CREATE INDEX live_accepted_enrollment_streams ON live_accepted_checkpoints(workspace_id,event_count,relay_database_namespace,main_version_id,object_id,lineage_claim_id);
CREATE TABLE live_audit_settlements (
    settlement_id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    record_digest TEXT NOT NULL,
    record_json TEXT NOT NULL CHECK(json_valid(record_json)),
    markdown_digest TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_audit_settlement_publications (
    settlement_id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    relay_database_namespace TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    terminal_cursor INTEGER NOT NULL CHECK(terminal_cursor BETWEEN 0 AND 9007199254740991),
    markdown_digest TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    FOREIGN KEY(workspace_id,origin_id,origin_seq) REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX live_audit_settlement_export_stream ON live_audit_settlement_publications(workspace_id,relay_database_namespace,main_version_id,object_id,lineage_claim_id,terminal_cursor);
CREATE TABLE live_audit_settlement_conflicts (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    record_digest TEXT NOT NULL,
    record_json TEXT NOT NULL CHECK(json_valid(record_json)),
    markdown_digest TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY(workspace_id,origin_id,origin_seq),
    FOREIGN KEY(workspace_id,origin_id,origin_seq) REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE live_audit_record_chunks (
    record_digest TEXT NOT NULL REFERENCES live_audit_record_manifests(record_digest) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 1024),
    chunk_sha256 TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY(record_digest,ordinal)
) STRICT;
CREATE INDEX live_audit_chunk_roots ON live_audit_record_chunks(chunk_sha256);
CREATE TABLE live_audit_events (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    event_count INTEGER NOT NULL CHECK(event_count BETWEEN 1 AND 9007199254740991),
    record_digest TEXT NOT NULL REFERENCES live_audit_record_manifests(record_digest) ON DELETE RESTRICT,
    evidence_digest TEXT NOT NULL,
    journal_cursor INTEGER NOT NULL CHECK(journal_cursor BETWEEN 1 AND 9007199254740991),
    delivery_id TEXT NOT NULL,
    accepting_host_epoch INTEGER NOT NULL CHECK(accepting_host_epoch BETWEEN 1 AND 9007199254740991),
    restore_operation_id TEXT,
    restore_markdown_digest TEXT, canonical_version INTEGER NOT NULL DEFAULT 1 CHECK (canonical_version IN (1,2)), restore_generation INTEGER CHECK (restore_generation BETWEEN 0 AND 9007199254740991),
    CHECK ((restore_operation_id IS NULL AND restore_markdown_digest IS NULL) OR
           (restore_operation_id IS NOT NULL AND restore_markdown_digest IS NOT NULL)),
    PRIMARY KEY(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count),
    UNIQUE(relay_database_namespace,journal_cursor),
    UNIQUE(relay_database_namespace,delivery_id)
) STRICT;
CREATE INDEX live_audit_event_interval ON live_audit_events(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,journal_cursor);
CREATE TABLE live_audit_event_publications (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    event_count INTEGER NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    PRIMARY KEY(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count),
    FOREIGN KEY(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count)
      REFERENCES live_audit_events(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count) ON DELETE RESTRICT,
    FOREIGN KEY(workspace_id,origin_id,origin_seq) REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_audit_event_conflicts (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    record_digest TEXT NOT NULL REFERENCES live_audit_record_manifests(record_digest) ON DELETE RESTRICT,
    PRIMARY KEY(workspace_id,origin_id,origin_seq),
    FOREIGN KEY(workspace_id,origin_id,origin_seq) REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX replication_ydoc_content ON replication_log(workspace_id,
    json_extract(payload_json,'$.versionId'),json_extract(payload_json,'$.objectId'),
    json_extract(payload_json,'$.lineageClaimId'),json_extract(payload_json,'$.updateBlobSha256'),
    json_extract(payload_json,'$.path'),origin_id,origin_seq) WHERE op_kind='ydoc.update';
CREATE INDEX live_audit_settlement_moment ON live_audit_settlements(
    workspace_id, json_extract(record_json,'$.momentId'), markdown_digest
);
CREATE INDEX replication_log_moment ON replication_log(
    workspace_id, json_extract(payload_json,'$.momentId')
) WHERE op_kind='moment.append';
CREATE TABLE owner_pending_settlements (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    relay_namespace TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    terminal_cursor INTEGER NOT NULL CHECK (terminal_cursor >= 0),
    checked_sequence INTEGER NOT NULL DEFAULT 0 CHECK (checked_sequence >= 0),
    record_facts_json TEXT CHECK (record_facts_json IS NULL OR json_valid(record_facts_json)),
    applied INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0, 1)),
    report_id TEXT,
    PRIMARY KEY (workspace_id, origin_id, origin_seq),
    FOREIGN KEY (workspace_id, origin_id, origin_seq)
      REFERENCES replication_log(workspace_id, origin_id, origin_seq)
      ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX owner_pending_settlements_ready ON owner_pending_settlements(
    workspace_id, checked_sequence, terminal_cursor
);
CREATE INDEX owner_pending_settlements_report ON owner_pending_settlements(workspace_id, report_id);
CREATE TABLE owner_pending_settlement_blobs (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    role TEXT NOT NULL CHECK (role IN ('payload-before', 'payload-after', 'before')),
    text_sha256 TEXT REFERENCES blobs(sha256) ON DELETE RESTRICT,
    binary_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY (workspace_id, origin_id, origin_seq, role),
    CHECK ((text_sha256 IS NOT NULL) != (binary_sha256 IS NOT NULL)),
    FOREIGN KEY (workspace_id, origin_id, origin_seq)
      REFERENCES owner_pending_settlements(workspace_id, origin_id, origin_seq)
      ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX owner_pending_settlement_text_blobs
    ON owner_pending_settlement_blobs(text_sha256) WHERE text_sha256 IS NOT NULL;
CREATE INDEX owner_pending_settlement_binary_blobs
    ON owner_pending_settlement_blobs(binary_sha256) WHERE binary_sha256 IS NOT NULL;
CREATE TABLE relay_deferred_ops (
    workspace_id TEXT NOT NULL REFERENCES sync_identity(workspace_id) ON DELETE CASCADE,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK(origin_seq >= 0),
    replication_epoch TEXT NOT NULL,
    stream_identity TEXT NOT NULL,
    envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json)),
    retained_bytes INTEGER NOT NULL CHECK(retained_bytes > 0),
    checked_sequence INTEGER NOT NULL DEFAULT 0 CHECK(checked_sequence >= 0),
    report_id TEXT, relay_namespace TEXT
    CHECK (relay_namespace IS NULL OR length(CAST(relay_namespace AS BLOB)) > 0), ingress_kind TEXT NOT NULL DEFAULT 'legacy-unknown'
    CHECK (ingress_kind IN ('local','hosted','legacy-unknown')
      AND (ingress_kind <> 'hosted' OR (relay_namespace IS NOT NULL
        AND length(CAST(replication_epoch AS BLOB)) > 0 AND length(CAST(stream_identity AS BLOB)) > 0
        AND json_type(envelope_json,'$.relaySeq') IS 'integer'
        AND json_extract(envelope_json,'$.relaySeq') > 0))),
    PRIMARY KEY(workspace_id,origin_id,origin_seq)
) STRICT;
CREATE TABLE relay_deferred_blobs (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    is_text INTEGER NOT NULL CHECK(is_text IN (0,1)),
    text_sha256 TEXT REFERENCES blobs(sha256) ON DELETE RESTRICT,
    binary_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    CHECK ((is_text=1 AND text_sha256 IS NOT NULL AND text_sha256=sha256 AND binary_sha256 IS NULL)
        OR (is_text=0 AND binary_sha256 IS NOT NULL AND binary_sha256=sha256 AND text_sha256 IS NULL)),
    PRIMARY KEY(workspace_id,origin_id,origin_seq,sha256,is_text),
    FOREIGN KEY(workspace_id,origin_id,origin_seq)
        REFERENCES relay_deferred_ops(workspace_id,origin_id,origin_seq) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_relay_deferred_text_blob ON relay_deferred_blobs(text_sha256);
CREATE INDEX idx_relay_deferred_binary_blob ON relay_deferred_blobs(binary_sha256);
CREATE INDEX collection_records_by_object
    ON collection_records(workspace_id, version_id, object_id);
CREATE TABLE merged_moments (
    workspace_id TEXT    NOT NULL,
    moment_order INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, moment_order)
) STRICT;
CREATE TABLE automation_group_subscriptions (
    workspace_id  TEXT    NOT NULL,
    automation_id TEXT    NOT NULL,
    channel_id    TEXT    NOT NULL,
    starts_with   TEXT,
    created_at_ms INTEGER NOT NULL, frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
    PRIMARY KEY (workspace_id, automation_id, channel_id)
) STRICT;
CREATE INDEX idx_automation_group_subscriptions_channel
    ON automation_group_subscriptions(workspace_id, channel_id);
CREATE TABLE "automation_claims" (
    workspace_id          TEXT    NOT NULL,
    claim_id              TEXT    NOT NULL,
    automation_id         TEXT    NOT NULL,
    trigger_origin_id     TEXT,
    trigger_origin_seq    INTEGER,
    trigger_history_id    INTEGER,
    trigger_moment_order  INTEGER,
    trigger_key           TEXT,
    record_id             TEXT,
    collection_path       TEXT    NOT NULL,
    depth                 INTEGER NOT NULL CHECK (depth >= 0),
    state                 TEXT    NOT NULL
                          CHECK (state IN ('pending', 'running', 'done', 'failed')),
    attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    error                 TEXT,
    created_at_ms         INTEGER NOT NULL,
    updated_at_ms         INTEGER NOT NULL,
    change_kind           TEXT    NOT NULL DEFAULT 'changed'
                          CHECK (change_kind IN ('added', 'changed', 'removed', 'message',
                                                 'button', 'schedule')),
    author_origin_id      TEXT,
    actor_kind            TEXT
                          CHECK (actor_kind IS NULL OR actor_kind IN ('human', 'agent', 'automation')),
    on_behalf_of          TEXT,
    change_fields_json    TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(change_fields_json)),
    change_fields_omitted INTEGER NOT NULL DEFAULT 0 CHECK (change_fields_omitted >= 0),
    run                   INTEGER NOT NULL DEFAULT 1 CHECK (run >= 1),
    message_json          TEXT    CHECK (message_json IS NULL OR json_valid(message_json)), change_author_json TEXT CHECK (change_author_json IS NULL OR json_valid(change_author_json)), change_live_cursor INTEGER CHECK (change_live_cursor IS NULL OR change_live_cursor BETWEEN 1 AND 9007199254740991), expired INTEGER NOT NULL DEFAULT 0
    CHECK (expired IN (0, 1)), parent_claim_id TEXT,
    PRIMARY KEY (workspace_id, claim_id),
    CHECK ((trigger_origin_id IS NULL) = (trigger_origin_seq IS NULL)),
    CHECK ((trigger_origin_id IS NOT NULL) + (trigger_history_id IS NOT NULL)
           + (trigger_moment_order IS NOT NULL) + (trigger_key IS NOT NULL) = 1),
    CHECK ((trigger_key IS NOT NULL) = (change_kind IN ('message', 'button', 'schedule'))),
    CHECK ((record_id IS NULL) = (change_kind IN ('message', 'schedule'))),
    CHECK (message_json IS NULL OR change_kind = 'message')
) STRICT;
CREATE UNIQUE INDEX idx_automation_claims_trigger_coordinate
    ON automation_claims(workspace_id, automation_id, trigger_origin_id, trigger_origin_seq)
    WHERE trigger_origin_id IS NOT NULL;
CREATE UNIQUE INDEX idx_automation_claims_trigger_history
    ON automation_claims(workspace_id, automation_id, trigger_history_id)
    WHERE trigger_history_id IS NOT NULL;
CREATE UNIQUE INDEX idx_automation_claims_trigger_moment
    ON automation_claims(workspace_id, automation_id, trigger_moment_order, change_kind, record_id)
    WHERE trigger_moment_order IS NOT NULL;
CREATE UNIQUE INDEX idx_automation_claims_trigger_key
    ON automation_claims(workspace_id, automation_id, trigger_key)
    WHERE trigger_key IS NOT NULL;
CREATE INDEX idx_automation_claims_state
    ON automation_claims(workspace_id, state, created_at_ms, claim_id);
CREATE INDEX idx_automation_claims_automation
    ON automation_claims(workspace_id, automation_id, created_at_ms, claim_id);
CREATE UNIQUE INDEX idx_automation_claims_active_button
    ON automation_claims(workspace_id, automation_id, record_id)
    WHERE change_kind = 'button' AND state IN ('pending', 'running');
CREATE INDEX idx_automation_claims_press_key
    ON automation_claims(workspace_id, trigger_key)
    WHERE change_kind = 'button';
CREATE TABLE automation_presses (
    workspace_id  TEXT    NOT NULL,
    press_id      TEXT    NOT NULL,
    automation_id TEXT    NOT NULL,
    record_id     TEXT    NOT NULL,
    pressed_by    TEXT    NOT NULL,
    pressed_at_ms INTEGER NOT NULL,
    claim_id      TEXT    NOT NULL,
    PRIMARY KEY (workspace_id, press_id)
) STRICT;
CREATE INDEX automation_presses_by_claim ON automation_presses(workspace_id, claim_id);
CREATE INDEX automation_presses_by_time ON automation_presses(workspace_id, pressed_at_ms);
CREATE TABLE automation_schedule_marks (
    workspace_id  TEXT    NOT NULL,
    automation_id TEXT    NOT NULL,
    schedule_hash TEXT    NOT NULL,
    through_ms    INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, automation_id)
) STRICT;
CREATE TABLE remote_changes (
    workspace_id TEXT    NOT NULL PRIMARY KEY,
    applied      INTEGER NOT NULL CHECK (applied >= 0)
) STRICT;
CREATE TABLE share_direct_write_state (
    workspace_id      TEXT    NOT NULL,
    share_id          TEXT    NOT NULL,
    scanned_seq       INTEGER NOT NULL CHECK (scanned_seq >= -1),
    plan_seq          INTEGER CHECK (plan_seq IS NULL OR plan_seq >= -1),
    plan_more_pending INTEGER NOT NULL DEFAULT 0 CHECK (plan_more_pending IN (0, 1)),
    PRIMARY KEY (workspace_id, share_id)
) STRICT;
CREATE TABLE share_direct_write_marks (
    workspace_id      TEXT    NOT NULL,
    share_id          TEXT    NOT NULL,
    object_id         TEXT    NOT NULL,
    delivered_through INTEGER NOT NULL CHECK (delivered_through >= -1),
    decided_through   INTEGER NOT NULL CHECK (decided_through >= delivered_through), refusal_reason TEXT,
    PRIMARY KEY (workspace_id, share_id, object_id)
) STRICT;
CREATE TABLE share_direct_write_plan (
    workspace_id TEXT    NOT NULL,
    share_id     TEXT    NOT NULL,
    ordinal      INTEGER NOT NULL CHECK (ordinal >= 0),
    submit_id    TEXT    NOT NULL,
    changes_json TEXT    NOT NULL CHECK (json_valid(changes_json)),
    objects_json TEXT    NOT NULL CHECK (json_valid(objects_json)),
    result_json  TEXT    CHECK (result_json IS NULL OR json_valid(result_json)),
    PRIMARY KEY (workspace_id, share_id, ordinal)
) STRICT;
CREATE TABLE authored_create_intent (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), input_json TEXT NOT NULL, stage_id TEXT NOT NULL) STRICT;
CREATE TABLE automation_group_coverage (
    workspace_id  TEXT    NOT NULL,
    automation_id TEXT    NOT NULL,
    message_id    TEXT    NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, automation_id, message_id)
) STRICT;
CREATE INDEX idx_automation_group_coverage_created
    ON automation_group_coverage(workspace_id, created_at_ms);
CREATE TABLE automation_group_state (
    workspace_id        TEXT    NOT NULL PRIMARY KEY,
    generation          INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    imported_at_ms      INTEGER NOT NULL DEFAULT 0,
    floor_ms            INTEGER,
    ahead_skipped_at_ms INTEGER,
    late_skipped_at_ms  INTEGER
) STRICT;
CREATE TABLE materialization_displacements (
    displacement_id INTEGER PRIMARY KEY,
    job_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    target_path TEXT NOT NULL,
    displaced_name TEXT NOT NULL,
    expected_sha256 TEXT NOT NULL,
    content_sha256 TEXT,
    state TEXT NOT NULL CHECK (state IN ('open', 'kept')),
    displaced_sha256 TEXT,
    created_at_ms INTEGER NOT NULL,
    resolved_at_ms INTEGER,
    CHECK ((state = 'kept') = (resolved_at_ms IS NOT NULL))
) STRICT;
CREATE INDEX materialization_displacements_state
    ON materialization_displacements(state, job_id);
CREATE TABLE automation_retired_failures (
    workspace_id  TEXT    NOT NULL,
    automation_id TEXT    NOT NULL,
    failures      INTEGER NOT NULL CHECK (failures > 0),
    PRIMARY KEY (workspace_id, automation_id)
) STRICT;
CREATE INDEX idx_automation_claims_expiring
    ON automation_claims(workspace_id, updated_at_ms)
    WHERE state IN ('done', 'failed') AND expired = 0;
CREATE INDEX idx_automation_claims_failed
    ON automation_claims(workspace_id, automation_id, updated_at_ms, claim_id)
    WHERE state = 'failed' AND expired = 0;
CREATE INDEX idx_automation_claims_expired_schedule_keys
    ON automation_claims(workspace_id, automation_id)
    WHERE expired = 1 AND change_kind = 'schedule' AND substr(trigger_key, 1, 9) = 'schedule:';
CREATE INDEX idx_automation_claims_history
    ON automation_claims(workspace_id, automation_id, created_at_ms, claim_id)
    WHERE expired = 0;
CREATE TABLE "materialization_jobs" (
    job_id TEXT NOT NULL PRIMARY KEY,
    target_path TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    preimage_present INTEGER NOT NULL,
    preimage_sha256 TEXT,
    target_generation INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at_ms INTEGER NOT NULL,
    completed_at_ms INTEGER,
    operation TEXT NOT NULL DEFAULT 'write',
    workspace_id TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE INDEX idx_materialization_jobs_status ON materialization_jobs(status);
CREATE INDEX idx_materialization_jobs_workspace_path_status_generation
    ON materialization_jobs(workspace_id, target_path, status, target_generation);
CREATE INDEX idx_materialization_jobs_mutation_generation
    ON materialization_jobs(target_generation DESC)
    WHERE job_id NOT GLOB 'version-switch-mat_*'
      AND job_id NOT GLOB 'version-switch-secret-mat_*';
CREATE TRIGGER materialization_content_insert BEFORE INSERT ON materialization_jobs
WHEN NOT EXISTS (SELECT 1 FROM blobs WHERE sha256 = NEW.content_sha256)
 AND NOT EXISTS (SELECT 1 FROM binary_blobs WHERE sha256 = NEW.content_sha256)
BEGIN SELECT RAISE(ABORT, 'missing materialization content'); END;
CREATE TRIGGER materialization_content_update BEFORE UPDATE OF content_sha256 ON materialization_jobs
WHEN NOT EXISTS (SELECT 1 FROM blobs WHERE sha256 = NEW.content_sha256)
 AND NOT EXISTS (SELECT 1 FROM binary_blobs WHERE sha256 = NEW.content_sha256)
BEGIN SELECT RAISE(ABORT, 'missing materialization content'); END;
CREATE TRIGGER materialization_text_delete BEFORE DELETE ON blobs
WHEN EXISTS (SELECT 1 FROM materialization_jobs WHERE content_sha256 = OLD.sha256)
 AND NOT EXISTS (SELECT 1 FROM binary_blobs WHERE sha256 = OLD.sha256)
BEGIN SELECT RAISE(ABORT, 'referenced materialization content'); END;
CREATE TRIGGER materialization_text_update BEFORE UPDATE OF sha256 ON blobs
WHEN OLD.sha256 <> NEW.sha256
 AND EXISTS (SELECT 1 FROM materialization_jobs WHERE content_sha256 = OLD.sha256)
 AND NOT EXISTS (SELECT 1 FROM binary_blobs WHERE sha256 = OLD.sha256)
BEGIN SELECT RAISE(ABORT, 'referenced materialization content'); END;
CREATE TRIGGER materialization_binary_delete BEFORE DELETE ON binary_blobs
WHEN EXISTS (SELECT 1 FROM materialization_jobs WHERE content_sha256 = OLD.sha256)
 AND NOT EXISTS (SELECT 1 FROM blobs WHERE sha256 = OLD.sha256)
BEGIN SELECT RAISE(ABORT, 'referenced materialization content'); END;
CREATE TRIGGER materialization_binary_update BEFORE UPDATE OF sha256 ON binary_blobs
WHEN OLD.sha256 <> NEW.sha256
 AND EXISTS (SELECT 1 FROM materialization_jobs WHERE content_sha256 = OLD.sha256)
 AND NOT EXISTS (SELECT 1 FROM blobs WHERE sha256 = OLD.sha256)
BEGIN SELECT RAISE(ABORT, 'referenced materialization content'); END;
CREATE INDEX replication_log_moment_object ON replication_log( workspace_id,json_extract(payload_json,'$.versionId'), json_extract(payload_json,'$.objectId')) WHERE op_kind='moment.append';
CREATE TRIGGER ydoc_sharing_declined_claimed AFTER UPDATE OF lineage_claim_status ON ydoc_docs
WHEN NEW.lineage_claim_status != 'unclaimed' AND NEW.sharing_declined_json IS NOT NULL
BEGIN
    UPDATE ydoc_docs SET sharing_declined_json=NULL
    WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER ydoc_sharing_declined_deleted AFTER DELETE ON snapshots
BEGIN
    UPDATE ydoc_docs SET sharing_declined_json=NULL
    WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id
        AND sharing_declined_json IS NOT NULL;
END;
CREATE TABLE owner_ydoc_outboxes (
    outbox_id                 TEXT NOT NULL PRIMARY KEY,
    workspace_id              TEXT NOT NULL,
    main_version_id           TEXT NOT NULL,
    object_id                 TEXT NOT NULL,
    lineage_claim_id          TEXT NOT NULL,
    current_path              TEXT NOT NULL,
    selector_paths_json       TEXT NOT NULL CHECK (json_valid(selector_paths_json)),
    restore_fence_generation  INTEGER NOT NULL CHECK (restore_fence_generation >= 0),
    base_update_digest        TEXT NOT NULL,
    base_blob_digest          TEXT NOT NULL,
    base_byte_length          INTEGER NOT NULL CHECK (base_byte_length > 0),
    state                     TEXT NOT NULL CHECK (state IN ('active', 'sealed', 'quarantined')),
    pending_bytes             INTEGER NOT NULL CHECK (pending_bytes >= 0),
    oldest_entry_at_ms        INTEGER CHECK (oldest_entry_at_ms IS NULL OR oldest_entry_at_ms >= 0),
    next_sequence             INTEGER NOT NULL CHECK (next_sequence >= 1),
    quarantine_reason         TEXT,
    observed_binding_json     TEXT CHECK (
      observed_binding_json IS NULL OR json_valid(observed_binding_json)
    ),
    created_at_ms             INTEGER NOT NULL CHECK (created_at_ms >= 0), pending_entry_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_entry_count>=0), retry_delivery_id TEXT CHECK (retry_delivery_id IS NULL OR (state = 'quarantined' AND length(retry_delivery_id) > 0)), kept_checkpoint_digest TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT, recovery_checkpoint_digest TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT, recovery_checkpoint_cursor INTEGER CHECK ((recovery_checkpoint_cursor IS NULL) = (recovery_checkpoint_digest IS NULL) AND (recovery_checkpoint_cursor IS NULL OR recovery_checkpoint_cursor >= 0)),
    CHECK (
      (state = 'quarantined' AND quarantine_reason IS NOT NULL) OR
      (state != 'quarantined' AND quarantine_reason IS NULL AND observed_binding_json IS NULL)
    ),
    CHECK (
      (pending_bytes = 0 AND oldest_entry_at_ms IS NULL) OR
      (pending_bytes > 0 AND oldest_entry_at_ms IS NOT NULL)
    ),
    UNIQUE (workspace_id, main_version_id, object_id, lineage_claim_id, restore_fence_generation, current_path, selector_paths_json),
    FOREIGN KEY (base_blob_digest)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE owner_ydoc_outbox_entries (
    outbox_id                TEXT NOT NULL,
    sequence                 INTEGER NOT NULL CHECK (sequence >= 1),
    append_key               TEXT NOT NULL UNIQUE,
    delivery_id              TEXT NOT NULL UNIQUE,
    update_digest            TEXT NOT NULL,
    native_source_json       TEXT CHECK (native_source_json IS NULL OR json_valid(native_source_json)),
    accepted_receipt_json    TEXT CHECK (accepted_receipt_json IS NULL OR json_valid(accepted_receipt_json)),
    update_blob_digest       TEXT,
    byte_length              INTEGER NOT NULL CHECK (byte_length > 0),
    created_at_ms            INTEGER NOT NULL CHECK (created_at_ms >= 0),
    pending                  INTEGER NOT NULL CHECK (pending IN (0, 1)),
    result_pending_bytes     INTEGER NOT NULL CHECK (result_pending_bytes > 0),
    result_oldest_entry_at_ms INTEGER NOT NULL CHECK (result_oldest_entry_at_ms >= 0),
    result_state             TEXT NOT NULL CHECK (result_state IN ('active', 'sealed')),
    draft_binding_revision INTEGER CHECK (draft_binding_revision IS NULL OR (native_source_json IS NULL AND draft_binding_revision BETWEEN 1 AND 9007199254740991)),
    agent_declaration_json TEXT CHECK (agent_declaration_json IS NULL OR json_valid(agent_declaration_json)),
    automation_declaration_json TEXT CHECK (automation_declaration_json IS NULL OR json_valid(automation_declaration_json)),
    terminal_blob_digest TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    terminal_reason TEXT CHECK (terminal_reason IS NULL OR (length(terminal_reason) BETWEEN 1 AND 256 AND pending=0 AND accepted_receipt_json IS NULL)), person_edit INTEGER CHECK (person_edit IS NULL OR person_edit=1), agent_run_id TEXT
    CHECK (agent_run_id IS NULL OR (agent_declaration_json IS NOT NULL AND length(agent_run_id) > 0)), delivery_group INTEGER,
    CHECK (
      (pending = 1 AND update_blob_digest IS NOT NULL) OR
      (pending = 0 AND update_blob_digest IS NULL)
    ),
    PRIMARY KEY (outbox_id, sequence),
    FOREIGN KEY (outbox_id)
      REFERENCES owner_ydoc_outboxes(outbox_id) ON DELETE RESTRICT,
    FOREIGN KEY (update_blob_digest)
      REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE INDEX owner_ydoc_outbox_entries_pending ON owner_ydoc_outbox_entries(outbox_id,sequence) WHERE pending=1;
CREATE INDEX owner_ydoc_outbox_entries_by_digest ON owner_ydoc_outbox_entries(update_digest);
CREATE TABLE live_audit_projection_authors ( workspace_id TEXT NOT NULL, origin_id TEXT NOT NULL, origin_seq INTEGER NOT NULL, version_id TEXT NOT NULL, object_id TEXT NOT NULL, path TEXT NOT NULL, lineage_claim_id TEXT NOT NULL, author_json TEXT NOT NULL CHECK (json_valid(author_json) AND json_type(author_json)='array' AND json_array_length(author_json) BETWEEN 1 AND 1024 AND length(CAST(author_json AS BLOB))<=131072), moment_base_json TEXT, PRIMARY KEY(workspace_id,origin_id,origin_seq), FOREIGN KEY(workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE ) STRICT;
CREATE TABLE live_settlement_publication_states (
    settlement_id TEXT NOT NULL PRIMARY KEY
        REFERENCES live_device_settlements(settlement_id) ON DELETE CASCADE,
    state_blob_sha256 TEXT NOT NULL
        REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE TABLE live_settlement_publication_admissions (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    moment_id TEXT NOT NULL,
    admission_json TEXT NOT NULL,
    authors_json TEXT,
    fallback_origin_seq INTEGER,
    PRIMARY KEY (workspace_id, origin_id, origin_seq)
) STRICT;
CREATE TABLE live_settlement_attribution_unavailable (
    workspace_id TEXT NOT NULL,
    moment_id TEXT NOT NULL,
    settlement_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (workspace_id, moment_id)
) STRICT;
CREATE INDEX idx_moments_version_path_order ON moments(workspace_id,version_id,path,moment_order DESC) WHERE path GLOB 'assets/excalidraw/*';
CREATE TABLE "replication_pending_refusals" (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    op_kind TEXT NOT NULL,
    reason_code TEXT NOT NULL CHECK (reason_code IN ('invalid-input','document-artifact-recovery-failed')),
    reason_message TEXT NOT NULL,
    report_id TEXT,
    PRIMARY KEY(workspace_id,origin_id,origin_seq),
    FOREIGN KEY(workspace_id,origin_id,origin_seq)
      REFERENCES replication_log(workspace_id,origin_id,origin_seq)
      ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX replication_pending_refusals_by_report ON replication_pending_refusals(workspace_id,report_id);
CREATE TABLE ydoc_pending_artifacts (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    moment_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    last_attempt_state TEXT,
    PRIMARY KEY(workspace_id,version_id,object_id),
    FOREIGN KEY(workspace_id,version_id,object_id)
      REFERENCES ydoc_docs(workspace_id,version_id,object_id) ON DELETE CASCADE,
    FOREIGN KEY(workspace_id,moment_id)
      REFERENCES moments(workspace_id,moment_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX replication_ydoc_origin_document ON replication_log(workspace_id,
    json_extract(payload_json,'$.versionId'),json_extract(payload_json,'$.objectId'),origin_id,origin_seq)
    WHERE op_kind='ydoc.update';
CREATE TRIGGER ydoc_local_tail_retired AFTER UPDATE OF head_update_seq ON ydoc_docs
WHEN NEW.head_update_seq<OLD.head_update_seq
BEGIN
    UPDATE ydoc_docs SET last_local_update_seq=0 WHERE workspace_id=NEW.workspace_id
      AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER ydoc_recovery_mark_advanced BEFORE UPDATE OF origin_id,origin_seq ON ydoc_pending_artifacts
WHEN OLD.last_attempt_state IS NOT NULL
BEGIN
    DELETE FROM replication_pending_refusals WHERE workspace_id=OLD.workspace_id
      AND origin_id=OLD.origin_id AND origin_seq=OLD.origin_seq
      AND reason_code='document-artifact-recovery-failed';
END;
CREATE TRIGGER ydoc_recovery_text_repaired AFTER UPDATE OF text ON blobs
BEGIN
    UPDATE ydoc_pending_artifacts SET last_attempt_state=NULL WHERE last_attempt_state IS NOT NULL
      AND EXISTS(SELECT 1 FROM snapshots s WHERE s.workspace_id=ydoc_pending_artifacts.workspace_id
        AND s.version_id=ydoc_pending_artifacts.version_id AND s.object_id=ydoc_pending_artifacts.object_id
        AND s.blob_sha256=NEW.sha256);
END;
CREATE TRIGGER ydoc_recovery_blob_repaired AFTER UPDATE OF bytes ON binary_blobs
BEGIN
    UPDATE ydoc_pending_artifacts SET last_attempt_state=NULL WHERE last_attempt_state IS NOT NULL;
END;
CREATE TRIGGER ydoc_sharing_declined_head AFTER UPDATE ON snapshots
WHEN NEW.blob_sha256 IS NOT OLD.blob_sha256
    OR (NEW.latest_moment_id IS NOT OLD.latest_moment_id AND NEW.metadata_origin='restore')
BEGIN
    UPDATE ydoc_docs SET sharing_declined_json=NULL
    WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id
        AND file_export_lane NOT IN (1,2) AND sharing_declined_json IS NOT NULL;
END;
CREATE TRIGGER ydoc_sharing_declined_restore AFTER INSERT ON live_restore_fences
BEGIN
    UPDATE ydoc_docs SET sharing_declined_json=NULL
    WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id
        AND file_export_lane NOT IN (1,2) AND sharing_declined_json IS NOT NULL;
END;
CREATE TRIGGER ydoc_file_export_claimed AFTER UPDATE OF lineage_claim_status ON ydoc_docs
WHEN NEW.lineage_claim_status != 'unclaimed' AND NEW.file_export_lane != 0
BEGIN
    UPDATE ydoc_docs SET file_export_lane=0 WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER ydoc_file_export_deleted AFTER DELETE ON snapshots
BEGIN
    UPDATE ydoc_docs SET file_export_lane=3 WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id AND file_export_lane IN (1,2);
END;
CREATE TABLE live_audit_projection_contributions ( workspace_id TEXT NOT NULL, origin_id TEXT NOT NULL, origin_seq INTEGER NOT NULL, record_digest TEXT NOT NULL, author_json TEXT NOT NULL CHECK (json_valid(author_json) AND json_type(author_json)='array' AND json_array_length(author_json) BETWEEN 1 AND 1024 AND length(CAST(author_json AS BLOB))<=131072), PRIMARY KEY(workspace_id,origin_id,origin_seq,record_digest), FOREIGN KEY(workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE ) STRICT;
CREATE INDEX idx_chat_channels_page ON chat_channels(workspace_id, created_at_ms, channel_id);
CREATE INDEX idx_moments_history_time ON moments(workspace_id, version_id, recorded_at_ms, moment_order);
CREATE INDEX idx_moments_object_history_time ON moments(workspace_id, version_id, object_id, recorded_at_ms, moment_order);
CREATE TABLE capture_file_holds (workspace_id TEXT NOT NULL, source_version_id TEXT NOT NULL, object_id TEXT NOT NULL, path TEXT NOT NULL, observed_sha256 TEXT NOT NULL CHECK(length(observed_sha256)=64 AND observed_sha256 NOT GLOB '*[^0-9a-f]*'), observed_size INTEGER NOT NULL CHECK(observed_size>=0), reason TEXT NOT NULL CHECK(reason='ydoc-resolution-not-representable'), observed_at_ms INTEGER NOT NULL, attempt_count INTEGER NOT NULL CHECK(attempt_count>0), retry_requested INTEGER NOT NULL CHECK(retry_requested IN (0,1)), PRIMARY KEY(workspace_id,path), FOREIGN KEY(workspace_id,source_version_id) REFERENCES versions(workspace_id,version_id), FOREIGN KEY(workspace_id,object_id) REFERENCES file_objects(workspace_id,object_id)) STRICT;
CREATE TABLE replica_frontiers (
    workspace_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    log_cursor INTEGER NOT NULL CHECK (log_cursor BETWEEN 0 AND 9007199254740991),
    journal_cursor INTEGER NOT NULL CHECK (journal_cursor BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE TABLE replica_documents (
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL CHECK (length(lineage_claim_id)=64 AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'),
    relay_database_namespace TEXT NOT NULL,
    restore_generation INTEGER NOT NULL CHECK (restore_generation BETWEEN 1 AND 9007199254740991),
    event_count INTEGER NOT NULL CHECK (event_count BETWEEN 1 AND 9007199254740991),
    evidence_digest TEXT NOT NULL CHECK (length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
    journal_cursor INTEGER NOT NULL CHECK (journal_cursor BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY(workspace_id,main_version_id,object_id,lineage_claim_id)
) STRICT;
CREATE TABLE replica_first_seen (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL CHECK (length(lineage_claim_id)=64 AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'),
    client_id INTEGER NOT NULL CHECK (client_id BETWEEN 0 AND 9007199254740991),
    start_clock INTEGER NOT NULL CHECK (start_clock BETWEEN 0 AND 9007199254740991),
    end_clock INTEGER NOT NULL CHECK (end_clock BETWEEN 1 AND 9007199254740991 AND end_clock>start_clock),
    PRIMARY KEY(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,client_id,start_clock)
) STRICT;
CREATE TRIGGER owner_outbox_count_insert AFTER INSERT ON owner_ydoc_outbox_entries WHEN NEW.pending=1 BEGIN
    UPDATE owner_ydoc_outboxes SET pending_entry_count=pending_entry_count+1 WHERE outbox_id=NEW.outbox_id;
END;
CREATE TRIGGER owner_outbox_count_delete AFTER DELETE ON owner_ydoc_outbox_entries WHEN OLD.pending=1 BEGIN
    UPDATE owner_ydoc_outboxes SET pending_entry_count=pending_entry_count-1 WHERE outbox_id=OLD.outbox_id;
END;
CREATE TRIGGER owner_outbox_count_update AFTER UPDATE OF pending,outbox_id ON owner_ydoc_outbox_entries WHEN OLD.pending<>NEW.pending OR OLD.outbox_id<>NEW.outbox_id BEGIN
    UPDATE owner_ydoc_outboxes SET pending_entry_count=pending_entry_count-OLD.pending WHERE outbox_id=OLD.outbox_id;
    UPDATE owner_ydoc_outboxes SET pending_entry_count=pending_entry_count+NEW.pending WHERE outbox_id=NEW.outbox_id;
END;
CREATE TABLE owner_live_stops (
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    relay_database_namespace TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('requested','released')),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    requested_at_ms INTEGER NOT NULL CHECK (requested_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= requested_at_ms), copy_digest TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY(workspace_id,main_version_id,object_id),
    FOREIGN KEY(workspace_id,main_version_id,object_id) REFERENCES ydoc_docs(workspace_id,version_id,object_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_owner_live_stops_requested ON owner_live_stops(workspace_id,main_version_id,object_id) WHERE state='requested';
CREATE TABLE materialization_retained (
    displacement_id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    target_path TEXT NOT NULL,
    source_path TEXT NOT NULL UNIQUE,
    device TEXT NOT NULL,
    inode TEXT NOT NULL,
    digest TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    mtime TEXT NOT NULL,
    ctime TEXT NOT NULL,
    changed_at_ms INTEGER NOT NULL
, release_blocked TEXT CHECK (release_blocked IS NULL OR release_blocked = 'busy-check-unsupported')) STRICT;
CREATE INDEX materialization_retained_due ON materialization_retained(changed_at_ms);
CREATE INDEX materialization_retained_job ON materialization_retained(job_id);
CREATE TABLE materialization_displacement_reads (
    workspace_id TEXT NOT NULL,
    displacement_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    target_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes BLOB NOT NULL,
    observed_at_ms INTEGER NOT NULL,
    PRIMARY KEY(workspace_id, displacement_id, sha256)
) STRICT;
CREATE TABLE materialization_staging_locations (
    job_id TEXT PRIMARY KEY,
    directory TEXT NOT NULL
) STRICT;
CREATE INDEX idx_moments_operation_correlation ON moments(workspace_id, metadata_correlation_id);
CREATE TABLE hosted_replicas (
    workspace_id TEXT NOT NULL PRIMARY KEY REFERENCES sync_identity(workspace_id),
    scope_token TEXT CHECK (scope_token IS NULL OR length(scope_token) > 0),
    scope_generation INTEGER NOT NULL DEFAULT 0 CHECK (scope_generation >= 0),
    main_cursor INTEGER NOT NULL DEFAULT 0 CHECK (main_cursor >= 0),
    cursor_commits INTEGER NOT NULL DEFAULT 0 CHECK (cursor_commits >= 0),
    last_outbound_seq INTEGER NOT NULL DEFAULT -1 CHECK (last_outbound_seq >= -1),
    created_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE hosted_withheld_befores (
    workspace_id TEXT NOT NULL REFERENCES hosted_replicas(workspace_id) ON DELETE CASCADE,
    moment_id TEXT NOT NULL,
    before_object_id TEXT NOT NULL,
    before_path TEXT NOT NULL,
    before_sha256 TEXT NOT NULL,
    before_content_kind TEXT NOT NULL CHECK (before_content_kind IN ('text','binary')),
    PRIMARY KEY (workspace_id, moment_id),
    FOREIGN KEY (workspace_id, moment_id)
      REFERENCES moments(workspace_id, moment_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE hosted_deferred_ops (
    workspace_id TEXT NOT NULL REFERENCES hosted_replicas(workspace_id) ON DELETE CASCADE,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    object_id TEXT NOT NULL,
    relay_seq INTEGER NOT NULL CHECK (relay_seq > 0),
    PRIMARY KEY (workspace_id, origin_id, origin_seq),
    FOREIGN KEY (workspace_id, origin_id, origin_seq)
      REFERENCES relay_deferred_ops(workspace_id, origin_id, origin_seq) ON DELETE CASCADE
) STRICT;
CREATE INDEX hosted_deferred_ops_by_document ON hosted_deferred_ops(workspace_id, object_id, relay_seq);
CREATE TABLE hosted_retired_files (
    workspace_id TEXT NOT NULL REFERENCES hosted_replicas(workspace_id) ON DELETE CASCADE,
    path TEXT NOT NULL CHECK (length(path) > 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64), object_id TEXT CHECK (length(object_id) > 0),
    PRIMARY KEY (workspace_id, path)
) STRICT;
CREATE TABLE link_pending (
    pending_id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    queued_at_ms INTEGER NOT NULL,
    retry_after_ms INTEGER NOT NULL DEFAULT 0,
    UNIQUE(workspace_id, version_id, object_id)
) STRICT;
CREATE TABLE link_index_state (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    parser_generation INTEGER NOT NULL,
    seed_after_object_id TEXT NOT NULL DEFAULT '',
    seed_phase TEXT NOT NULL DEFAULT 'deferred' CHECK(seed_phase IN ('deferred','aliases','draining','ready')),
    seed_after_path TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(workspace_id, version_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE link_aliases (
    workspace_id TEXT NOT NULL, version_id TEXT NOT NULL,
    object_id TEXT NOT NULL, path TEXT NOT NULL,
    PRIMARY KEY(workspace_id,version_id,object_id,path),
    UNIQUE(workspace_id,version_id,path)
) STRICT;
CREATE TABLE link_sources (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    parser_generation INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('indexed','unindexed')),
    reason TEXT CHECK(reason IN ('byte-bound','parse-refused')),
    index_key TEXT NOT NULL,
    CHECK((status='indexed' AND reason IS NULL) OR (status='unindexed' AND reason IS NOT NULL)),
    PRIMARY KEY(workspace_id, version_id, object_id)
) STRICT;
CREATE INDEX link_sources_path ON link_sources(workspace_id, version_id, path, object_id);
CREATE TABLE links (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    index_key TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    literal TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('wikilink','markdown')),
    fragment TEXT,
    start_utf16 INTEGER NOT NULL,
    end_utf16 INTEGER NOT NULL,
    line INTEGER NOT NULL,
    snippet TEXT NOT NULL,
    PRIMARY KEY(workspace_id, version_id, object_id, index_key, ordinal)
) STRICT;
CREATE TABLE link_occurrence_keys (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    index_key TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    key_kind TEXT NOT NULL,
    key TEXT NOT NULL,
    PRIMARY KEY(workspace_id, version_id, object_id, index_key, ordinal, key_kind, key)
) STRICT;
CREATE INDEX link_occurrence_probe ON link_occurrence_keys(workspace_id, version_id, key_kind, key, object_id, ordinal);
CREATE TABLE link_target_keys (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    index_key TEXT NOT NULL,
    key_kind TEXT NOT NULL,
    key TEXT NOT NULL,
    PRIMARY KEY(workspace_id, version_id, object_id, index_key, key_kind, key)
) STRICT;
CREATE INDEX link_target_probe ON link_target_keys(workspace_id, version_id, key_kind, key, object_id);
CREATE TRIGGER link_snapshots_insert AFTER INSERT ON snapshots WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_snapshots_delete AFTER DELETE ON snapshots WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(OLD.workspace_id,OLD.version_id,OLD.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_snapshots_update AFTER UPDATE OF blob_sha256, binary_sha256, path, content_kind ON snapshots WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND (OLD.blob_sha256 IS NOT NEW.blob_sha256 OR OLD.binary_sha256 IS NOT NEW.binary_sha256 OR OLD.path IS NOT NEW.path OR OLD.content_kind IS NOT NEW.content_kind) AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(OLD.workspace_id,OLD.version_id,OLD.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_fork_base_snapshots_insert AFTER INSERT ON fork_base_snapshots WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_fork_base_snapshots_delete AFTER DELETE ON fork_base_snapshots WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(OLD.workspace_id,OLD.version_id,OLD.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_fork_base_snapshots_update AFTER UPDATE OF blob_sha256, binary_sha256, path, content_kind ON fork_base_snapshots WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND (OLD.blob_sha256 IS NOT NEW.blob_sha256 OR OLD.binary_sha256 IS NOT NEW.binary_sha256 OR OLD.path IS NOT NEW.path OR OLD.content_kind IS NOT NEW.content_kind) AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(OLD.workspace_id,OLD.version_id,OLD.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_path_aliases_insert AFTER INSERT ON path_aliases WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id),'ready')<>'deferred' BEGIN INSERT INTO link_aliases(workspace_id,version_id,object_id,path) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,NEW.path) ON CONFLICT(workspace_id,version_id,path) DO UPDATE SET object_id=excluded.object_id; INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_path_aliases_delete AFTER DELETE ON path_aliases WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id),'ready')<>'deferred' BEGIN DELETE FROM link_aliases WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND path=OLD.path; INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(OLD.workspace_id,OLD.version_id,OLD.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_path_aliases_update AFTER UPDATE OF path, object_id ON path_aliases WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND (OLD.path IS NOT NEW.path OR OLD.object_id IS NOT NEW.object_id) AND COALESCE((SELECT seed_phase FROM link_index_state WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id),'ready')<>'deferred' BEGIN DELETE FROM link_aliases WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND path=OLD.path; INSERT INTO link_aliases(workspace_id,version_id,object_id,path) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,NEW.path) ON CONFLICT(workspace_id,version_id,path) DO UPDATE SET object_id=excluded.object_id; INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(OLD.workspace_id,OLD.version_id,OLD.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) VALUES(NEW.workspace_id,NEW.version_id,NEW.object_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1,queued_at_ms=excluded.queued_at_ms,retry_after_ms=0; END;
CREATE TRIGGER link_version_delete AFTER DELETE ON versions WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 DELETE FROM link_index_state WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id;
END;
CREATE TRIGGER link_version_insert AFTER INSERT ON versions WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO link_index_state(workspace_id,version_id,parser_generation) VALUES(NEW.workspace_id,NEW.version_id,1);
END;
CREATE TABLE link_gc (
 workspace_id TEXT NOT NULL, version_id TEXT NOT NULL, object_id TEXT NOT NULL, index_key TEXT NOT NULL,
 PRIMARY KEY(workspace_id,version_id,object_id,index_key)
) STRICT;
CREATE TRIGGER link_seed_completed AFTER DELETE ON link_pending
 WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND NOT EXISTS(SELECT 1 FROM link_pending WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id)
 BEGIN UPDATE link_index_state SET seed_phase='ready',seed_after_path=''
 WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND seed_phase='draining'; END;
CREATE TRIGGER sync_identity_change_abandons_ordinary_pull
AFTER UPDATE OF origin_id,replication_epoch,stream_identity ON sync_identity
WHEN NEW.ordinary_pull_token IS NOT NULL
  AND (OLD.origin_id IS NOT NEW.origin_id OR OLD.replication_epoch IS NOT NEW.replication_epoch
    OR OLD.stream_identity IS NOT NEW.stream_identity)
BEGIN
    UPDATE sync_identity SET ordinary_pull_token=NULL WHERE workspace_id=NEW.workspace_id;
END;
CREATE INDEX idx_engine_requests_kind ON engine_requests(kind,request_id);
CREATE TABLE history_undo_plans (request_id TEXT PRIMARY KEY REFERENCES engine_requests(request_id), workspace_id TEXT NOT NULL, version_id TEXT NOT NULL, operation_id TEXT NOT NULL, author_json TEXT, plan_json TEXT NOT NULL CHECK(json_valid(plan_json)), attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, errors_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(errors_json)), UNIQUE(workspace_id,operation_id)) STRICT;
CREATE INDEX idx_engine_search_files_key ON engine_search_files_fts_content(c0,c1,c2);
CREATE TABLE ydoc_files_seen (
    workspace_id TEXT NOT NULL,
    version_id   TEXT NOT NULL,
    object_id    TEXT NOT NULL,
    PRIMARY KEY (workspace_id, version_id, object_id),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX conversation_file_link_alias ON path_aliases(workspace_id,version_id,object_id,path);
CREATE TABLE chat_conversation_file_link_state (
 request_id INTEGER PRIMARY KEY AUTOINCREMENT,
 seed_turn INTEGER NOT NULL DEFAULT 0,
 workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,
 seed_thread TEXT NOT NULL DEFAULT '', seed_message TEXT NOT NULL DEFAULT '',
 seed_time INTEGER NOT NULL DEFAULT 9223372036854775807, seed_done INTEGER NOT NULL DEFAULT 1,
 retry_at_ms INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
 seed_after TEXT NOT NULL DEFAULT '',
 seed_phase TEXT NOT NULL DEFAULT 'scan' CHECK(seed_phase IN ('scan','ready')),
 legacy INTEGER NOT NULL DEFAULT 0 CHECK(legacy IN (0,1)),
 UNIQUE(workspace_id,channel_id)
) STRICT;
CREATE INDEX conversation_file_link_seed ON chat_conversation_file_link_state(seed_turn,request_id) WHERE seed_phase='scan';
CREATE TABLE chat_conversation_file_links (
 workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL, file_key TEXT NOT NULL,
 attachment_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
 mentioned_at_ms INTEGER NOT NULL,
 invalid INTEGER NOT NULL DEFAULT 0 CHECK(invalid IN (0,1)),
 PRIMARY KEY(workspace_id,channel_id,file_key)
) STRICT, WITHOUT ROWID;
CREATE INDEX conversation_file_links_page ON chat_conversation_file_links
 (workspace_id,channel_id,mentioned_at_ms DESC,attachment_id DESC,file_key DESC) WHERE invalid=0;
CREATE INDEX conversation_file_links_thread ON chat_conversation_file_links(workspace_id,channel_id,thread_id,file_key);
CREATE TABLE chat_conversation_file_link_work (
 work_id INTEGER PRIMARY KEY AUTOINCREMENT,
 workspace_id TEXT NOT NULL, channel_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('file','thread','reset')), key TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0, phase INTEGER NOT NULL DEFAULT 0,
 after_message TEXT NOT NULL DEFAULT '', after_time INTEGER NOT NULL DEFAULT 9223372036854775807,
 after_id TEXT NOT NULL DEFAULT '',
 retry_at_ms INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
 UNIQUE(workspace_id,channel_id,kind,key)
) STRICT;
CREATE INDEX conversation_file_link_schedule ON chat_conversation_file_link_work(phase,work_id);
CREATE INDEX conversation_file_link_seed_threads ON chat_threads(workspace_id,channel_id,thread_id);
CREATE VIEW chat_conversation_file_link_candidates AS
 SELECT a.*,t.channel_id FROM chat_attachments a
 JOIN chat_messages m ON m.workspace_id=a.workspace_id AND m.thread_id=a.thread_id AND m.message_id=a.message_id
 JOIN chat_threads t ON t.workspace_id=a.workspace_id AND t.thread_id=a.thread_id
 JOIN chat_channels ch ON ch.workspace_id=t.workspace_id AND ch.channel_id=t.channel_id
 WHERE NOT EXISTS(SELECT 1 FROM chat_channel_placeholders p WHERE p.workspace_id=t.workspace_id AND p.channel_id=t.channel_id);
CREATE TRIGGER conversation_file_link_added AFTER INSERT ON chat_conversation_file_links BEGIN
 UPDATE chat_conversation_file_link_state SET revision=revision+1 WHERE workspace_id=NEW.workspace_id AND channel_id=NEW.channel_id;
END;
CREATE TRIGGER conversation_file_link_changed AFTER UPDATE ON chat_conversation_file_links
 WHEN OLD.attachment_id IS NOT NEW.attachment_id OR OLD.invalid<>NEW.invalid OR OLD.mentioned_at_ms<>NEW.mentioned_at_ms BEGIN
 UPDATE chat_conversation_file_link_state SET revision=revision+1 WHERE workspace_id=NEW.workspace_id AND channel_id=NEW.channel_id;
END;
CREATE TRIGGER conversation_file_link_removed AFTER DELETE ON chat_conversation_file_links BEGIN
 UPDATE chat_conversation_file_link_state SET revision=revision+1 WHERE workspace_id=OLD.workspace_id AND channel_id=OLD.channel_id;
END;
CREATE TRIGGER conversation_file_link_work_added AFTER INSERT ON chat_conversation_file_link_work BEGIN
 UPDATE chat_conversation_file_links SET invalid=1 WHERE NEW.kind='file' AND workspace_id=NEW.workspace_id AND channel_id=NEW.channel_id AND file_key=NEW.key AND invalid=0;
 UPDATE chat_conversation_file_link_state SET revision=revision+1,
 seed_phase=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 'scan' ELSE seed_phase END,
 seed_after=CASE WHEN legacy=1 OR NEW.kind='reset' THEN '' ELSE seed_after END,
 seed_thread=CASE WHEN legacy=1 OR NEW.kind='reset' THEN '' ELSE seed_thread END,
 seed_message=CASE WHEN legacy=1 OR NEW.kind='reset' THEN '' ELSE seed_message END,
 seed_time=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 9223372036854775807 ELSE seed_time END,
 seed_done=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 1 ELSE seed_done END,
 retry_at_ms=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 0 ELSE retry_at_ms END,
 failures=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 0 ELSE failures END,
 legacy=0 WHERE NEW.kind<>'file' AND workspace_id=NEW.workspace_id AND channel_id=NEW.channel_id;
END;
CREATE TRIGGER conversation_file_link_work_replaced AFTER UPDATE OF revision ON chat_conversation_file_link_work WHEN NEW.revision<>OLD.revision BEGIN
 UPDATE chat_conversation_file_links SET invalid=1 WHERE NEW.kind='file' AND workspace_id=NEW.workspace_id AND channel_id=NEW.channel_id AND file_key=NEW.key AND invalid=0;
 UPDATE chat_conversation_file_link_state SET revision=revision+1,
 seed_phase=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 'scan' ELSE seed_phase END,
 seed_after=CASE WHEN legacy=1 OR NEW.kind='reset' THEN '' ELSE seed_after END,
 seed_thread=CASE WHEN legacy=1 OR NEW.kind='reset' THEN '' ELSE seed_thread END,
 seed_message=CASE WHEN legacy=1 OR NEW.kind='reset' THEN '' ELSE seed_message END,
 seed_time=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 9223372036854775807 ELSE seed_time END,
 seed_done=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 1 ELSE seed_done END,
 retry_at_ms=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 0 ELSE retry_at_ms END,
 failures=CASE WHEN legacy=1 OR NEW.kind='reset' THEN 0 ELSE failures END,
 legacy=0 WHERE NEW.kind<>'file' AND workspace_id=NEW.workspace_id AND channel_id=NEW.channel_id;
END;
CREATE TRIGGER conversation_file_link_attachment_added AFTER INSERT ON chat_attachments WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_links(workspace_id,channel_id,file_key,attachment_id,thread_id,message_id,mentioned_at_ms)
 SELECT a.workspace_id,a.channel_id,a.object_id,a.attachment_id,a.thread_id,a.message_id,a.created_at_ms
 FROM chat_conversation_file_link_candidates a JOIN chat_conversation_file_link_state s ON s.workspace_id=a.workspace_id AND s.channel_id=a.channel_id
 WHERE a.workspace_id=NEW.workspace_id AND a.attachment_id=NEW.attachment_id AND a.object_id IS NOT NULL
 ON CONFLICT(workspace_id,channel_id,file_key) DO UPDATE SET
 attachment_id=excluded.attachment_id,thread_id=excluded.thread_id,message_id=excluded.message_id,
 mentioned_at_ms=excluded.mentioned_at_ms,invalid=0
 WHERE (excluded.mentioned_at_ms,excluded.attachment_id)>(chat_conversation_file_links.mentioned_at_ms,chat_conversation_file_links.attachment_id);
 UPDATE chat_conversation_file_link_work SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='' WHERE workspace_id=NEW.workspace_id AND kind='file' AND key=NEW.object_id AND channel_id IN (SELECT channel_id FROM chat_conversation_file_link_candidates WHERE workspace_id=NEW.workspace_id AND attachment_id=NEW.attachment_id);
 UPDATE chat_conversation_file_link_state SET legacy=1 WHERE (workspace_id,channel_id) IN
 (SELECT workspace_id,channel_id FROM chat_conversation_file_link_candidates WHERE workspace_id=NEW.workspace_id AND attachment_id=NEW.attachment_id AND object_id IS NULL);
END;
CREATE TRIGGER conversation_file_link_attachment_removed BEFORE DELETE ON chat_attachments WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'file',OLD.object_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND OLD.object_id IS NOT NULL AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=OLD.workspace_id AND t.thread_id=OLD.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'thread',OLD.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND OLD.object_id IS NULL AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=OLD.workspace_id AND t.thread_id=OLD.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_attachment_changed AFTER UPDATE ON chat_attachments WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'file',OLD.object_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND OLD.object_id IS NOT NULL AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=OLD.workspace_id AND t.thread_id=OLD.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'thread',OLD.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND OLD.object_id IS NULL AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=OLD.workspace_id AND t.thread_id=OLD.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
 INSERT INTO chat_conversation_file_links(workspace_id,channel_id,file_key,attachment_id,thread_id,message_id,mentioned_at_ms)
 SELECT a.workspace_id,a.channel_id,a.object_id,a.attachment_id,a.thread_id,a.message_id,a.created_at_ms
 FROM chat_conversation_file_link_candidates a JOIN chat_conversation_file_link_state s ON s.workspace_id=a.workspace_id AND s.channel_id=a.channel_id
 WHERE a.workspace_id=NEW.workspace_id AND a.attachment_id=NEW.attachment_id AND a.object_id IS NOT NULL
 ON CONFLICT(workspace_id,channel_id,file_key) DO UPDATE SET
 attachment_id=excluded.attachment_id,thread_id=excluded.thread_id,message_id=excluded.message_id,
 mentioned_at_ms=excluded.mentioned_at_ms,invalid=0
 WHERE (excluded.mentioned_at_ms,excluded.attachment_id)>(chat_conversation_file_links.mentioned_at_ms,chat_conversation_file_links.attachment_id);
 UPDATE chat_conversation_file_link_work SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='' WHERE workspace_id=NEW.workspace_id AND kind='file' AND key=NEW.object_id AND channel_id IN (SELECT channel_id FROM chat_conversation_file_link_candidates WHERE workspace_id=NEW.workspace_id AND attachment_id=NEW.attachment_id);
 UPDATE chat_conversation_file_link_state SET legacy=1 WHERE (workspace_id,channel_id) IN
 (SELECT workspace_id,channel_id FROM chat_conversation_file_link_candidates WHERE workspace_id=NEW.workspace_id AND attachment_id=NEW.attachment_id AND object_id IS NULL);
END;
CREATE TRIGGER conversation_file_link_thread_insert AFTER INSERT ON chat_threads WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT NEW.workspace_id,NEW.channel_id,'thread',NEW.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=NEW.workspace_id AND s.channel_id=NEW.channel_id AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=NEW.workspace_id AND a.thread_id=NEW.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_thread_delete BEFORE DELETE ON chat_threads WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,OLD.channel_id,'thread',OLD.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND s.channel_id=OLD.channel_id AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=OLD.workspace_id AND a.thread_id=OLD.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_thread_update BEFORE UPDATE ON chat_threads WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND (OLD.workspace_id IS NOT NEW.workspace_id OR OLD.thread_id IS NOT NEW.thread_id OR OLD.channel_id IS NOT NEW.channel_id) BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,OLD.channel_id,'thread',OLD.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND s.channel_id=OLD.channel_id AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=OLD.workspace_id AND a.thread_id=OLD.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT NEW.workspace_id,NEW.channel_id,'thread',NEW.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=NEW.workspace_id AND s.channel_id=NEW.channel_id AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=NEW.workspace_id AND a.thread_id=NEW.thread_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_chat_channels_delete AFTER DELETE ON chat_channels WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,OLD.channel_id,'reset','' FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND s.channel_id=OLD.channel_id
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_chat_channels_insert AFTER INSERT ON chat_channels WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT NEW.workspace_id,NEW.channel_id,'reset','' FROM chat_conversation_file_link_state s WHERE s.workspace_id=NEW.workspace_id AND s.channel_id=NEW.channel_id
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_chat_channel_placeholders_insert AFTER INSERT ON chat_channel_placeholders WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT NEW.workspace_id,NEW.channel_id,'reset','' FROM chat_conversation_file_link_state s WHERE s.workspace_id=NEW.workspace_id AND s.channel_id=NEW.channel_id
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_chat_channel_placeholders_delete AFTER DELETE ON chat_channel_placeholders WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,OLD.channel_id,'reset','' FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND s.channel_id=OLD.channel_id
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE INDEX idx_materialization_jobs_pending_delete_preimage ON materialization_jobs(workspace_id, preimage_sha256) WHERE status = 'pending' AND operation = 'delete';
CREATE INDEX materialization_retained_blocked ON materialization_retained(workspace_id, release_blocked, size) WHERE release_blocked IS NOT NULL;
CREATE TABLE live_accepted_reader_history (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    may_have_reader INTEGER NOT NULL CHECK (may_have_reader IN (0,1)),
    PRIMARY KEY (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id)
) STRICT;
CREATE TABLE "chat_messages" (
    workspace_id              TEXT    NOT NULL,
    thread_id                 TEXT    NOT NULL,
    message_order             INTEGER NOT NULL,
    message_id                TEXT    NOT NULL,
    author_kind               TEXT    NOT NULL
                              CHECK (author_kind IN ('human', 'agent', 'automation', 'link')),
    author_display_name       TEXT    NOT NULL,
    author_user_id            TEXT,
    parent_message_id         TEXT,
    origin                    TEXT,
    body                      TEXT    NOT NULL,
    created_at_ms             INTEGER NOT NULL,
    author_owner_display_name TEXT,
    automation_id             TEXT,
    chain_depth               INTEGER CHECK (chain_depth IS NULL OR chain_depth >= 1),
    author_actor_key          TEXT CHECK (author_actor_key IS NULL OR json_valid(author_actor_key)),
    link_grant_id             TEXT,
    link_principal_id         TEXT, author_agent_id TEXT
    CHECK (author_agent_id IS NULL OR author_kind = 'agent'), author_reported TEXT
    CHECK (author_reported IS NULL OR (author_kind = 'agent' AND json_valid(author_reported))), agent_connection_id TEXT
    CHECK (agent_connection_id IS NULL OR (author_kind = 'link' AND link_principal_id IS NOT NULL
        AND length(agent_connection_id) > 0)), personal_agent_connection_id TEXT
    CHECK (personal_agent_connection_id IS NULL OR (author_kind = 'agent'
        AND author_agent_id IS NOT NULL AND author_agent_id GLOB 'p-*'
        AND length(personal_agent_connection_id) > 0)), work TEXT
    CHECK (work IS NULL OR (author_kind = 'agent' AND json_valid(work))), deleted_at_ms INTEGER
    CHECK (deleted_at_ms IS NULL OR body = ''),
    PRIMARY KEY (workspace_id, message_id),
    UNIQUE (workspace_id, thread_id, message_order),
    FOREIGN KEY (workspace_id, thread_id)
      REFERENCES chat_threads(workspace_id, thread_id) ON DELETE CASCADE,
    CHECK ((automation_id IS NULL) = (chain_depth IS NULL)),
    CHECK (automation_id IS NULL OR author_kind = 'automation'),
    CHECK ((author_kind = 'link') = (link_grant_id IS NOT NULL)),
    CHECK ((link_grant_id IS NULL) = (link_principal_id IS NULL)),
    CHECK (author_kind <> 'link' OR (author_user_id IS NULL AND author_owner_display_name IS NULL
                                     AND origin IS NULL AND author_actor_key IS NULL))
) STRICT;
CREATE INDEX idx_chat_messages_thread_order
    ON chat_messages(workspace_id, thread_id, message_order);
CREATE INDEX idx_chat_messages_thread_created
    ON chat_messages(workspace_id, thread_id, created_at_ms, message_id);
CREATE INDEX idx_chat_messages_workspace_created
    ON chat_messages(workspace_id, created_at_ms, message_id);
CREATE INDEX idx_chat_messages_author_feed
    ON chat_messages(workspace_id, author_user_id, author_kind, created_at_ms DESC, message_id DESC);
CREATE TRIGGER conversation_file_link_message_insert AFTER INSERT ON chat_messages WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_links(workspace_id,channel_id,file_key,attachment_id,thread_id,message_id,mentioned_at_ms)
 SELECT a.workspace_id,a.channel_id,a.object_id,a.attachment_id,a.thread_id,a.message_id,a.created_at_ms
 FROM chat_conversation_file_link_candidates a JOIN chat_conversation_file_link_state s ON s.workspace_id=a.workspace_id AND s.channel_id=a.channel_id
 WHERE a.workspace_id=NEW.workspace_id AND a.thread_id=NEW.thread_id AND a.message_id=NEW.message_id AND a.object_id IS NOT NULL
 ON CONFLICT(workspace_id,channel_id,file_key) DO UPDATE SET
 attachment_id=excluded.attachment_id,thread_id=excluded.thread_id,message_id=excluded.message_id,
 mentioned_at_ms=excluded.mentioned_at_ms,invalid=0
 WHERE (excluded.mentioned_at_ms,excluded.attachment_id)>(chat_conversation_file_links.mentioned_at_ms,chat_conversation_file_links.attachment_id);
 UPDATE chat_conversation_file_link_work SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='' WHERE workspace_id=NEW.workspace_id AND kind='file' AND key IN (SELECT object_id FROM chat_attachments WHERE workspace_id=NEW.workspace_id AND thread_id=NEW.thread_id AND message_id=NEW.message_id AND object_id IS NOT NULL) AND channel_id IN (SELECT channel_id FROM chat_conversation_file_link_candidates WHERE workspace_id=NEW.workspace_id AND thread_id=NEW.thread_id AND message_id=NEW.message_id);
 UPDATE chat_conversation_file_link_state SET legacy=1 WHERE (workspace_id,channel_id) IN
 (SELECT workspace_id,channel_id FROM chat_conversation_file_link_candidates WHERE workspace_id=NEW.workspace_id AND thread_id=NEW.thread_id AND message_id=NEW.message_id AND object_id IS NULL);
END;
CREATE TRIGGER conversation_file_link_message_delete BEFORE DELETE ON chat_messages WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'file',a.object_id FROM chat_attachments a
 JOIN chat_threads t ON t.workspace_id=a.workspace_id AND t.thread_id=a.thread_id
 JOIN chat_conversation_file_link_state s ON s.workspace_id=t.workspace_id AND s.channel_id=t.channel_id
 WHERE a.workspace_id=OLD.workspace_id AND a.thread_id=OLD.thread_id AND a.message_id=OLD.message_id AND a.object_id IS NOT NULL GROUP BY a.object_id
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'thread',OLD.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=OLD.workspace_id AND t.thread_id=OLD.thread_id) AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=OLD.workspace_id AND a.thread_id=OLD.thread_id AND a.message_id=OLD.message_id AND a.object_id IS NULL)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TRIGGER conversation_file_link_message_update BEFORE UPDATE OF workspace_id,thread_id,message_id ON chat_messages WHEN (SELECT store_role FROM engine_ownership WHERE rowid_guard=1)='owner' AND (OLD.workspace_id IS NOT NEW.workspace_id OR OLD.thread_id IS NOT NEW.thread_id OR OLD.message_id IS NOT NEW.message_id) BEGIN
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT OLD.workspace_id,s.channel_id,'thread',OLD.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=OLD.workspace_id AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=OLD.workspace_id AND t.thread_id=OLD.thread_id) AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=OLD.workspace_id AND a.thread_id=OLD.thread_id AND a.message_id=OLD.message_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
 INSERT INTO chat_conversation_file_link_work(workspace_id,channel_id,kind,key)
 SELECT NEW.workspace_id,s.channel_id,'thread',NEW.thread_id FROM chat_conversation_file_link_state s WHERE s.workspace_id=NEW.workspace_id AND s.channel_id=(SELECT t.channel_id FROM chat_threads t WHERE t.workspace_id=NEW.workspace_id AND t.thread_id=NEW.thread_id) AND EXISTS(SELECT 1 FROM chat_attachments a WHERE a.workspace_id=NEW.workspace_id AND a.thread_id=NEW.thread_id AND a.message_id=NEW.message_id)
 ON CONFLICT(workspace_id,channel_id,kind,key) DO UPDATE SET revision=revision+1,retry_at_ms=0,failures=0,phase=0,after_message='',after_time=9223372036854775807,after_id='';
END;
CREATE TABLE "chat_mentions" (
    workspace_id  TEXT    NOT NULL,
    thread_id     TEXT    NOT NULL,
    message_id    TEXT    NOT NULL,
    handle        TEXT    NOT NULL,
    author_kind   TEXT    NOT NULL CHECK (author_kind IN ('human', 'agent', 'automation', 'link')),
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, message_id, handle)
) STRICT;
CREATE INDEX idx_chat_mentions_handle
    ON chat_mentions(workspace_id, handle, created_at_ms, message_id);
CREATE TABLE owner_ydoc_outbox_refusals ( outbox_id TEXT NOT NULL REFERENCES owner_ydoc_outboxes(outbox_id) ON DELETE CASCADE, delivery_id TEXT NOT NULL CHECK (length(delivery_id) > 0), refusal_key TEXT NOT NULL CHECK (length(refusal_key) > 0), PRIMARY KEY (outbox_id, refusal_key)) STRICT;
CREATE UNIQUE INDEX idx_chat_channels_agent
    ON chat_channels(workspace_id, agent_id) WHERE agent_id IS NOT NULL;
CREATE TABLE "chat_dispatch_ledger" (
    workspace_id       TEXT    NOT NULL,
    trigger_message_id TEXT    NOT NULL,
    agent_id           TEXT    NOT NULL,
    thread_id          TEXT    NOT NULL,
    state              TEXT    NOT NULL CHECK (state IN ('pending', 'running', 'done', 'failed')),
    run_id             TEXT,
    failure_reason     TEXT,
    attempt_count      INTEGER NOT NULL DEFAULT 0,
    created_at_ms      INTEGER NOT NULL,
    updated_at_ms      INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, trigger_message_id, agent_id)
) STRICT;
CREATE INDEX idx_chat_dispatch_ledger_state
    ON chat_dispatch_ledger(workspace_id, state, created_at_ms, trigger_message_id);
CREATE TABLE "chat_agent_read_state" (
    workspace_id            TEXT    NOT NULL,
    agent_id                TEXT    NOT NULL,
    thread_id               TEXT    NOT NULL,
    last_read_created_at_ms INTEGER NOT NULL,
    last_read_message_id    TEXT    NOT NULL,
    revision                INTEGER NOT NULL,
    updated_at_ms           INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, agent_id, thread_id)
) STRICT;
CREATE INDEX idx_chat_threads_channel_lane_created ON chat_threads(workspace_id, channel_id, lane, created_at_ms, thread_id);
CREATE INDEX idx_chat_messages_thread_top_created ON chat_messages(workspace_id, thread_id, created_at_ms, message_id) WHERE parent_message_id IS NULL;
CREATE INDEX replication_log_conflict_resolution ON replication_log(workspace_id) WHERE op_kind='conflict.resolve';
CREATE TABLE markdown_write_obligations (
    obligation_order INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN (
        'session', 'audited-settle', 'owner-stop', 'collection-adoption',
        'relation-cleanup', 'link-baseline', 'sync-projection', 'witness-refresh'
    )),
    path TEXT NOT NULL,
    retry_inputs_json TEXT NOT NULL CHECK (json_valid(retry_inputs_json)),
    held_checkpoint_sha256 TEXT,
    held_head_sha256 TEXT,
    source_sha256 TEXT,
    settled_head_sha256 TEXT,
    completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE (workspace_id, version_id, object_id, lineage_claim_id, operation_id, kind),
    CHECK ((source_sha256 IS NULL) = (settled_head_sha256 IS NULL)),
    CHECK (kind != 'witness-refresh' OR source_sha256 IS NOT NULL),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX markdown_write_obligations_pending
ON markdown_write_obligations(workspace_id, completed, obligation_order);
CREATE TABLE markdown_write_obligation_notice_dismissals (
    obligation_order INTEGER PRIMARY KEY REFERENCES markdown_write_obligations(obligation_order) ON DELETE CASCADE,
    checkpoint_sha256 TEXT NOT NULL,
    head_sha256 TEXT
) STRICT;
CREATE TABLE live_empty_settlements (
    relay_database_namespace TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    moment_id TEXT NOT NULL,
    markdown_digest TEXT NOT NULL CHECK (length(markdown_digest)=64 AND markdown_digest NOT GLOB '*[^0-9a-f]*'),
    local_ydoc_sequence INTEGER NOT NULL CHECK (local_ydoc_sequence BETWEEN 0 AND 9007199254740991),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    PRIMARY KEY (relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id),
    FOREIGN KEY (workspace_id, moment_id) REFERENCES moments(workspace_id, moment_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX live_empty_settlements_moment ON live_empty_settlements(workspace_id, moment_id);
CREATE UNIQUE INDEX live_owner_adoptions_lineage ON live_owner_adoptions
    (relay_database_namespace,adoption_id,workspace_id,main_version_id,object_id,lineage_claim_id);
CREATE TABLE live_owner_activations (
    relay_database_namespace TEXT NOT NULL CHECK (length(CAST(relay_database_namespace AS BLOB)) > 0),
    activation_id TEXT NOT NULL CHECK (length(CAST(activation_id AS BLOB)) BETWEEN 1 AND 1024),
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    origin_adoption_id TEXT,
    predecessor_activation_id TEXT CHECK (predecessor_activation_id IS NOT activation_id),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
    source_moment_id TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    source_byte_length INTEGER NOT NULL CHECK (source_byte_length BETWEEN 0 AND 9007199254740991),
    baseline_moment_relay_sequence INTEGER CHECK (baseline_moment_relay_sequence BETWEEN 0 AND 9007199254740991),
    baseline_registered_at_ms INTEGER CHECK (baseline_registered_at_ms BETWEEN 0 AND 9007199254740991),
    host_coordinate_json TEXT NOT NULL CHECK (json_valid(host_coordinate_json)),
    evidence_digest TEXT,
    coverage_digest TEXT,
    covered_outbox_sequence INTEGER CHECK (covered_outbox_sequence BETWEEN 0 AND 9007199254740991),
    local_ydoc_sequence INTEGER CHECK (local_ydoc_sequence BETWEEN 0 AND 9007199254740991),
    terminal_cursor INTEGER CHECK (terminal_cursor BETWEEN 0 AND 9007199254740991),
    terminal_receipt_json TEXT CHECK (json_valid(terminal_receipt_json)),
    max_pending_bytes INTEGER CHECK (max_pending_bytes BETWEEN 1 AND 9007199254740991),
    max_pending_age_ms INTEGER CHECK (max_pending_age_ms BETWEEN 1 AND 9007199254740991),
    boundary_json TEXT CHECK (json_valid(boundary_json)),
    released_at_ms INTEGER CHECK (released_at_ms BETWEEN 0 AND 9007199254740991),
    released_restore_generation INTEGER CHECK (released_restore_generation BETWEEN 0 AND 9007199254740991),
    released_accepted_cursor INTEGER CHECK (released_accepted_cursor BETWEEN 0 AND 9007199254740991),
    released_boundary_json TEXT CHECK (json_valid(released_boundary_json)),
    carried_manifest_json TEXT CHECK (json_valid(carried_manifest_json)),
    CHECK ((evidence_digest IS NULL AND coverage_digest IS NULL AND covered_outbox_sequence IS NULL
            AND local_ydoc_sequence IS NULL AND terminal_cursor IS NULL AND terminal_receipt_json IS NULL
            AND max_pending_bytes IS NULL AND max_pending_age_ms IS NULL AND boundary_json IS NULL)
        OR (evidence_digest IS NOT NULL AND coverage_digest IS NOT NULL AND covered_outbox_sequence IS NOT NULL
            AND local_ydoc_sequence IS NOT NULL AND terminal_cursor IS NOT NULL AND terminal_receipt_json IS NOT NULL
            AND max_pending_bytes IS NOT NULL AND max_pending_age_ms IS NOT NULL
            AND baseline_moment_relay_sequence IS NOT NULL)),
    CHECK ((baseline_moment_relay_sequence IS NULL) = (baseline_registered_at_ms IS NULL)),
    CHECK ((origin_adoption_id IS NULL) = (evidence_digest IS NULL)),
    CHECK ((released_at_ms IS NULL AND released_restore_generation IS NULL AND released_accepted_cursor IS NULL
            AND released_boundary_json IS NULL AND carried_manifest_json IS NULL)
        OR (released_at_ms IS NOT NULL AND released_restore_generation IS NOT NULL AND released_accepted_cursor IS NOT NULL
            AND released_boundary_json IS NOT NULL AND carried_manifest_json IS NOT NULL)),
    CHECK (released_at_ms IS NOT NULL OR evidence_digest IS NOT NULL),
    PRIMARY KEY (relay_database_namespace, activation_id),
    UNIQUE (relay_database_namespace, activation_id, workspace_id, main_version_id, object_id, lineage_claim_id),
    FOREIGN KEY (relay_database_namespace, origin_adoption_id, workspace_id, main_version_id, object_id, lineage_claim_id)
        REFERENCES live_owner_adoptions(relay_database_namespace, adoption_id, workspace_id, main_version_id, object_id, lineage_claim_id),
    FOREIGN KEY (relay_database_namespace, predecessor_activation_id, workspace_id, main_version_id, object_id, lineage_claim_id)
        REFERENCES live_owner_activations(relay_database_namespace, activation_id, workspace_id, main_version_id, object_id, lineage_claim_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (lineage_claim_id) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    FOREIGN KEY (source_digest) REFERENCES blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX live_owner_activations_current ON live_owner_activations
    (workspace_id,main_version_id,object_id,lineage_claim_id) WHERE released_at_ms IS NULL;
CREATE UNIQUE INDEX live_owner_activations_successor ON live_owner_activations
    (relay_database_namespace,predecessor_activation_id) WHERE predecessor_activation_id IS NOT NULL;
CREATE INDEX live_owner_activations_lineage ON live_owner_activations
    (relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id);
CREATE INDEX live_owner_activations_document ON live_owner_activations
    (workspace_id,main_version_id,object_id,lineage_claim_id,relay_database_namespace);
CREATE TABLE live_owner_retirements (
    relay_database_namespace TEXT NOT NULL CHECK (length(CAST(relay_database_namespace AS BLOB)) > 0),
    activation_id TEXT NOT NULL CHECK (length(CAST(activation_id AS BLOB)) BETWEEN 1 AND 1024),
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    restore_fence_generation INTEGER NOT NULL CHECK (restore_fence_generation BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (relay_database_namespace, activation_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX live_owner_retirements_document ON live_owner_retirements
    (workspace_id,main_version_id,object_id);
CREATE TABLE released_tail_generations (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (workspace_id, version_id, object_id)
) STRICT;
CREATE TRIGGER released_tail_generation_advance BEFORE UPDATE ON released_tail_generations
WHEN NEW.generation NOT BETWEEN OLD.generation+1 AND 9007199254740991 OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.version_id IS NOT OLD.version_id OR NEW.object_id IS NOT OLD.object_id BEGIN
    SELECT RAISE(ABORT,'a released tail generation only advances, within its bound');
END;
CREATE TRIGGER released_tail_generation_kept BEFORE DELETE ON released_tail_generations BEGIN
    SELECT RAISE(ABORT,'a released tail generation outlives its document');
END;
CREATE INDEX owner_ydoc_outbox_entries_native_sequence ON owner_ydoc_outbox_entries
    (json_extract(native_source_json,'$.binding.objectId'),json_extract(native_source_json,'$.nativeSequence'));
CREATE INDEX owner_ydoc_outbox_entries_terminal_blob ON owner_ydoc_outbox_entries(terminal_blob_digest)
    WHERE terminal_blob_digest IS NOT NULL;
CREATE TRIGGER released_tail_activation_insert AFTER INSERT ON live_owner_activations BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
    INSERT INTO released_tail_generations SELECT NEW.workspace_id,NEW.main_version_id,NEW.object_id,1
        WHERE NOT EXISTS(SELECT 1 FROM released_tail_generations
          WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (WITH RECURSIVE followers(namespace,activation_id) AS (
           SELECT NEW.relay_database_namespace,NEW.activation_id
           UNION SELECT a.relay_database_namespace,a.activation_id FROM live_owner_activations a JOIN followers f
             ON a.relay_database_namespace=f.namespace AND a.predecessor_activation_id=f.activation_id)
         SELECT a.workspace_id,a.main_version_id,a.object_id FROM live_owner_activations a JOIN followers f
           ON a.relay_database_namespace=f.namespace AND a.predecessor_activation_id=f.activation_id);
END;
CREATE TRIGGER released_tail_activation_update AFTER UPDATE ON live_owner_activations BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
    INSERT INTO released_tail_generations SELECT NEW.workspace_id,NEW.main_version_id,NEW.object_id,1
        WHERE NOT EXISTS(SELECT 1 FROM released_tail_generations
          WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (WITH RECURSIVE followers(namespace,activation_id) AS (
           SELECT OLD.relay_database_namespace,OLD.activation_id
           UNION SELECT NEW.relay_database_namespace,NEW.activation_id
           UNION SELECT a.relay_database_namespace,a.activation_id FROM live_owner_activations a JOIN followers f
             ON a.relay_database_namespace=f.namespace AND a.predecessor_activation_id=f.activation_id)
         SELECT a.workspace_id,a.main_version_id,a.object_id FROM live_owner_activations a JOIN followers f
           ON a.relay_database_namespace=f.namespace AND a.predecessor_activation_id=f.activation_id);
END;
CREATE TRIGGER released_tail_activation_delete AFTER DELETE ON live_owner_activations BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (WITH RECURSIVE followers(namespace,activation_id) AS (
           SELECT OLD.relay_database_namespace,OLD.activation_id
           UNION SELECT a.relay_database_namespace,a.activation_id FROM live_owner_activations a JOIN followers f
             ON a.relay_database_namespace=f.namespace AND a.predecessor_activation_id=f.activation_id)
         SELECT a.workspace_id,a.main_version_id,a.object_id FROM live_owner_activations a JOIN followers f
           ON a.relay_database_namespace=f.namespace AND a.predecessor_activation_id=f.activation_id);
END;
CREATE TRIGGER released_tail_outbox_insert AFTER INSERT ON owner_ydoc_outboxes BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_outbox_update AFTER UPDATE ON owner_ydoc_outboxes BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_outbox_delete AFTER DELETE ON owner_ydoc_outboxes BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
END;
CREATE TRIGGER released_tail_entry_insert AFTER INSERT ON owner_ydoc_outbox_entries BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT workspace_id,main_version_id,object_id FROM owner_ydoc_outboxes WHERE outbox_id=NEW.outbox_id);
END;
CREATE TRIGGER released_tail_entry_update AFTER UPDATE ON owner_ydoc_outbox_entries BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT workspace_id,main_version_id,object_id FROM owner_ydoc_outboxes WHERE outbox_id=OLD.outbox_id);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT workspace_id,main_version_id,object_id FROM owner_ydoc_outboxes WHERE outbox_id=NEW.outbox_id);
END;
CREATE TRIGGER released_tail_entry_delete AFTER DELETE ON owner_ydoc_outbox_entries BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT workspace_id,main_version_id,object_id FROM owner_ydoc_outboxes WHERE outbox_id=OLD.outbox_id);
END;
CREATE TRIGGER released_tail_accepted_insert AFTER INSERT ON live_accepted_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=NEW.delivery_id);
END;
CREATE TRIGGER released_tail_accepted_update AFTER UPDATE ON live_accepted_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=OLD.delivery_id);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=NEW.delivery_id);
END;
CREATE TRIGGER released_tail_accepted_delete AFTER DELETE ON live_accepted_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=OLD.delivery_id);
END;
CREATE TRIGGER released_tail_capture_insert AFTER INSERT ON ydoc_owner_activation_sources BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_capture_update AFTER UPDATE ON ydoc_owner_activation_sources BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_capture_delete AFTER DELETE ON ydoc_owner_activation_sources BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
END;
CREATE TRIGGER released_tail_journal_insert AFTER INSERT ON ydoc_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id
          AND EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries e JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id
            WHERE json_extract(e.native_source_json,'$.binding.objectId')=NEW.object_id
              AND json_extract(e.native_source_json,'$.nativeSequence')=NEW.seq
              AND o.workspace_id=NEW.workspace_id AND o.main_version_id=NEW.version_id AND o.object_id=NEW.object_id);
END;
CREATE TRIGGER released_tail_journal_update AFTER UPDATE ON ydoc_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id
          AND EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries e JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id
            WHERE json_extract(e.native_source_json,'$.binding.objectId')=OLD.object_id
              AND json_extract(e.native_source_json,'$.nativeSequence')=OLD.seq
              AND o.workspace_id=OLD.workspace_id AND o.main_version_id=OLD.version_id AND o.object_id=OLD.object_id);
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id
          AND EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries e JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id
            WHERE json_extract(e.native_source_json,'$.binding.objectId')=NEW.object_id
              AND json_extract(e.native_source_json,'$.nativeSequence')=NEW.seq
              AND o.workspace_id=NEW.workspace_id AND o.main_version_id=NEW.version_id AND o.object_id=NEW.object_id);
END;
CREATE TRIGGER released_tail_journal_delete AFTER DELETE ON ydoc_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id
          AND EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries e JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id
            WHERE json_extract(e.native_source_json,'$.binding.objectId')=OLD.object_id
              AND json_extract(e.native_source_json,'$.nativeSequence')=OLD.seq
              AND o.workspace_id=OLD.workspace_id AND o.main_version_id=OLD.version_id AND o.object_id=OLD.object_id);
END;
CREATE TRIGGER released_tail_document_insert AFTER INSERT ON ydoc_docs BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_document_update
AFTER UPDATE OF workspace_id,version_id,object_id,lineage_claim_status,lineage_claim_id,
    lineage_parent_claim_id,lineage_epoch_tag ON ydoc_docs
WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.version_id IS NOT NEW.version_id
  OR OLD.object_id IS NOT NEW.object_id
  OR OLD.lineage_claim_status IS NOT NEW.lineage_claim_status OR OLD.lineage_claim_id IS NOT NEW.lineage_claim_id
  OR OLD.lineage_parent_claim_id IS NOT NEW.lineage_parent_claim_id OR OLD.lineage_epoch_tag IS NOT NEW.lineage_epoch_tag
BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_document_compaction AFTER UPDATE OF head_snapshot_seq ON ydoc_docs
WHEN OLD.head_snapshot_seq IS NOT NEW.head_snapshot_seq BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id
          AND EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries e JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id
            WHERE json_extract(e.native_source_json,'$.binding.objectId')=NEW.object_id
              AND json_extract(e.native_source_json,'$.nativeSequence')
                > min(OLD.head_snapshot_seq,NEW.head_snapshot_seq)
              AND json_extract(e.native_source_json,'$.nativeSequence')
                <= max(OLD.head_snapshot_seq,NEW.head_snapshot_seq)
              AND o.workspace_id=NEW.workspace_id AND o.main_version_id=NEW.version_id AND o.object_id=NEW.object_id);
END;
CREATE TRIGGER released_tail_document_delete AFTER DELETE ON ydoc_docs BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
END;
CREATE TRIGGER released_tail_blob_insert AFTER INSERT ON binary_blobs
WHEN EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries WHERE terminal_blob_digest=NEW.sha256)
  OR EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries WHERE update_digest=NEW.sha256) BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.terminal_blob_digest=NEW.sha256);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.update_digest=NEW.sha256);
END;
CREATE TRIGGER released_tail_blob_update AFTER UPDATE OF sha256,byte_length,bytes ON binary_blobs
WHEN EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries WHERE terminal_blob_digest IN (OLD.sha256,NEW.sha256))
  OR EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries WHERE update_digest IN (OLD.sha256,NEW.sha256)) BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.terminal_blob_digest IN (OLD.sha256,NEW.sha256));
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.update_digest IN (OLD.sha256,NEW.sha256));
END;
CREATE TRIGGER released_tail_blob_delete AFTER DELETE ON binary_blobs
WHEN EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries WHERE terminal_blob_digest=OLD.sha256)
  OR EXISTS(SELECT 1 FROM owner_ydoc_outbox_entries WHERE update_digest=OLD.sha256) BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.terminal_blob_digest=OLD.sha256);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.update_digest=OLD.sha256);
END;
CREATE INDEX idx_ydoc_updates_blob ON ydoc_updates(update_blob_sha256,workspace_id,version_id,object_id);
CREATE INDEX ydoc_snapshots_blob ON ydoc_snapshots(snapshot_blob_sha256);
CREATE INDEX ydoc_inactive_lineages_full_state ON ydoc_inactive_lineages(full_state_blob_sha256);
CREATE TRIGGER released_tail_head_journal_insert AFTER INSERT ON ydoc_updates
WHEN EXISTS(SELECT 1 FROM ydoc_updates WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id
    AND object_id=NEW.object_id AND seq>NEW.seq) BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_head_journal_update
AFTER UPDATE OF workspace_id,version_id,object_id,seq,update_blob_sha256 ON ydoc_updates BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_head_journal_delete AFTER DELETE ON ydoc_updates
WHEN OLD.seq > coalesce((SELECT max(up_to_seq) FROM ydoc_snapshots WHERE workspace_id=OLD.workspace_id
    AND version_id=OLD.version_id AND object_id=OLD.object_id),0) BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
END;
CREATE TRIGGER released_tail_state_blob_update AFTER UPDATE OF sha256,byte_length,bytes ON binary_blobs
WHEN EXISTS(SELECT 1 FROM ydoc_updates WHERE update_blob_sha256 IN (OLD.sha256,NEW.sha256))
  OR EXISTS(SELECT 1 FROM ydoc_snapshots WHERE snapshot_blob_sha256 IN (OLD.sha256,NEW.sha256))
  OR EXISTS(SELECT 1 FROM ydoc_inactive_lineages WHERE full_state_blob_sha256 IN (OLD.sha256,NEW.sha256)) BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT workspace_id,version_id,object_id FROM ydoc_updates WHERE update_blob_sha256 IN (OLD.sha256,NEW.sha256));
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT workspace_id,version_id,object_id FROM ydoc_snapshots
           WHERE snapshot_blob_sha256 IN (OLD.sha256,NEW.sha256));
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT workspace_id,version_id,object_id FROM ydoc_inactive_lineages
           WHERE full_state_blob_sha256 IN (OLD.sha256,NEW.sha256));
END;
CREATE TRIGGER released_tail_state_blob_insert AFTER INSERT ON binary_blobs
WHEN EXISTS(SELECT 1 FROM ydoc_updates WHERE update_blob_sha256=NEW.sha256)
  OR EXISTS(SELECT 1 FROM ydoc_snapshots WHERE snapshot_blob_sha256=NEW.sha256)
  OR EXISTS(SELECT 1 FROM ydoc_inactive_lineages WHERE full_state_blob_sha256=NEW.sha256) BEGIN
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT workspace_id,version_id,object_id FROM ydoc_updates WHERE update_blob_sha256=NEW.sha256);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT workspace_id,version_id,object_id FROM ydoc_snapshots WHERE snapshot_blob_sha256=NEW.sha256);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id) IN
        (SELECT workspace_id,version_id,object_id FROM ydoc_inactive_lineages
           WHERE full_state_blob_sha256=NEW.sha256);
END;
CREATE TRIGGER released_tail_snapshot_update
AFTER UPDATE OF workspace_id,version_id,object_id,up_to_seq,snapshot_blob_sha256 ON ydoc_snapshots
WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.version_id IS NOT NEW.version_id
  OR OLD.object_id IS NOT NEW.object_id OR OLD.up_to_seq IS NOT NEW.up_to_seq
  OR OLD.snapshot_blob_sha256 IS NOT NEW.snapshot_blob_sha256 BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_snapshot_delete AFTER DELETE ON ydoc_snapshots
WHEN OLD.up_to_seq > coalesce((SELECT max(up_to_seq) FROM ydoc_snapshots WHERE workspace_id=OLD.workspace_id
    AND version_id=OLD.version_id AND object_id=OLD.object_id),-1) BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
END;
CREATE TRIGGER released_tail_archive_update
AFTER UPDATE OF workspace_id,version_id,object_id,lineage_claim_id,full_state_blob_sha256 ON ydoc_inactive_lineages
WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.version_id IS NOT NEW.version_id
  OR OLD.object_id IS NOT NEW.object_id OR OLD.lineage_claim_id IS NOT NEW.lineage_claim_id
  OR OLD.full_state_blob_sha256 IS NOT NEW.full_state_blob_sha256 BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id;
END;
CREATE TRIGGER released_tail_archive_delete AFTER DELETE ON ydoc_inactive_lineages BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.version_id AND object_id=OLD.object_id;
END;
CREATE TABLE "hosted_documents" (
    workspace_id TEXT NOT NULL REFERENCES hosted_replicas(workspace_id) ON DELETE CASCADE,
    object_id TEXT NOT NULL,
    path TEXT NOT NULL CHECK (length(path) > 0),
    state TEXT NOT NULL CHECK (state IN ('backfilling','held','ready','parked')),
    held_reason TEXT CHECK (held_reason IN
      ('hosted-backfill-path-held','hosted-backfill-work-waiting','hosted-scope-path-mismatch',
       'hosted-conflict-parent-withheld','hosted-live-edit-unadmitted','released-lineage-unsettled')),
    held_path TEXT CHECK (length(held_path) > 0),
    held_by TEXT CHECK (length(held_by) > 0),
    held_conflict_id TEXT CHECK (length(held_conflict_id) > 0),
    backfill_cursor INTEGER NOT NULL DEFAULT 0 CHECK (backfill_cursor >= 0),
    scope_generation INTEGER NOT NULL CHECK (scope_generation >= 0),
    unmaterialized_seq INTEGER CHECK (unmaterialized_seq > 0),
    released_hold_continuation TEXT CHECK (released_hold_continuation IN ('frozen','dependency-drain')),
    released_hold_binding_stale INTEGER NOT NULL DEFAULT 0 CHECK (released_hold_binding_stale IN (0,1)),
    released_hold_binding_digest TEXT CHECK (length(released_hold_binding_digest) = 64
      AND released_hold_binding_digest NOT GLOB '*[^0-9a-f]*'),
    released_hold_binding_json TEXT CHECK (json_valid(released_hold_binding_json)),
    PRIMARY KEY (workspace_id, object_id),
    CHECK ((state = 'held') = (held_reason IS NOT NULL)),
    CHECK ((held_by IS NOT NULL) = (held_reason IS 'hosted-backfill-path-held')),
    CHECK ((held_conflict_id IS NOT NULL) = (held_reason IS 'hosted-conflict-parent-withheld')),
    CHECK (held_reason IS NOT 'hosted-backfill-path-held' OR held_path IS NOT NULL),
    CHECK (held_reason NOT IN ('hosted-backfill-work-waiting','hosted-conflict-parent-withheld',
      'hosted-live-edit-unadmitted','released-lineage-unsettled') OR held_path IS NULL),
    CHECK (state <> 'parked' OR unmaterialized_seq IS NULL),
    CHECK ((released_hold_binding_json IS NOT NULL) = (held_reason IS 'released-lineage-unsettled')),
    CHECK ((released_hold_binding_digest IS NOT NULL) = (held_reason IS 'released-lineage-unsettled')),
    CHECK ((released_hold_continuation IS NOT NULL) = (held_reason IS 'released-lineage-unsettled')),
    CHECK (held_reason IS 'released-lineage-unsettled' OR released_hold_binding_stale = 0)
) STRICT;
CREATE TRIGGER released_hold_binding_digest_moves BEFORE UPDATE OF released_hold_binding_json ON hosted_documents
WHEN OLD.released_hold_binding_json IS NOT NEW.released_hold_binding_json
  AND OLD.released_hold_binding_digest IS NEW.released_hold_binding_digest BEGIN
    SELECT RAISE(ABORT,'a released hold binding changes with its digest');
END;
CREATE TABLE released_hold_revisions (
    workspace_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (workspace_id, object_id)
) STRICT;
CREATE TRIGGER released_hold_revision_advance BEFORE UPDATE ON released_hold_revisions
WHEN NEW.revision NOT BETWEEN OLD.revision+1 AND 9007199254740991 OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.object_id IS NOT OLD.object_id BEGIN
    SELECT RAISE(ABORT,'a released hold revision only advances, within its bound');
END;
CREATE TRIGGER released_hold_revision_kept BEFORE DELETE ON released_hold_revisions BEGIN
    SELECT RAISE(ABORT,'a released hold revision outlives its hold');
END;
CREATE TRIGGER released_hold_revision_insert AFTER INSERT ON hosted_documents
WHEN NEW.released_hold_binding_json IS NOT NULL BEGIN
    UPDATE released_hold_revisions SET revision=revision+1
        WHERE workspace_id=NEW.workspace_id AND object_id=NEW.object_id;
    INSERT INTO released_hold_revisions SELECT NEW.workspace_id,NEW.object_id,1
        WHERE NOT EXISTS(SELECT 1 FROM released_hold_revisions
          WHERE workspace_id=NEW.workspace_id AND object_id=NEW.object_id);
END;
CREATE TRIGGER released_hold_revision_update
AFTER UPDATE OF workspace_id,object_id,released_hold_binding_json ON hosted_documents
WHEN OLD.released_hold_binding_json IS NOT NEW.released_hold_binding_json
  OR (OLD.released_hold_binding_json IS NOT NULL
    AND (OLD.workspace_id IS NOT NEW.workspace_id OR OLD.object_id IS NOT NEW.object_id)) BEGIN
    UPDATE released_hold_revisions SET revision=revision+1
        WHERE workspace_id=OLD.workspace_id AND object_id=OLD.object_id;
    INSERT INTO released_hold_revisions SELECT OLD.workspace_id,OLD.object_id,1
        WHERE NOT EXISTS(SELECT 1 FROM released_hold_revisions
          WHERE workspace_id=OLD.workspace_id AND object_id=OLD.object_id);
    UPDATE released_hold_revisions SET revision=revision+1
        WHERE workspace_id=NEW.workspace_id AND object_id=NEW.object_id;
    INSERT INTO released_hold_revisions SELECT NEW.workspace_id,NEW.object_id,1
        WHERE NOT EXISTS(SELECT 1 FROM released_hold_revisions
          WHERE workspace_id=NEW.workspace_id AND object_id=NEW.object_id);
END;
CREATE TRIGGER released_hold_revision_delete AFTER DELETE ON hosted_documents
WHEN OLD.released_hold_binding_json IS NOT NULL BEGIN
    UPDATE released_hold_revisions SET revision=revision+1
        WHERE workspace_id=OLD.workspace_id AND object_id=OLD.object_id;
    INSERT INTO released_hold_revisions SELECT OLD.workspace_id,OLD.object_id,1
        WHERE NOT EXISTS(SELECT 1 FROM released_hold_revisions
          WHERE workspace_id=OLD.workspace_id AND object_id=OLD.object_id);
END;
CREATE TABLE hosted_parked_snapshots (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    path TEXT NOT NULL,
    blob_sha256 TEXT REFERENCES blobs(sha256),
    updated_at_ms INTEGER NOT NULL,
    latest_moment_id TEXT NOT NULL,
    metadata_origin TEXT NOT NULL,
    content_kind TEXT NOT NULL CHECK (content_kind IN ('text', 'binary')),
    binary_sha256 TEXT REFERENCES binary_blobs(sha256),
    metadata_summary TEXT,
    metadata_correlation_id TEXT,
    CHECK (
        (content_kind = 'text'   AND blob_sha256   IS NOT NULL AND binary_sha256 IS NULL)
     OR (content_kind = 'binary' AND binary_sha256 IS NOT NULL AND blob_sha256   IS NULL)
    ),
    PRIMARY KEY (workspace_id, version_id, object_id),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES hosted_documents(workspace_id, object_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX hosted_parked_snapshots_by_document ON hosted_parked_snapshots(workspace_id, object_id);
CREATE TABLE hosted_parked_path_aliases (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    path TEXT NOT NULL,
    object_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, version_id, path, object_id),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, object_id)
      REFERENCES hosted_documents(workspace_id, object_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX hosted_parked_path_aliases_by_document
  ON hosted_parked_path_aliases(workspace_id, object_id, version_id, path);
CREATE TABLE ydoc_drain_reports (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    report_json TEXT NOT NULL CHECK (json_valid(report_json)),
    report_id TEXT,
    PRIMARY KEY(workspace_id,origin_id,origin_seq)
) STRICT;
CREATE TRIGGER ydoc_pending_artifacts_settled AFTER UPDATE OF last_settled_sha,settled_update_seq ON ydoc_docs
WHEN NEW.settled_update_seq=NEW.head_update_seq AND EXISTS (
    SELECT 1 FROM snapshots s WHERE s.workspace_id=NEW.workspace_id
      AND s.version_id=NEW.version_id AND s.object_id=NEW.object_id
      AND s.blob_sha256=NEW.last_settled_sha)
BEGIN
    DELETE FROM replication_pending_refusals WHERE workspace_id=NEW.workspace_id
      AND reason_code='document-artifact-recovery-failed'
      AND (origin_id,origin_seq) IN (SELECT origin_id,origin_seq FROM ydoc_pending_artifacts
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.version_id AND object_id=NEW.object_id);
    DELETE FROM ydoc_pending_artifacts WHERE workspace_id=NEW.workspace_id
      AND version_id=NEW.version_id AND object_id=NEW.object_id
      AND NOT EXISTS (SELECT 1 FROM ydoc_deferred_updates u WHERE u.workspace_id=NEW.workspace_id
        AND u.version_id=NEW.version_id AND u.object_id=NEW.object_id);
END;
CREATE TABLE released_hold_copy_decisions (
    workspace_id TEXT NOT NULL,
    binding_digest TEXT NOT NULL CHECK (length(binding_digest)=64 AND binding_digest NOT GLOB '*[^0-9a-f]*'),
    attempt INTEGER NOT NULL CHECK (attempt BETWEEN 0 AND 9007199254740991),
    binding_json TEXT NOT NULL CHECK (json_valid(binding_json) AND json_type(binding_json)='object'
      AND json_extract(binding_json,'$.workspaceId') IS workspace_id),
    projection_sha256 TEXT NOT NULL
      CHECK (length(projection_sha256)=64 AND projection_sha256 NOT GLOB '*[^0-9a-f]*'),
    projection_byte_length INTEGER NOT NULL CHECK (projection_byte_length BETWEEN 0 AND 9007199254740991),
    merged_contribution_ids_json TEXT NOT NULL
      CHECK (json_valid(merged_contribution_ids_json) AND json_type(merged_contribution_ids_json)='array'),
    recovery_object_id TEXT NOT NULL CHECK (length(recovery_object_id) > 0),
    recovery_moment_id TEXT NOT NULL CHECK (length(recovery_moment_id) > 0),
    recovered_path TEXT NOT NULL CHECK (length(recovered_path) > 0),
    collision_ordinal TEXT NOT NULL
      CHECK (length(collision_ordinal) > 0 AND collision_ordinal NOT GLOB '*[^0-9]*'),
    recovery_author_json TEXT NOT NULL CHECK (json_valid(recovery_author_json)),
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms BETWEEN 0 AND 9007199254740991),
    accepted_recovery_origin_id TEXT CHECK (length(accepted_recovery_origin_id) > 0),
    accepted_recovery_origin_seq INTEGER CHECK (accepted_recovery_origin_seq BETWEEN 0 AND 9007199254740991),
    accepted_recovery_relay_seq INTEGER CHECK (accepted_recovery_relay_seq BETWEEN 1 AND 9007199254740991),
    resolution_outcome TEXT CHECK (resolution_outcome IN ('resolved','stale')),
    resolution_outcome_at_ms INTEGER CHECK (resolution_outcome_at_ms BETWEEN 0 AND 9007199254740991),
    CHECK ((accepted_recovery_origin_id IS NULL AND accepted_recovery_origin_seq IS NULL
            AND accepted_recovery_relay_seq IS NULL)
        OR (accepted_recovery_origin_id IS NOT NULL AND accepted_recovery_origin_seq IS NOT NULL
            AND accepted_recovery_relay_seq IS NOT NULL)),
    CHECK ((resolution_outcome IS NULL) = (resolution_outcome_at_ms IS NULL)),
    PRIMARY KEY (workspace_id, binding_digest, attempt),
    UNIQUE (workspace_id, recovery_object_id),
    UNIQUE (workspace_id, recovery_moment_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (projection_sha256) REFERENCES blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE INDEX released_hold_copy_decisions_projection ON released_hold_copy_decisions(projection_sha256);
CREATE TABLE live_restore_cancellations (
    relay_database_namespace TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    new_generation INTEGER NOT NULL CHECK (new_generation BETWEEN 1 AND 9007199254740991),
    cancelled_at_ms INTEGER NOT NULL CHECK (cancelled_at_ms BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (relay_database_namespace, operation_id),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX live_restore_active ON live_restore_fences(workspace_id,main_version_id,object_id)
    WHERE resume_receipt_json IS NULL AND cancelled_json IS NULL;
CREATE INDEX live_restore_resumed ON live_restore_fences(workspace_id,main_version_id,object_id,new_generation,relay_database_namespace,resume_receipt_json,cancelled_json);
CREATE TABLE replica_restore_cancellations (
    relay_database_namespace TEXT NOT NULL,
    journal_cursor INTEGER NOT NULL CHECK (journal_cursor BETWEEN 1 AND 9007199254740991),
    operation_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL CHECK (length(lineage_claim_id)=64 AND lineage_claim_id NOT GLOB '*[^0-9a-f]*'),
    restore_generation INTEGER NOT NULL CHECK (restore_generation BETWEEN 1 AND 9007199254740991),
    record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    PRIMARY KEY (relay_database_namespace, journal_cursor),
    UNIQUE (relay_database_namespace, operation_id),
    UNIQUE (workspace_id, main_version_id, object_id, lineage_claim_id, restore_generation)
) STRICT;
CREATE TABLE live_audit_held_records (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL CHECK (origin_seq >= 0),
    relay_database_namespace TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    event_count INTEGER CHECK (event_count >= 1),
    envelope_json TEXT CHECK (json_valid(envelope_json)),
    reason TEXT NOT NULL,
    PRIMARY KEY (workspace_id,origin_id,origin_seq),
    FOREIGN KEY (workspace_id,origin_id,origin_seq)
      REFERENCES replication_log(workspace_id,origin_id,origin_seq) ON DELETE RESTRICT
) STRICT;
CREATE INDEX live_audit_held_lineages ON live_audit_held_records(
    relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count);
CREATE TABLE live_audit_held_blobs (
    workspace_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    text_sha256 TEXT REFERENCES blobs(sha256) ON DELETE RESTRICT,
    binary_sha256 TEXT REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    CHECK ((text_sha256 IS NULL) != (binary_sha256 IS NULL)),
    UNIQUE (workspace_id,origin_id,origin_seq,text_sha256),
    UNIQUE (workspace_id,origin_id,origin_seq,binary_sha256),
    FOREIGN KEY (workspace_id,origin_id,origin_seq)
      REFERENCES live_audit_held_records(workspace_id,origin_id,origin_seq) ON DELETE CASCADE
) STRICT;
CREATE INDEX live_audit_held_text_blobs ON live_audit_held_blobs(text_sha256) WHERE text_sha256 IS NOT NULL;
CREATE INDEX live_audit_held_binary_blobs ON live_audit_held_blobs(binary_sha256) WHERE binary_sha256 IS NOT NULL;
CREATE INDEX live_audit_refused_applications ON replication_log(
    workspace_id,
    json_extract(payload_json,'$.objectId'),
    json_extract(payload_json,'$.eventCount'))
  WHERE op_kind='live.audit.application' AND apply_disposition='refused';
CREATE TABLE live_audit_held_exports (
    workspace_id TEXT NOT NULL,
    relay_database_namespace TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    retry_order INTEGER NOT NULL,
    PRIMARY KEY (workspace_id,relay_database_namespace,main_version_id,object_id,lineage_claim_id),
    FOREIGN KEY (workspace_id,relay_database_namespace,main_version_id,object_id,lineage_claim_id)
      REFERENCES live_audit_pending_exports(workspace_id,relay_database_namespace,main_version_id,object_id,lineage_claim_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX live_audit_held_export_retries ON live_audit_held_exports(workspace_id,retry_order);
CREATE TABLE capture_first_imports (
    workspace_id TEXT PRIMARY KEY NOT NULL,
    correlation_id TEXT NOT NULL,
    finished INTEGER NOT NULL CHECK (finished IN (0, 1))
) STRICT;
CREATE TABLE work_reference_outbox (
    reference      TEXT    NOT NULL PRIMARY KEY
                   REFERENCES work_references(reference) ON DELETE CASCADE,
    enqueued_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX work_reference_outbox_order
    ON work_reference_outbox(enqueued_at_ms, reference);
CREATE TABLE learned_work_references (
    reference TEXT NOT NULL PRIMARY KEY
        CHECK (length(reference) = 43 AND reference NOT GLOB '*[^A-Za-z0-9_-]*'),
    workspace_id TEXT NOT NULL CHECK (length(workspace_id) > 0),
    target_json TEXT NOT NULL CHECK (json_valid(target_json)),
    created_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX learned_work_references_workspace ON learned_work_references(workspace_id, reference);
CREATE TRIGGER learned_work_references_immutable
BEFORE UPDATE ON learned_work_references
BEGIN SELECT RAISE(ABORT, 'work references are immutable'); END;
CREATE TABLE work_reference_sync_pages (
    workspace_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    after_reference TEXT,
    PRIMARY KEY(workspace_id, scope_id)
) STRICT;
CREATE INDEX idx_chat_messages_agent_author
    ON chat_messages(workspace_id, author_agent_id, thread_id)
    WHERE author_agent_id IS NOT NULL;
CREATE TABLE ydoc_native_authors (
    workspace_id     TEXT    NOT NULL,
    version_id       TEXT    NOT NULL,
    object_id        TEXT    NOT NULL,
    lineage_claim_id TEXT    NOT NULL,
    update_digest    TEXT    NOT NULL,
    seq              INTEGER NOT NULL CHECK (seq > 0),
    actor_origin_id  TEXT    NOT NULL,
    actor_kind       TEXT    NOT NULL CHECK (actor_kind IN ('human','agent','automation')),
    on_behalf_of     TEXT,
    chain_depth      INTEGER NOT NULL CHECK (chain_depth >= 0),
    agent_run_id     TEXT
        CHECK (agent_run_id IS NULL OR (actor_kind = 'agent' AND length(agent_run_id) > 0)),
    coverage         TEXT    NOT NULL DEFAULT 'update'
        CHECK (coverage IN ('update','interval','moment','replaced')),
    -- The bytes admission counts for this author in a moment's author list:
    -- its entry, with each identifier escaped as JSON escapes it, and room
    -- for its depth to grow. The depth adds the same bytes at every value.
    author_bytes     INTEGER GENERATED ALWAYS AS (
        CASE actor_kind WHEN 'human' THEN 27 WHEN 'agent' THEN 38 ELSE 48 END
        + length(CAST(json_quote(actor_origin_id) AS BLOB))
        + CASE WHEN on_behalf_of IS NULL THEN 0
               ELSE 14 + length(CAST(json_quote(on_behalf_of) AS BLOB)) END
        + CASE WHEN agent_run_id IS NULL THEN 0
               ELSE 14 + length(CAST(json_quote(agent_run_id) AS BLOB)) END) VIRTUAL,
    PRIMARY KEY (workspace_id, version_id, object_id, lineage_claim_id, update_digest),
    FOREIGN KEY (workspace_id, version_id, object_id)
      REFERENCES ydoc_docs(workspace_id, version_id, object_id)
      ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX ydoc_native_authors_coverage
    ON ydoc_native_authors (workspace_id, version_id, object_id, coverage,
                            actor_origin_id, actor_kind, on_behalf_of, agent_run_id,
                            chain_depth, seq);
CREATE TABLE ydoc_native_interval_authors (
    workspace_id    TEXT    NOT NULL,
    version_id      TEXT    NOT NULL,
    object_id       TEXT    NOT NULL,
    actor_origin_id TEXT    NOT NULL,
    actor_kind      TEXT    NOT NULL CHECK (actor_kind IN ('human','agent','automation')),
    on_behalf_of    TEXT    NOT NULL,
    agent_run_id    TEXT    NOT NULL,
    chain_depth     INTEGER NOT NULL CHECK (chain_depth >= 0),
    updates         INTEGER NOT NULL CHECK (updates > 0),
    PRIMARY KEY (workspace_id, version_id, object_id, actor_origin_id, actor_kind,
                 on_behalf_of, agent_run_id, chain_depth),
    FOREIGN KEY (workspace_id, version_id, object_id)
      REFERENCES ydoc_docs(workspace_id, version_id, object_id)
      ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TRIGGER ydoc_native_private_author_added AFTER INSERT ON ydoc_native_authors
WHEN NEW.coverage = 'update' AND NOT EXISTS (
    SELECT 1 FROM ydoc_native_authors o
    WHERE o.workspace_id = NEW.workspace_id AND o.version_id = NEW.version_id
      AND o.object_id = NEW.object_id AND o.coverage = 'update'
      AND o.actor_origin_id = NEW.actor_origin_id AND o.actor_kind = NEW.actor_kind
      AND o.on_behalf_of IS NEW.on_behalf_of AND o.agent_run_id IS NEW.agent_run_id
      AND (o.lineage_claim_id <> NEW.lineage_claim_id OR o.update_digest <> NEW.update_digest))
BEGIN
    UPDATE ydoc_docs SET private_authors = private_authors + 1,
        private_author_bytes = private_author_bytes + NEW.author_bytes
    WHERE workspace_id = NEW.workspace_id AND version_id = NEW.version_id
      AND object_id = NEW.object_id;
END;
CREATE TRIGGER ydoc_native_private_author_deleted AFTER DELETE ON ydoc_native_authors
WHEN OLD.coverage = 'update' AND NOT EXISTS (
    SELECT 1 FROM ydoc_native_authors o
    WHERE o.workspace_id = OLD.workspace_id AND o.version_id = OLD.version_id
      AND o.object_id = OLD.object_id AND o.coverage = 'update'
      AND o.actor_origin_id = OLD.actor_origin_id AND o.actor_kind = OLD.actor_kind
      AND o.on_behalf_of IS OLD.on_behalf_of AND o.agent_run_id IS OLD.agent_run_id)
BEGIN
    UPDATE ydoc_docs SET private_authors = private_authors - 1,
        private_author_bytes = private_author_bytes - OLD.author_bytes
    WHERE workspace_id = OLD.workspace_id AND version_id = OLD.version_id
      AND object_id = OLD.object_id;
END;
CREATE TRIGGER ydoc_native_private_author_covered AFTER UPDATE OF coverage ON ydoc_native_authors
WHEN OLD.coverage = 'update' AND NEW.coverage <> 'update' AND NOT EXISTS (
    SELECT 1 FROM ydoc_native_authors o
    WHERE o.workspace_id = OLD.workspace_id AND o.version_id = OLD.version_id
      AND o.object_id = OLD.object_id AND o.coverage = 'update'
      AND o.actor_origin_id = OLD.actor_origin_id AND o.actor_kind = OLD.actor_kind
      AND o.on_behalf_of IS OLD.on_behalf_of AND o.agent_run_id IS OLD.agent_run_id)
BEGIN
    UPDATE ydoc_docs SET private_authors = private_authors - 1,
        private_author_bytes = private_author_bytes - OLD.author_bytes
    WHERE workspace_id = OLD.workspace_id AND version_id = OLD.version_id
      AND object_id = OLD.object_id;
END;
CREATE INDEX idx_chat_messages_thread_work
    ON chat_messages(workspace_id, thread_id, created_at_ms DESC, message_id DESC)
    WHERE work IS NOT NULL;
CREATE TABLE live_document_changes (
    workspace_id TEXT NOT NULL,
    slot TEXT NOT NULL CHECK (slot IN ('pending','last')),
    object_id TEXT NOT NULL,
    change_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('stopped','resumed')),
    path TEXT NOT NULL,
    at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
    author_json TEXT NOT NULL CHECK (json_valid(author_json)),
    CHECK ((slot = 'pending') = (change_id IS NOT NULL)),
    PRIMARY KEY(workspace_id,slot,object_id)
) STRICT;
CREATE TABLE live_device_update_applications (
    relay_database_namespace TEXT NOT NULL CHECK (length(CAST(relay_database_namespace AS BLOB)) > 0),
    workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) BETWEEN 1 AND 512),
    delivery_id TEXT NOT NULL CHECK (length(CAST(delivery_id AS BLOB)) BETWEEN 1 AND 512),
    main_version_id TEXT NOT NULL CHECK (length(CAST(main_version_id AS BLOB)) BETWEEN 1 AND 512),
    object_id TEXT NOT NULL CHECK (length(CAST(object_id AS BLOB)) BETWEEN 1 AND 512),
    lineage_claim_id TEXT NOT NULL CHECK (length(CAST(lineage_claim_id AS BLOB)) BETWEEN 1 AND 512),
    current_path TEXT NOT NULL CHECK (length(CAST(current_path AS BLOB)) BETWEEN 1 AND 1024),
    selector_paths_json TEXT NOT NULL CHECK (json_valid(selector_paths_json)),
    restore_fence_generation INTEGER NOT NULL CHECK (restore_fence_generation BETWEEN 0 AND 9007199254740991),
    update_digest TEXT NOT NULL CHECK (length(update_digest) = 64 AND update_digest NOT GLOB '*[^0-9a-f]*'),
    update_byte_length INTEGER NOT NULL CHECK (update_byte_length BETWEEN 1 AND 9007199254740991),
    journal_cursor INTEGER NOT NULL CHECK (journal_cursor BETWEEN 1 AND 9007199254740991),
    accepting_host_epoch INTEGER NOT NULL CHECK (accepting_host_epoch BETWEEN 1 AND 9007199254740991),
    principal_kind TEXT NOT NULL CHECK (principal_kind IN ('owner', 'personal', 'named', 'link')),
    principal_id TEXT NOT NULL CHECK (length(CAST(principal_id AS BLOB)) BETWEEN 1 AND 512),
    grant_id TEXT CHECK (grant_id IS NULL OR length(CAST(grant_id AS BLOB)) BETWEEN 1 AND 512),
    grant_generation INTEGER CHECK (grant_generation IS NULL OR grant_generation BETWEEN 1 AND 9007199254740991),
    received_at_ms INTEGER NOT NULL CHECK (received_at_ms BETWEEN 0 AND 9007199254740991),
    first_seen_count INTEGER NOT NULL CHECK (first_seen_count BETWEEN 0 AND 9007199254740991),
    local_ydoc_sequence INTEGER NOT NULL CHECK (local_ydoc_sequence BETWEEN 1 AND 9007199254740991),
    applied_host_id TEXT NOT NULL CHECK (length(CAST(applied_host_id AS BLOB)) BETWEEN 1 AND 1024),
    applied_host_epoch INTEGER NOT NULL CHECK (applied_host_epoch BETWEEN 1 AND 9007199254740991),
    applied_instance_id TEXT NOT NULL CHECK (length(CAST(applied_instance_id AS BLOB)) BETWEEN 1 AND 1024),
    applied_connection_id TEXT NOT NULL CHECK (length(CAST(applied_connection_id AS BLOB)) BETWEEN 1 AND 1024),
    admitted_metadata_json TEXT CHECK (admitted_metadata_json IS NULL OR json_valid(admitted_metadata_json)),
    CHECK ((principal_kind = 'owner' AND grant_id IS NULL AND grant_generation IS NULL)
        OR (principal_kind = 'personal' AND substr(principal_id, 1, 2) = 'p-'
            AND grant_id IS NULL AND grant_generation IS NULL)
        OR (principal_kind IN ('named', 'link') AND grant_id IS NOT NULL AND grant_generation IS NOT NULL)),
    PRIMARY KEY (relay_database_namespace, workspace_id, delivery_id),
    UNIQUE (relay_database_namespace, delivery_id),
    UNIQUE (relay_database_namespace, journal_cursor),
    FOREIGN KEY (update_digest) REFERENCES binary_blobs(sha256) ON DELETE RESTRICT
) STRICT;
CREATE INDEX live_device_applications_document_cursor
    ON live_device_update_applications(relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, journal_cursor);
CREATE INDEX live_device_applications_content
    ON live_device_update_applications(relay_database_namespace, workspace_id, main_version_id, object_id, lineage_claim_id, update_digest);
CREATE TRIGGER released_tail_application_insert AFTER INSERT ON live_device_update_applications BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=NEW.delivery_id);
END;
CREATE TRIGGER released_tail_application_update AFTER UPDATE ON live_device_update_applications BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=NEW.workspace_id AND version_id=NEW.main_version_id AND object_id=NEW.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=OLD.delivery_id);
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=NEW.delivery_id);
END;
CREATE TRIGGER released_tail_application_delete AFTER DELETE ON live_device_update_applications BEGIN
    UPDATE released_tail_generations SET generation=generation+1
        WHERE workspace_id=OLD.workspace_id AND version_id=OLD.main_version_id AND object_id=OLD.object_id;
    UPDATE released_tail_generations SET generation=generation+1 WHERE (workspace_id,version_id,object_id)=
        (SELECT o.workspace_id,o.main_version_id,o.object_id FROM owner_ydoc_outbox_entries e
           JOIN owner_ydoc_outboxes o ON o.outbox_id=e.outbox_id WHERE e.delivery_id=OLD.delivery_id);
END;
CREATE TABLE "work_references" (
    reference     TEXT    NOT NULL PRIMARY KEY
                  CHECK (length(reference) = 43 AND reference NOT GLOB '*[^A-Za-z0-9_-]*'),
    workspace_id  TEXT    NOT NULL CHECK (length(workspace_id) > 0),
    target_kind   TEXT    NOT NULL CHECK (target_kind IN (
                    'message', 'file', 'app', 'documentRecord', 'documentCollection',
                    'transactionalCollection', 'transactionalRecord', 'chat', 'thread')),
    target_id     TEXT    NOT NULL CHECK (length(target_id) > 0),
    version_id    TEXT    CHECK (version_id IS NULL OR length(version_id) > 0),
    dataset_id    TEXT    CHECK (dataset_id IS NULL OR length(dataset_id) > 0),
    table_id      TEXT    CHECK (table_id IS NULL OR length(table_id) > 0),
    thread_id     TEXT    CHECK (thread_id IS NULL OR length(thread_id) > 0),
    channel_id    TEXT    CHECK (channel_id IS NULL OR length(channel_id) > 0),
    created_at_ms INTEGER NOT NULL,
    CHECK ((version_id IS NOT NULL) =
           (target_kind IN ('file', 'app', 'documentRecord', 'documentCollection'))),
    CHECK ((dataset_id IS NOT NULL) =
           (target_kind IN ('transactionalCollection', 'transactionalRecord'))),
    CHECK ((table_id IS NOT NULL) = (target_kind = 'transactionalRecord')),
    CHECK ((thread_id IS NOT NULL) = (target_kind = 'message')),
    CHECK (channel_id IS NULL OR target_kind IN ('message', 'thread'))
) STRICT;
CREATE UNIQUE INDEX work_references_target ON work_references(
    workspace_id, target_kind, target_id,
    ifnull(version_id, ''), ifnull(dataset_id, ''), ifnull(table_id, ''));
CREATE TRIGGER work_references_immutable
BEFORE UPDATE ON work_references
BEGIN
    SELECT RAISE(ABORT, 'work references are immutable');
END;
CREATE TABLE chat_stage_receipts (
    workspace_id TEXT NOT NULL CHECK (length(CAST(workspace_id AS BLOB)) > 0),
    stage_key TEXT NOT NULL CHECK (length(CAST(stage_key AS BLOB)) > 0),
    outcome TEXT NOT NULL CHECK (outcome IN ('written', 'no-op', 'lost')),
    thread_id TEXT NOT NULL CHECK (length(CAST(thread_id AS BLOB)) > 0),
    winner_message_id TEXT CHECK (winner_message_id IS NULL OR outcome = 'lost'),
    coordinates_json TEXT NOT NULL
        CHECK (json_valid(coordinates_json) AND json_type(coordinates_json) = 'array'),
    result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
    PRIMARY KEY (workspace_id, stage_key)
) STRICT;
CREATE INDEX ydoc_deferred_updates_while_bound
    ON ydoc_deferred_updates(workspace_id, version_id, object_id, lineage_claim_id)
    WHERE deferred_while_bound=1;
CREATE TABLE chat_account_thread_read_state (
    workspace_id            TEXT    NOT NULL,
    account_user_id         TEXT    NOT NULL CHECK (length(CAST(account_user_id AS BLOB)) > 0),
    thread_id               TEXT    NOT NULL CHECK (length(CAST(thread_id AS BLOB)) > 0),
    last_read_created_at_ms INTEGER NOT NULL,
    last_read_message_id    TEXT    NOT NULL CHECK (length(CAST(last_read_message_id AS BLOB)) > 0),
    updated_at_ms           INTEGER NOT NULL,
    origin_id               TEXT    NOT NULL,
    origin_seq              INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, account_user_id, thread_id)
) STRICT;
CREATE TABLE chat_account_read_seeds (
    workspace_id    TEXT    NOT NULL PRIMARY KEY,
    account_user_id TEXT    NOT NULL CHECK (length(CAST(account_user_id AS BLOB)) > 0),
    seeded_local    INTEGER NOT NULL CHECK (seeded_local IN (0, 1)),
    completed_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE chat_joined_channels (
    workspace_id TEXT NOT NULL,
    wire_id      TEXT NOT NULL CHECK (length(CAST(wire_id AS BLOB)) > 0),
    PRIMARY KEY (workspace_id, wire_id)
) STRICT;
CREATE INDEX replication_log_thread_read ON replication_log(
    workspace_id, json_extract(payload_json, '$.accountUserId'),
    json_extract(payload_json, '$.threadId')
) WHERE op_kind = 'chat.thread.read.set';
CREATE TABLE "chat_pending_replication" (
    workspace_id    TEXT    NOT NULL,
    origin_id       TEXT    NOT NULL,
    origin_seq      INTEGER NOT NULL,
    dependency_kind TEXT    NOT NULL CHECK (
      dependency_kind IN (
        'follow-target',
        'feed-message',
        'attachment-message',
        'message-thread',
        'thread-read-message'
      )
    ),
    dependency_id   TEXT    NOT NULL,
    PRIMARY KEY (workspace_id, origin_id, origin_seq)
) STRICT;
CREATE INDEX chat_pending_replication_by_dependency
    ON chat_pending_replication (workspace_id, dependency_kind, dependency_id);
CREATE INDEX owner_ydoc_outbox_entries_group_receipt ON owner_ydoc_outbox_entries(json_extract(accepted_receipt_json,'$.updateDigest')) WHERE delivery_group IS NOT NULL AND accepted_receipt_json IS NOT NULL;
CREATE TABLE held_outside_changes (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    path TEXT NOT NULL,
    observed_sha256 TEXT NOT NULL
        CHECK (length(observed_sha256)=64 AND observed_sha256 NOT GLOB '*[^0-9a-f]*'),
    observed_size INTEGER NOT NULL CHECK (observed_size>=0),
    first_observed_at_ms INTEGER NOT NULL,
    observed_at_ms INTEGER NOT NULL, taken_sha256 TEXT CHECK (taken_sha256 IS NULL OR (length(taken_sha256)=64 AND taken_sha256 NOT GLOB '*[^0-9a-f]*')),
    PRIMARY KEY (workspace_id, path),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id),
    FOREIGN KEY (workspace_id, object_id) REFERENCES file_objects(workspace_id, object_id)
) STRICT;
CREATE INDEX held_outside_changes_object
    ON held_outside_changes(workspace_id, version_id, object_id);
CREATE TABLE live_device_update_covers (
    workspace_id TEXT NOT NULL,
    update_origin_id TEXT NOT NULL,
    moment_id TEXT NOT NULL CHECK (length(CAST(moment_id AS BLOB)) BETWEEN 1 AND 512),
    update_origin_seq INTEGER NOT NULL CHECK (update_origin_seq >= 0),
    version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, update_origin_id, moment_id),
    UNIQUE (workspace_id, update_origin_id, update_origin_seq),
    FOREIGN KEY (workspace_id) REFERENCES versioned_workspaces(workspace_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX replication_log_own_operations ON replication_log(workspace_id, origin_id, origin_seq) WHERE imported=0;
CREATE TABLE ydoc_owner_taken_rows (
    workspace_id TEXT NOT NULL,
    main_version_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    lineage_claim_id TEXT NOT NULL,
    restore_fence_generation INTEGER NOT NULL CHECK(restore_fence_generation >= 0),
    room_position INTEGER NOT NULL CHECK(room_position BETWEEN 1 AND 9007199254740991),
    update_blob_digest TEXT NOT NULL REFERENCES binary_blobs(sha256) ON DELETE RESTRICT,
    PRIMARY KEY (workspace_id, main_version_id, object_id, lineage_claim_id, room_position)
) STRICT;
CREATE TABLE "chat_reactions" (
    workspace_id        TEXT    NOT NULL,
    reaction_id         TEXT    NOT NULL,
    thread_id           TEXT    NOT NULL,
    message_id          TEXT    NOT NULL,
    emoji               TEXT    NOT NULL,
    author_id           TEXT    NOT NULL,
    author_kind         TEXT    NOT NULL CHECK (author_kind IN ('human', 'agent')),
    author_agent_id     TEXT    NOT NULL DEFAULT ''
        CHECK (author_agent_id = '' OR author_kind = 'agent'),
    author_display_name TEXT    NOT NULL,
    state               TEXT    NOT NULL CHECK (state IN ('added', 'removed')),
    at_ms               INTEGER NOT NULL,
    origin_id           TEXT    NOT NULL,
    origin_seq          INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, message_id, emoji, author_id, author_kind, author_agent_id)
) STRICT;
CREATE INDEX idx_chat_reactions_thread
    ON chat_reactions(workspace_id, thread_id, message_id);
CREATE INDEX snapshots_by_path ON snapshots(workspace_id, version_id, path);
CREATE TABLE materialization_staged_dacls (
    file_identity TEXT PRIMARY KEY,
    directory TEXT NOT NULL,
    dacl TEXT,
    left_reason TEXT CHECK (left_reason IN ('hard-links', 'other-owner')),
    created_at_ms INTEGER NOT NULL,
    CHECK ((dacl IS NULL) = (left_reason IS NOT NULL))
) STRICT;
CREATE TABLE share_view_fences (
    workspace_id TEXT NOT NULL,
    share_id     TEXT NOT NULL,
    log_head     INTEGER NOT NULL CHECK (log_head >= 0),
    PRIMARY KEY (workspace_id, share_id)
) STRICT;
CREATE TABLE chat_deleted_messages (
    workspace_id  TEXT    NOT NULL,
    message_id    TEXT    NOT NULL,
    thread_id     TEXT    NOT NULL,
    deleted_at_ms INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, message_id)
) STRICT;
CREATE INDEX idx_chat_messages_thread_deleted ON chat_messages(workspace_id, thread_id, message_order) WHERE deleted_at_ms IS NOT NULL;
CREATE TABLE merge_bases (
    workspace_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    path TEXT NOT NULL,
    base_exists INTEGER NOT NULL CHECK (base_exists IN (0, 1)),
    base_object_id TEXT,
    base_content_kind TEXT CHECK (base_content_kind IN ('text', 'binary')),
    base_blob_sha256 TEXT REFERENCES blobs(sha256),
    base_binary_sha256 TEXT REFERENCES binary_blobs(sha256),
    base_updated_at_ms INTEGER,
    base_latest_moment_id TEXT,
    base_metadata_origin TEXT,
    base_metadata_summary TEXT,
    base_metadata_correlation_id TEXT,
    prior_exists INTEGER NOT NULL CHECK (prior_exists IN (0, 1)),
    prior_object_id TEXT,
    prior_content_kind TEXT CHECK (prior_content_kind IN ('text', 'binary')),
    prior_blob_sha256 TEXT REFERENCES blobs(sha256),
    prior_binary_sha256 TEXT REFERENCES binary_blobs(sha256),
    prior_updated_at_ms INTEGER,
    prior_latest_moment_id TEXT,
    prior_metadata_origin TEXT,
    prior_metadata_summary TEXT,
    prior_metadata_correlation_id TEXT,
    target_before_kind TEXT CHECK (target_before_kind IN ('text', 'binary')),
    target_before_sha256 TEXT,
    target_after_kind TEXT CHECK (target_after_kind IN ('text', 'binary')),
    target_after_sha256 TEXT,
    merged_into TEXT NOT NULL DEFAULT 'main' CHECK (merged_into IN ('main', 'named')),
    merge_seq INTEGER NOT NULL DEFAULT 1,
    CHECK (base_exists = 0 OR (base_object_id IS NOT NULL AND base_updated_at_ms IS NOT NULL
        AND base_latest_moment_id IS NOT NULL AND base_metadata_origin IS NOT NULL
        AND ((base_content_kind = 'text' AND base_blob_sha256 IS NOT NULL AND base_binary_sha256 IS NULL)
          OR (base_content_kind = 'binary' AND base_binary_sha256 IS NOT NULL AND base_blob_sha256 IS NULL)))),
    CHECK (prior_exists = 0 OR (prior_object_id IS NOT NULL AND prior_updated_at_ms IS NOT NULL
        AND prior_latest_moment_id IS NOT NULL AND prior_metadata_origin IS NOT NULL
        AND ((prior_content_kind = 'text' AND prior_blob_sha256 IS NOT NULL AND prior_binary_sha256 IS NULL)
          OR (prior_content_kind = 'binary' AND prior_binary_sha256 IS NOT NULL AND prior_blob_sha256 IS NULL)))),
    CHECK ((target_before_kind IS NULL) = (target_before_sha256 IS NULL)),
    CHECK ((target_after_kind IS NULL) = (target_after_sha256 IS NULL)),
    PRIMARY KEY (workspace_id, source_version_id, path, merged_into),
    FOREIGN KEY (workspace_id, source_version_id)
        REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX merge_bases_base_binary ON merge_bases(base_binary_sha256)
    WHERE base_binary_sha256 IS NOT NULL;
CREATE INDEX merge_bases_prior_binary ON merge_bases(prior_binary_sha256)
    WHERE prior_binary_sha256 IS NOT NULL;
CREATE TABLE secret_merge_bases (
    workspace_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    path TEXT NOT NULL,
    merged_into TEXT NOT NULL DEFAULT 'main' CHECK (merged_into IN ('main', 'named')),
    merge_seq INTEGER NOT NULL DEFAULT 1,
    base_exists INTEGER NOT NULL CHECK (base_exists IN (0, 1)),
    iv_base64 TEXT,
    auth_tag_base64 TEXT,
    ciphertext_base64 TEXT,
    byte_length INTEGER,
    prior_exists INTEGER NOT NULL CHECK (prior_exists IN (0, 1)),
    prior_iv_base64 TEXT,
    prior_auth_tag_base64 TEXT,
    prior_ciphertext_base64 TEXT,
    prior_byte_length INTEGER,
    target_before_sha256 TEXT,
    target_after_sha256 TEXT,
    CHECK (base_exists = 0 OR (iv_base64 IS NOT NULL AND auth_tag_base64 IS NOT NULL
        AND ciphertext_base64 IS NOT NULL AND byte_length IS NOT NULL)),
    CHECK (prior_exists = 0 OR (prior_iv_base64 IS NOT NULL AND prior_auth_tag_base64 IS NOT NULL
        AND prior_ciphertext_base64 IS NOT NULL AND prior_byte_length IS NOT NULL)),
    PRIMARY KEY (workspace_id, version_id, path, merged_into),
    FOREIGN KEY (workspace_id, version_id) REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE hosted_document_lines (workspace_id TEXT NOT NULL REFERENCES hosted_replicas(workspace_id) ON DELETE CASCADE, object_id TEXT NOT NULL, origin_id TEXT NOT NULL UNIQUE CHECK (origin_id GLOB '*/*'), last_outbound_seq INTEGER NOT NULL DEFAULT -1 CHECK (last_outbound_seq >= -1), PRIMARY KEY (workspace_id, object_id)) STRICT;
CREATE INDEX idx_engine_search_chat_key
    ON engine_search_chat_messages_fts_content(c0,c1,c2);
CREATE TABLE collection_reconcile_state (
    workspace_id        TEXT NOT NULL,
    version_id          TEXT NOT NULL,
    state_digest        TEXT,
    schema_digests_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(schema_digests_json)),
    PRIMARY KEY (workspace_id, version_id),
    FOREIGN KEY (workspace_id, version_id)
      REFERENCES versions(workspace_id, version_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_collection_record_fields_flagged
    ON collection_record_fields(workspace_id, version_id, record_id)
    WHERE validation_status = 'flagged';
CREATE INDEX moments_after_blob
    ON moments(after_blob_sha256) WHERE after_blob_sha256 IS NOT NULL;
CREATE INDEX moments_after_binary
    ON moments(after_binary_sha256) WHERE after_binary_sha256 IS NOT NULL;
CREATE INDEX moments_before_binary
    ON moments(before_binary_sha256) WHERE before_binary_sha256 IS NOT NULL;
CREATE INDEX snapshots_binary
    ON snapshots(binary_sha256) WHERE binary_sha256 IS NOT NULL;
CREATE INDEX fork_base_snapshots_binary
    ON fork_base_snapshots(binary_sha256) WHERE binary_sha256 IS NOT NULL;
CREATE INDEX materialization_jobs_content
    ON materialization_jobs(content_sha256, target_path, status);
CREATE INDEX owner_ydoc_outbox_entries_update
    ON owner_ydoc_outbox_entries(update_blob_digest) WHERE update_blob_digest IS NOT NULL;
CREATE INDEX live_device_update_applications_update
    ON live_device_update_applications(update_digest);
CREATE INDEX live_accepted_updates_update
    ON live_accepted_updates(update_sha256);
CREATE INDEX live_settlement_publication_states_blob
    ON live_settlement_publication_states(state_blob_sha256);
INSERT INTO sqlite_sequence (name, seq) VALUES ('chat_conversation_file_link_work', 0);
