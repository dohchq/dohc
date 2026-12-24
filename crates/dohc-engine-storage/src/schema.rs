//! The open ritual and the v2 fingerprint fence.
//!
//! `open_engine_db` is the **only** place pragmas are set. It
//! is ordered so the **fingerprint fence never mutates a rejected database**:
//!
//! 1. Reject a non-empty file too small to hold a SQLite header, before the
//!    connection is opened at all ([`reject_undersized_database`]).
//! 2. Open the connection with checkpoint-on-close off, so closing it on a
//!    refused store never folds a WAL that another build left into the file.
//! 3. Apply *session-scoped* pragmas only (`busy_timeout`, `foreign_keys`) —
//!    these live on the connection, not the file.
//! 4. Classify the fingerprint from read-only queries (`user_version`, table
//!    presence, the migration ledger). A v1/foreign store, or one whose ledger
//!    holds a migration a newer build ran, is rejected here, before any byte
//!    of the file is touched.
//! 5. Only for an accepted (fresh or v2) store: turn checkpoint-on-close back
//!    on, apply the *persistent* pragmas (`journal_mode = WAL`,
//!    `synchronous = NORMAL`), then run the migration ledger
//!    (`migration.rs`), then validate the required tables and `quick_check`.
//!    An actor's open (`open_engine_db_serving_first`) leaves `quick_check`,
//!    a pending migration's too, to the check that runs after the open.
//! 6. Only for an actor's owner store: finish a WAL long enough to refuse its
//!    writes, before the first of them.

use crate::error::StorageError;
use crate::faults::{FaultInjector, NoFaults};
use crate::limits::{
    ENGINE_SCHEMA_VERSION, ENGINE_SQLITE_BUSY_TIMEOUT_MS, SQLITE_DATABASE_HEADER_BYTES,
};
use crate::migration::{
    BASELINE_MIGRATION_ID, BASELINE_MIGRATIONS, MigrationContext, MigrationOutcome,
    RELEASED_TAIL_TRIGGERS, newer_build_refusal, run_migrations,
};
use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// SQLite VM steps per count of open work. A single long statement, such as a
/// migration or the integrity check on a large store, still moves the count
/// many times, and one atomic add per thousand steps costs nothing measurable.
pub(crate) const OPEN_WORK_STEP_OPS: std::ffi::c_int = 1_000;

/// Count the SQLite work of this open into `work` until [`stop_counting`], and
/// interrupt it once `cancelled` is set.
fn count_open_work(
    conn: &mut Connection,
    work: Option<Arc<AtomicU64>>,
    cancelled: Option<Arc<AtomicBool>>,
) -> Result<(), StorageError> {
    if work.is_none() && cancelled.is_none() {
        return Ok(());
    }
    conn.progress_handler(
        OPEN_WORK_STEP_OPS,
        Some(move || {
            if let Some(work) = &work {
                work.fetch_add(1, Ordering::Relaxed);
            }
            cancelled
                .as_ref()
                .is_some_and(|cancelled| cancelled.load(Ordering::Relaxed))
        }),
    )
    .map_err(StorageError::corrupt)
}

/// The open is done: later statements on this connection count nothing.
fn stop_counting(conn: &mut Connection) -> Result<(), StorageError> {
    conn.progress_handler(0, None::<fn() -> bool>)
        .map_err(StorageError::corrupt)
}

/// `synchronous = NORMAL`: the SQLite-recommended WAL setting and the TS
/// engine's effective posture. Durable across application/process crashes
/// (the crash tiers this crate tests); an OS crash or power loss can lose the
/// last commits. A pull and a version switch sync theirs
/// ([`crate::EngineStore::write_durable_with`]), as files change right after
/// them. Pinned and asserted on open so a weakened value fails a test rather
/// than passing silently.
const SYNCHRONOUS_NORMAL: i64 = 1;

/// The tables every valid v2 store must contain. Missing any of these on an
/// otherwise-v2-stamped database is `state-corrupt`.
const REQUIRED_TABLES: &[&str] = &[
    "replica_frontiers",
    "replica_documents",
    "replica_first_seen",
    "replica_restore_cancellations",
    "live_audit_base_publications",
    "live_audit_bases",
    "live_audit_base_conflicts",
    "live_audit_record_manifests",
    "live_audit_pending_exports",
    "live_audit_settlements",
    "live_audit_settlement_publications",
    "live_audit_settlement_conflicts",
    "live_audit_record_chunks",
    "live_audit_events",
    "live_audit_projection_authors",
    "live_audit_projection_contributions",
    "live_audit_event_publications",
    "live_audit_event_conflicts",
    "live_audit_held_records",
    "live_audit_held_blobs",
    "live_audit_held_exports",
    "live_accepted_updates",
    "live_accepted_checkpoints",
    "live_accepted_reader_history",
    "live_restore_fences",
    "live_restore_cancellations",
    "ydoc_owner_applied_frames",
    "ydoc_owner_taken_rows",
    "ydoc_owner_bindings",
    "owner_pending_settlements",
    "owner_pending_settlement_blobs",
    "relay_deferred_ops",
    "relay_deferred_blobs",
    "live_owner_adoptions",
    "live_owner_activations",
    "live_owner_retirements",
    "live_device_update_covers",
    "released_tail_generations",
    "released_hold_revisions",
    "live_device_bootstraps",
    "live_device_settlements",
    "live_empty_settlements",
    "live_settlement_publication_states",
    "live_settlement_publication_admissions",
    "live_settlement_attribution_unavailable",
    "ydoc_owner_base_sources",
    "ydoc_owner_activation_sources",
    "live_device_application_bindings",
    "live_device_update_applications",
    "live_device_application_first_seen",
    "engine_migrations",
    "engine_ownership",
    "engine_requests",
    // Versioning tables.
    "versioned_workspaces",
    "versions",
    "active_versions",
    "capture_file_holds",
    "held_outside_changes",
    "capture_first_imports",
    "work_references",
    "work_reference_outbox",
    "file_objects",
    "blobs",
    "path_aliases",
    "snapshots",
    "fork_base_snapshots",
    "merge_bases",
    "links",
    "link_sources",
    "link_occurrence_keys",
    "link_target_keys",
    "link_pending",
    "link_aliases",
    "link_index_state",
    "link_gc",
    "moments",
    "scene_asset_delete_authorities",
    "scene_asset_delete_authority_items",
    "collections",
    "collection_records",
    "collection_record_fields",
    "collection_field_history",
    "collection_relation_edges",
    "collection_historical_record_owners",
    "collection_historical_record_owner_backfills",
    "collection_reconcile_state",
    // Conflict-object tables.
    "conflicts",
    // Shadow fence token.
    "shadow_clone",
    // Durability tables.
    "binary_blobs",
    "materialization_jobs",
    "materialization_displacements",
    "materialization_retained",
    "materialization_displacement_reads",
    "materialization_staging_locations",
    "materialization_staged_dacls",
    // Secret-backed-file tables.
    "secret_files",
    "secret_fork_bases",
    "secret_merge_bases",
    "secret_moments",
    // Durable Y.Doc tables.
    "ydoc_docs",
    "markdown_write_obligations",
    "markdown_write_obligation_notice_dismissals",
    "ydoc_updates",
    "ydoc_native_authors",
    "ydoc_native_interval_authors",
    "ydoc_snapshots",
    "ydoc_deferred_updates",
    "ydoc_drain_reports",
    "ydoc_inactive_lineages",
    "ydoc_base_relay_candidates",
    "ydoc_recovery_decisions",
    "released_hold_copy_decisions",
    "owner_ydoc_outboxes",
    "owner_ydoc_outbox_entries",
    "owner_ydoc_outbox_refusals",
    "owner_live_stops",
    "live_document_changes",
    "share_view_file_lane",
    "replication_pending_conflict_bundles",
    "replication_pending_conflict_ops",
    "replication_pending_conflict_moments",
    "replication_pending_conflict_text_blobs",
    "replication_pending_conflict_binary_blobs",
    // Chats-domain tables.
    "chat_channels",
    "chat_channel_wire_ids",
    "chat_channel_placeholders",
    "chat_thread_read_state",
    "chat_threads",
    "chat_messages",
    "chat_reactions",
    "chat_decisions",
    "chat_attachments",
    "chat_conversation_file_links",
    "chat_conversation_file_link_state",
    "chat_conversation_file_link_work",
    "chat_pending_message_parents",
    "chat_pending_replication",
    "chat_agent_read_state",
    "chat_mentions",
    "chat_follows",
    "chat_feed_read_state",
    "chat_account_thread_read_state",
    "chat_account_read_seeds",
    "chat_joined_channels",
    "chat_bookmarks",
    "chat_bookmark_outbox",
    "chat_dispatch_ledger",
    "agent_run_records",
    "run_message_links",
    "chat_dispatch_pause",
    "chat_stage_receipts",
    // Search tables. The two FTS5 virtual tables show up in sqlite_schema
    // with type='table', so the same presence probe applies. Their internal
    // FTS5 shadow tables are not listed.
    "engine_search_files_fts",
    "engine_search_chat_messages_fts",
    "engine_search_index_state",
    // Replication, relay, and share cursors.
    "sync_identity",
    "replication_log",
    "replication_refused_moment_blobs",
    "replication_refused_ydoc_blobs",
    "replication_pending_refusals",
    "replication_peers",
    "sync_relay_cursors",
    "sync_relay_push_state",
    "shared_channel_cursors",
    "shared_channel_peers",
    "shared_channel_push_state",
    "share_view_cursors",
    "share_view_fences",
    "hosted_replicas",
    "hosted_documents",
    "hosted_document_lines",
    "hosted_withheld_befores",
    "hosted_deferred_ops",
    "hosted_retired_files",
    "hosted_parked_snapshots",
    "hosted_parked_path_aliases",
    // Proposal scan position.
    "share_proposal_push_state",
    // The direct lane's position and per-file decisions.
    "share_direct_write_state",
    "share_direct_write_marks",
    "share_direct_write_plan",
    "chat_conversation_revisions",
    "automation_subscriptions",
    "automation_claims",
    "merged_moments",
    "automation_presses",
    "automation_schedule_marks",
    "remote_changes",
];

/// Columns a migration added to an existing table, which the table's presence
/// does not prove.
const REQUIRED_COLUMNS: &[(&str, &str)] = &[
    ("live_audit_events", "restore_generation"),
    ("versions", "archived_at_ms"),
    ("merge_bases", "merge_seq"),
    ("secret_merge_bases", "merge_seq"),
    ("replication_refused_ydoc_blobs", "reason"),
    ("replication_refused_ydoc_blobs", "relay_seq"),
    ("replication_refused_ydoc_blobs", "replication_epoch"),
    ("replication_refused_ydoc_blobs", "stream_identity"),
    ("replication_refused_ydoc_blobs", "replayed"),
    ("replication_refused_ydoc_blobs", "counted"),
];

/// How an existing file was classified by the fingerprint fence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Disposition {
    /// Empty file (or brand-new): run the migration ledger.
    Fresh,
    /// Already a v2 store: run pending migrations (if any), then validate.
    ExistingV2,
}

/// Open-or-create the engine database at `path`, applying the full open ritual
/// and the v1-vs-v2 fingerprint fence, then running the ordered migration
/// ledger. Any non-v2 fingerprint is rejected without mutating the file.
pub(crate) struct OpenedEngineDb {
    pub conn: Connection,
    pub freshly_created: bool,
    pub checkpoints: Option<crate::checkpoint::Checkpoints>,
    /// The open left the store's pages unchecked, for a check that runs
    /// while the store serves.
    pub pages_unchecked: bool,
}

/// `work`, when given, counts the SQLite work of the open as it runs.
pub(crate) fn open_engine_db(
    path: &Path,
    now_ms: i64,
    work: Option<Arc<AtomicU64>>,
) -> Result<OpenedEngineDb, StorageError> {
    open_engine_db_with_root_token(path, now_ms, None, work)
}

pub(crate) fn open_engine_db_with_root_token(
    path: &Path,
    now_ms: i64,
    root_token: Option<&str>,
    work: Option<Arc<AtomicU64>>,
) -> Result<OpenedEngineDb, StorageError> {
    open_engine_db_configured(path, now_ms, root_token, work, false, false, None, false)
}

pub(crate) fn store_is_passive(conn: &Connection) -> Result<bool, StorageError> {
    let has_role: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('engine_ownership') WHERE name='store_role')",
        [], |row| row.get(0),
    ).map_err(StorageError::corrupt)?;
    if !has_role {
        let role_migrated: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM engine_migrations WHERE id='v2-engine-store-role' AND completed_at IS NOT NULL)",
            [], |row| row.get(0),
        ).map_err(StorageError::corrupt)?;
        return if role_migrated {
            Err(StorageError::StateCorrupt { source: None })
        } else {
            Ok(false)
        };
    }
    let role: String = conn
        .query_row(
            "SELECT store_role FROM engine_ownership WHERE rowid_guard=1",
            [],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt)?;
    match role.as_str() {
        "owner" => Ok(false),
        "passive" => Ok(true),
        _ => Err(StorageError::StateCorrupt { source: None }),
    }
}

pub(crate) fn open_engine_db_with_store_role(
    path: &Path,
    now_ms: i64,
    root_token: Option<&str>,
    work: Option<Arc<AtomicU64>>,
    passive: bool,
) -> Result<OpenedEngineDb, StorageError> {
    open_engine_db_configured(path, now_ms, root_token, work, false, passive, None, false)
}

/// Migrate an existing store of the given role as an ordinary open does,
/// interrupted once `cancelled` is set.
pub(crate) fn open_engine_db_cancellable(
    path: &Path,
    now_ms: i64,
    passive: bool,
    cancelled: Arc<AtomicBool>,
) -> Result<OpenedEngineDb, StorageError> {
    open_engine_db_configured(
        path,
        now_ms,
        None,
        None,
        false,
        passive,
        Some(cancelled),
        false,
    )
}

pub(crate) fn open_engine_db_for_actor(
    path: &Path,
    now_ms: i64,
    root_token: Option<&str>,
    work: Option<Arc<AtomicU64>>,
) -> Result<OpenedEngineDb, StorageError> {
    open_engine_db_configured(path, now_ms, root_token, work, true, false, None, false)
}

/// An actor's open of an owner or passive store that leaves the pages of an
/// existing store unchecked, for a check that runs while the store serves. Its
/// pending migrations commit without that check too. A store whose pages
/// failed such a check is checked here, before it serves or migrates.
pub(crate) fn open_engine_db_serving_first(
    path: &Path,
    now_ms: i64,
    root_token: Option<&str>,
    work: Option<Arc<AtomicU64>>,
    passive: bool,
) -> Result<OpenedEngineDb, StorageError> {
    open_engine_db_configured(
        path, now_ms, root_token, work, !passive, passive, None, true,
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "one open ritual serves every kind of open"
)]
pub(crate) fn open_engine_db_configured(
    path: &Path,
    now_ms: i64,
    root_token: Option<&str>,
    work: Option<Arc<AtomicU64>>,
    background_checkpoints: bool,
    passive: bool,
    cancelled: Option<Arc<AtomicBool>>,
    pages_later: bool,
) -> Result<OpenedEngineDb, StorageError> {
    // Step 1: "is this file empty?" is our question, not the VFS's.
    reject_undersized_database(path)?;
    let (work_again, cancelled_again) = (work.clone(), cancelled.clone());

    let mut conn = crate::open_store(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )
    .map_err(StorageError::corrupt)?;
    // The last connection to close a WAL database checkpoints it. A build
    // that crashed can leave its commits in the WAL, and refusing its store
    // must not fold them into engine.db.
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
        .map_err(StorageError::corrupt)?;
    count_open_work(&mut conn, work, cancelled)?;

    // Step 2: session-scoped pragmas only — these do not touch the file.
    apply_session_pragmas(&conn)?;
    if background_checkpoints {
        conn.pragma_update(None, "wal_autocheckpoint", 0)
            .map_err(StorageError::persist)?;
    }

    // Step 3: classify from read-only queries. A rejected store returns here
    // before any persistent pragma runs, so the file is left byte-unchanged.
    // One snapshot, so a store another opener commits meanwhile is seen whole.
    let disposition = {
        let snapshot = conn
            .unchecked_transaction()
            .map_err(StorageError::corrupt)?;
        classify_fingerprint(&snapshot)?
    };
    crate::migration::refuse_declared_v1_evidence(&conn)?;
    // A store whose pages failed a check after an earlier open, or whose
    // check could not finish, is checked before anything is written to it.
    let marked = pages_later && crate::page_check::marked(path);
    let checked_first = marked && disposition == Disposition::ExistingV2;
    if checked_first {
        integrity_check(&conn)?;
    }
    let pages_unchecked = pages_later && disposition != Disposition::Fresh && !marked;

    if disposition == Disposition::ExistingV2 {
        if store_is_passive(&conn)? != passive {
            return Err(StorageError::InvalidInput {
                reason: "engine store role mismatch",
            });
        }
        if passive {
            crate::store::install_passive_guards(&conn)?;
        }
    }

    // Step 4: the store is ours. Actor connections leave close checkpoints
    // to the background connection, including failed startup and worker exits.
    conn.set_db_config(
        DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
        background_checkpoints,
    )
    .map_err(StorageError::corrupt)?;
    apply_persistent_pragmas(&conn)?;
    // The writer reads the hot pages of every request. A 16 MiB page cache
    // (SQLite's default is 2 MiB) stays small for several open homes on a phone.
    conn.pragma_update(None, "cache_size", WRITER_CACHE_SIZE_KIB)
        .map_err(StorageError::corrupt)?;
    let checkpoints = if background_checkpoints && !passive {
        Some(crate::checkpoint::Checkpoints::start(path)?)
    } else {
        None
    };

    // Production uses `NoFaults`, so a `Crashed` outcome is unreachable here
    // (the migration fault points are exercised by `migration.rs`'s tests).
    let mut ctx = MigrationContext::current(now_ms);
    // Initial ownership and the schema commit together. Existing stores never
    // acquire a new binding merely because the caller supplies a token.
    if disposition == Disposition::Fresh {
        ctx.initial_root_token = root_token.map(str::to_owned);
    }
    ctx.pages_checked_after_open = pages_unchecked;
    let no_faults = NoFaults;
    let newly_applied = if disposition == Disposition::Fresh {
        if !crate::new_store::create(&mut conn, &ctx, passive, &no_faults)? {
            // Another opener made this store since step 3. Its role and pages
            // are checked as any existing store's are, before a checkpoint.
            conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
                .map_err(StorageError::corrupt)?;
            drop(checkpoints);
            drop(conn);
            return open_engine_db_configured(
                path,
                now_ms,
                root_token,
                work_again,
                background_checkpoints,
                passive,
                cancelled_again,
                pages_later,
            );
        }
        0
    } else {
        match run_migrations(
            &mut conn,
            BASELINE_MIGRATIONS,
            &ctx,
            &no_faults as &dyn FaultInjector,
        )? {
            MigrationOutcome::Applied { newly_applied } => newly_applied,
            MigrationOutcome::Crashed => {
                return Err(StorageError::MigrationFailed { source: None });
            }
        }
    };

    if passive {
        crate::store::install_passive_guards(&conn)?;
    }

    validate_v2(&conn)?;
    // A fresh store has no pages to wait for. A marked store was checked
    // above, and is checked again only if a migration has written since.
    if !pages_unchecked {
        if !checked_first || newly_applied > 0 {
            integrity_check(&conn)?;
        }
        if marked {
            crate::page_check::unmark(path);
        }
    }
    stop_counting(&mut conn)?;
    crate::search_generation::install(&mut conn).map_err(StorageError::corrupt)?;
    if let Some(checkpoints) = &checkpoints {
        if disposition == Disposition::Fresh {
            checkpoints.checkpoint_fresh_schema(&conn);
        } else {
            checkpoints.finish_leftover_wal(&conn)?;
            if newly_applied > 0 {
                checkpoints.checkpoint_migration_tail_if_small(&conn);
            }
        }
        checkpoints.request();
    }
    Ok(OpenedEngineDb {
        conn,
        checkpoints,
        freshly_created: disposition == Disposition::Fresh,
        pages_unchecked,
    })
}

/// Open an existing, fully migrated v2 store without creating files, changing
/// persistent pragmas, or applying migrations. This is the reader primitive
/// for daemon requests that run while another engine owns workspace writes.
/// Its checks stop once `cancelled` is set. Without `pages`, it checks the
/// schema but not the pages, for a store whose open writer already did.
pub(crate) fn open_engine_db_read_only(
    path: &Path,
    work: Option<Arc<AtomicU64>>,
    cancelled: Option<Arc<AtomicBool>>,
    pages: bool,
) -> Result<OpenedEngineDb, StorageError> {
    reject_undersized_database(path)?;
    let mut conn =
        crate::open_store(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(StorageError::corrupt)?;
    count_open_work(&mut conn, work, cancelled)?;
    apply_session_pragmas(&conn)?;
    validate_current(&mut conn, pages)?;
    stop_counting(&mut conn)?;
    Ok(OpenedEngineDb {
        conn,
        freshly_created: false,
        checkpoints: None,
        pages_unchecked: false,
    })
}

/// Check the schema and the pages of the existing, current store at `path`
/// on a read-only connection of its own, stopping once `stop` says so. A
/// check that stopped fails, and only its caller knows that it stopped.
///
/// `stop` is asked at every step. The page check steps once for each b-tree
/// page, so one step in a thousand could leave the check reading for hundreds
/// of megabytes after `stop` turned true. SQLite offers no step within a
/// page's overflow chains or within the list of free pages, and no other way
/// to stop there, so the check reads each of those to its end.
pub(crate) fn check_pages_until(
    path: &Path,
    stop: impl FnMut() -> bool + Send + 'static,
) -> Result<(), StorageError> {
    reject_undersized_database(path)?;
    let mut conn =
        crate::open_store(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(StorageError::corrupt)?;
    conn.progress_handler(1, Some(stop))
        .map_err(StorageError::corrupt)?;
    apply_session_pragmas(&conn)?;
    validate_current(&mut conn, true)
}

/// The ledger of an existing v2 store that a read-only open may find,
/// classified before the schema is validated: a store an older build last
/// opened can lack tables this build requires.
pub(crate) fn classify_existing(
    conn: &Connection,
) -> Result<crate::migration::LedgerState, StorageError> {
    if classify_fingerprint(conn)? != Disposition::ExistingV2 {
        return Err(StorageError::StateCorrupt { source: None });
    }
    crate::migration::refuse_declared_v1_evidence(conn)?;
    crate::migration::classify_ledger(conn, BASELINE_MIGRATIONS)
}

/// Refuse a store this build cannot read as it is, then check it, its pages
/// only when `pages` is set.
fn validate_current(conn: &mut Connection, pages: bool) -> Result<(), StorageError> {
    if classify_existing(conn)? == crate::migration::LedgerState::Pending {
        return Err(StorageError::MigrationPending);
    }
    if pages {
        return check_current(conn);
    }
    validate_v2(conn)?;
    crate::search_generation::install(conn).map_err(StorageError::corrupt)
}

/// Check a current store's schema and pages once and ready its queries.
pub(crate) fn check_current(conn: &mut Connection) -> Result<(), StorageError> {
    validate_v2(conn)?;
    integrity_check(conn)?;
    crate::search_generation::install(conn).map_err(StorageError::corrupt)
}

/// Reject an existing, non-empty file that is too small to hold a SQLite
/// header, before the connection is opened (so the rejected file is left
/// byte-unchanged).
///
/// SQLite's unix VFS reports a file size of exactly 1 byte as 0 — a deliberate
/// adjustment for the OS-X msdos `findInodeInfo` workaround (`unixFileSize`,
/// ticket #3260). An `engine.db` truncated to one byte is therefore handed to
/// us as a brand-new empty database, classified `Fresh`, and silently
/// initialized over. The win32 VFS makes no such adjustment, which is why the
/// gap escaped only on POSIX hosts. Answering the size question ourselves keeps
/// the fence's contract — never re-initialize over a damaged store — VFS
/// independent.
///
/// One byte is genuinely ambiguous: on a macOS msdos volume `findInodeInfo`
/// writes an ASCII `S` into a zero-size file, which is also the first byte of
/// every SQLite header, so a crash sentinel and a database truncated to its
/// first byte are indistinguishable. We resolve that fail-closed — an
/// unrecoverable workspace reported as corrupt costs a manual delete; the other
/// way round costs the workspace.
pub(crate) fn reject_undersized_database(path: &Path) -> Result<(), StorageError> {
    let size = match std::fs::metadata(path) {
        Ok(metadata) => metadata.len(),
        // Absent is the create path; any other stat failure surfaces as the
        // connection open's own typed error below.
        Err(_) => return Ok(()),
    };
    if size > 0 && size < SQLITE_DATABASE_HEADER_BYTES {
        return Err(StorageError::StateCorrupt { source: None });
    }
    Ok(())
}

/// The writer connection's page cache, as SQLite's negative KiB form.
const WRITER_CACHE_SIZE_KIB: i64 = -16_000;

/// Engine queries reuse a few hundred cached statements; rusqlite keeps 16 by
/// default, so a busy connection kept re-preparing statements it had just
/// evicted.
const PREPARED_STATEMENT_CACHE_CAPACITY: usize = 256;

pub(crate) fn apply_session_pragmas(conn: &Connection) -> Result<(), StorageError> {
    conn.set_prepared_statement_cache_capacity(PREPARED_STATEMENT_CACHE_CAPACITY);
    conn.busy_timeout(std::time::Duration::from_millis(u64::from(
        ENGINE_SQLITE_BUSY_TIMEOUT_MS,
    )))
    .map_err(StorageError::corrupt)?;
    conn.pragma_update(None, "foreign_keys", true)
        .map_err(StorageError::corrupt)?;
    set_checkpoint_fullfsync(conn).map_err(StorageError::corrupt)?;
    Ok(())
}

/// A checkpoint must not recycle a durable WAL before its copied pages reach
/// permanent storage on macOS. Every connection that checkpoints sets this.
pub(crate) fn set_checkpoint_fullfsync(conn: &Connection) -> rusqlite::Result<()> {
    conn.pragma_update(None, "checkpoint_fullfsync", cfg!(target_os = "macos"))
}

fn apply_persistent_pragmas(conn: &Connection) -> Result<(), StorageError> {
    let journal_mode: String = conn
        .pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))
        .map_err(StorageError::corrupt)?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        return Err(StorageError::StateCorrupt { source: None });
    }

    conn.pragma_update(None, "synchronous", SYNCHRONOUS_NORMAL)
        .map_err(StorageError::corrupt)?;
    let synchronous: i64 = conn
        .pragma_query_value(None, "synchronous", |row| row.get(0))
        .map_err(StorageError::corrupt)?;
    if synchronous != SYNCHRONOUS_NORMAL {
        return Err(StorageError::StateCorrupt { source: None });
    }
    Ok(())
}

fn classify_fingerprint(conn: &Connection) -> Result<Disposition, StorageError> {
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(StorageError::corrupt)?;

    // A store a newer build migrated needs that build, whatever `user_version`
    // it stamped. This build cannot know what the newer migration changed, so
    // it must not run here, and a rebuild would move the store aside. A file
    // with no ledger, such as a fresh one, answers `None`.
    match newer_build_refusal(conn, BASELINE_MIGRATIONS) {
        Ok(Some(refused)) => return Err(refused),
        Ok(None) => {}
        // Our own store must have a readable ledger.
        Err(err) if version == ENGINE_SCHEMA_VERSION => return Err(StorageError::corrupt(err)),
        // Any other fingerprint is judged below; an unreadable ledger proves
        // nothing about it.
        Err(_) => {}
    }

    match version {
        ENGINE_SCHEMA_VERSION => Ok(Disposition::ExistingV2),
        0 => {
            // Either a brand-new empty file or a non-empty foreign database that
            // never stamped a version. Refuse to init over the latter — any user
            // object (table, view, index, trigger) marks the file as someone
            // else's.
            if has_any_user_object(conn)? {
                Err(StorageError::ForeignDatabase)
            } else {
                Ok(Disposition::Fresh)
            }
        }
        other => {
            // A non-recognized `user_version` is normally a real foreign
            // fingerprint (e.g. a valid v1 TS database) → export/reset. But a
            // corrupt page-1 header can read `user_version` as garbage; that is
            // corruption (restore from backup), not an unsupported version.
            // Distinguish by a read-only integrity probe: a store that fails
            // `quick_check` is classified corrupt regardless of the version it
            // claims. (A genuine foreign db passes the probe.)
            if probe_integrity_ok(conn) {
                Err(StorageError::UnsupportedFingerprint {
                    found: other,
                    expected: ENGINE_SCHEMA_VERSION,
                })
            } else {
                Err(StorageError::StateCorrupt { source: None })
            }
        }
    }
}

/// A read-only `quick_check` probe used during classification. Returns `false`
/// on any failure (a corrupt store that cannot even be checked is not "ok"). No
/// file mutation — safe to run before the persistent pragmas.
fn probe_integrity_ok(conn: &Connection) -> bool {
    conn.pragma_query_value(None, "quick_check", |row| row.get::<_, String>(0))
        .map(|result| result.eq_ignore_ascii_case("ok"))
        .unwrap_or(false)
}

pub(crate) fn has_any_user_object(conn: &Connection) -> Result<bool, StorageError> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
            [],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt)?;
    Ok(count > 0)
}

fn validate_v2(conn: &Connection) -> Result<(), StorageError> {
    let mut missing_tables: std::collections::HashSet<&[u8]> = REQUIRED_TABLES
        .iter()
        .map(|table| table.as_bytes())
        .collect();
    {
        let mut statement = conn
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
            .map_err(StorageError::corrupt)?;
        let mut rows = statement.query([]).map_err(StorageError::corrupt)?;
        while let Some(row) = rows.next().map_err(StorageError::corrupt)? {
            // Match BINARY TEXT names without decoding unrelated schema names.
            if let rusqlite::types::ValueRef::Text(name) =
                row.get_ref(0).map_err(StorageError::corrupt)?
            {
                missing_tables.remove(name);
            }
        }
    }
    for table in REQUIRED_TABLES {
        if missing_tables.contains(table.as_bytes()) {
            return Err(StorageError::StateCorrupt { source: None });
        }
    }
    for (table, column) in REQUIRED_COLUMNS {
        let present: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
                [table, column],
                |row| row.get(0),
            )
            .map_err(StorageError::corrupt)?;
        if !present {
            return Err(StorageError::StateCorrupt { source: None });
        }
    }
    let triggers = conn
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'")
        .map_err(StorageError::corrupt)?
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(StorageError::corrupt)?
        .collect::<Result<std::collections::HashSet<_>, _>>()
        .map_err(StorageError::corrupt)?;
    if !RELEASED_TAIL_TRIGGERS
        .iter()
        .all(|trigger| triggers.contains(*trigger))
    {
        return Err(StorageError::StateCorrupt { source: None });
    }
    // The baseline ledger row is our own-store fingerprint beyond table names.
    let baseline_present: bool = conn
        .query_row(
            "SELECT 1 FROM engine_migrations WHERE id = ?1",
            [BASELINE_MIGRATION_ID],
            |_| Ok(true),
        )
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(false),
            other => Err(StorageError::corrupt(other)),
        })?;
    if !baseline_present {
        return Err(StorageError::StateCorrupt { source: None });
    }
    Ok(())
}

pub(crate) fn integrity_check(conn: &Connection) -> Result<(), StorageError> {
    let result: String = conn
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(StorageError::corrupt)?;
    if result.eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        Err(StorageError::StateCorrupt { source: None })
    }
}

#[cfg(test)]
mod tests {
    /// Times a store open on a store of a chosen size, one step per run so a
    /// caller can empty the operating system's file cache between steps.
    /// `DOHC_MEASURE_STORE` names the store file and `DOHC_MEASURE_STEP` the step:
    /// `build` writes a store of `DOHC_MEASURE_MB` megabytes as the build before
    /// the last `DOHC_MEASURE_PENDING` migrations left it, `fill` adds that many
    /// megabytes to a store an engine made, `check` times one `quick_check`,
    /// `open` times an open that checks the pages first, and `open-serving`
    /// the open an engine's actor does, which leaves them to a later check.
    #[test]
    #[ignore = "manual store-open cost measurement"]
    fn store_open_cost_on_a_sized_store() {
        use crate::migration::{BASELINE_MIGRATIONS, MigrationContext, run_migrations};
        assert!(
            !std::hint::black_box(cfg!(debug_assertions)),
            "run with --release"
        );
        let setting = |name: &str| std::env::var(name).ok();
        let path = std::path::PathBuf::from(setting("DOHC_MEASURE_STORE").expect("a store path"));
        let pages = |conn: &rusqlite::Connection| -> i64 {
            conn.pragma_query_value(None, "page_count", |row| row.get(0))
                .unwrap()
        };
        let applied = |conn: &rusqlite::Connection| -> i64 {
            conn.query_row("SELECT count(*) FROM engine_migrations", [], |row| {
                row.get(0)
            })
            .unwrap()
        };
        // A third each of note text, live update blobs and sync log rows, which hold most of a real store.
        // The log rows are the size of a small edit, so the store has many index pages to check.
        let fill = |conn: &rusqlite::Connection| {
            let megabytes: i64 = setting("DOHC_MEASURE_MB").map_or(256, |v| v.parse().unwrap());
            let third = megabytes * 1024 * 1024 / 3;
            conn.execute_batch(&format!(
                "BEGIN;
                 WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<{texts})
                 INSERT INTO blobs SELECT 'text-'||x, 4096, hex(randomblob(2048)) FROM n;
                 WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<{updates})
                 INSERT INTO binary_blobs SELECT 'update-'||x, 256, randomblob(256) FROM n;
                 WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<{rows})
                 INSERT INTO replication_log
                   (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported)
                 SELECT 'workspace', 'origin-'||(x % 7), x, 'measure', hex(randomblob(128)), x, 0 FROM n;
                 COMMIT;
                 PRAGMA wal_checkpoint(TRUNCATE);",
                texts = third / 4200,
                updates = third / 300,
                rows = third / 420,
            ))
            .unwrap();
        };
        match setting("DOHC_MEASURE_STEP").as_deref() {
            Some("build") => {
                let pending: usize =
                    setting("DOHC_MEASURE_PENDING").map_or(2, |v| v.parse().unwrap());
                let mut conn = rusqlite::Connection::open(&path).unwrap();
                conn.pragma_update(None, "journal_mode", "WAL").unwrap();
                run_migrations(
                    &mut conn,
                    &BASELINE_MIGRATIONS[..BASELINE_MIGRATIONS.len() - pending],
                    &MigrationContext::current(1),
                    &crate::faults::NoFaults,
                )
                .unwrap();
                fill(&conn);
                println!(
                    "STORE_OPEN_MEASUREMENT {{\"step\":\"build\",\"bytes\":{},\"pages\":{},\"migrationsApplied\":{},\"migrationsPending\":{pending}}}",
                    std::fs::metadata(&path).unwrap().len(),
                    pages(&conn),
                    applied(&conn),
                );
            }
            Some("fill") => {
                let conn = rusqlite::Connection::open(&path).unwrap();
                fill(&conn);
                println!(
                    "STORE_OPEN_MEASUREMENT {{\"step\":\"fill\",\"bytes\":{},\"pages\":{}}}",
                    std::fs::metadata(&path).unwrap().len(),
                    pages(&conn),
                );
            }
            Some("check") => {
                let conn = rusqlite::Connection::open_with_flags(
                    &path,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
                .unwrap();
                let start = std::time::Instant::now();
                let result: String = conn
                    .pragma_query_value(None, "quick_check", |row| row.get(0))
                    .unwrap();
                let check_ms = start.elapsed().as_millis();
                assert_eq!(result, "ok");
                println!(
                    "STORE_OPEN_MEASUREMENT {{\"step\":\"check\",\"checkMs\":{check_ms},\"pages\":{}}}",
                    pages(&conn)
                );
            }
            Some(step @ ("open" | "open-serving")) => {
                let before = applied(&rusqlite::Connection::open(&path).unwrap());
                let start = std::time::Instant::now();
                let opened = if step == "open" {
                    super::open_engine_db(&path, 2, None)
                } else {
                    super::open_engine_db_serving_first(&path, 2, None, None, false)
                }
                .unwrap();
                let open_ms = start.elapsed().as_millis();
                println!(
                    "STORE_OPEN_MEASUREMENT {{\"step\":\"{step}\",\"openMs\":{open_ms},\"migrationsRun\":{},\"pages\":{}}}",
                    applied(&opened.conn) - before,
                    pages(&opened.conn)
                );
            }
            other => panic!(
                "DOHC_MEASURE_STEP is build, fill, check, open or open-serving, not {other:?}"
            ),
        }
    }

    #[test]
    fn checkpoint_fullfsync_is_set_for_the_connection_lifetime() {
        let directory = dohc_test_scratch::ScratchDir::new_named("checkpoint-sync").unwrap();
        let path = directory.path().join("store.sqlite");
        let expected = i64::from(cfg!(target_os = "macos"));
        let setting = |conn: &rusqlite::Connection| -> rusqlite::Result<i64> {
            conn.pragma_query_value(None, "checkpoint_fullfsync", |row| row.get(0))
        };
        for _ in 0..2 {
            let store = crate::EngineStore::open(&path, 0).unwrap();
            store
                .read_with(|conn| {
                    assert_eq!(setting(conn)?, expected);
                    Ok::<_, rusqlite::Error>(())
                })
                .unwrap();
        }
        // The background checkpointer copies WAL pages too.
        let background = crate::checkpoint::Checkpoints::connection(&path).unwrap();
        assert_eq!(setting(&background).unwrap(), expected);
    }

    #[test]
    fn writer_keeps_a_larger_page_and_statement_cache() {
        let directory = dohc_test_scratch::ScratchDir::new_named("writer-cache").unwrap();
        let path = directory.path().join("store.sqlite");
        let store = crate::EngineStore::open(&path, 0).unwrap();
        store
            .read_with(|conn| {
                let cache_size: i64 =
                    conn.pragma_query_value(None, "cache_size", |row| row.get(0))?;
                assert_eq!(cache_size, super::WRITER_CACHE_SIZE_KIB);
                // A statement stays prepared after 32 others, twice rusqlite's
                // default of 16: SQLite counts its runs across both uses.
                conn.flush_prepared_statement_cache();
                let run = |sql: &str| -> rusqlite::Result<i32> {
                    let mut statement = conn.prepare_cached(sql)?;
                    statement.query_row([], |row| row.get::<_, i64>(0))?;
                    Ok(statement.get_status(rusqlite::StatementStatus::Run))
                };
                assert_eq!(run("SELECT 0")?, 1);
                for index in 1..=32 {
                    run(&format!("SELECT {index}"))?;
                }
                assert_eq!(run("SELECT 0")?, 2);
                Ok::<_, rusqlite::Error>(())
            })
            .unwrap();
    }

    #[test]
    fn current_schema_rejects_each_missing_added_column() {
        let image = closed_schema_image();
        for (table, column) in super::REQUIRED_COLUMNS {
            let (_directory, path, connection) = copied_schema_connection(&image);
            connection
                .execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column}"))
                .unwrap();
            drop(connection);
            assert!(
                matches!(
                    crate::EngineStore::open(&path, 0),
                    Err(crate::StorageError::StateCorrupt { .. })
                ),
                "missing {table}.{column}"
            );
        }
    }

    fn closed_schema_image() -> Vec<u8> {
        let directory = dohc_test_scratch::ScratchDir::new_named("schema-image").unwrap();
        let path = directory.path().join("store.sqlite");
        drop(crate::EngineStore::open(&path, 0).unwrap());
        assert!(!path.with_file_name("store.sqlite-wal").exists());
        assert!(!path.with_file_name("store.sqlite-shm").exists());
        std::fs::read(path).unwrap()
    }

    fn copied_schema_connection(
        image: &[u8],
    ) -> (
        dohc_test_scratch::ScratchDir,
        std::path::PathBuf,
        rusqlite::Connection,
    ) {
        let directory = dohc_test_scratch::ScratchDir::new_named("schema-copy").unwrap();
        let path = directory.path().join("store.sqlite");
        std::fs::write(&path, image).unwrap();
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.pragma_update(None, "foreign_keys", false).unwrap();
        (directory, path, conn)
    }

    #[test]
    fn v2_validation_rechecks_committed_ddl_and_both_real_open_paths() {
        let image = closed_schema_image();
        let (_directory, path, conn) = copied_schema_connection(&image);
        super::validate_v2(&conn).unwrap();
        let writer = rusqlite::Connection::open(&path).unwrap();
        writer
            .execute_batch("BEGIN IMMEDIATE; DROP TABLE live_audit_base_publications; COMMIT;")
            .unwrap();
        assert!(matches!(
            super::validate_v2(&conn),
            Err(crate::StorageError::StateCorrupt { source: None })
        ));
        drop(writer);
        drop(conn);
        assert!(matches!(
            crate::EngineStore::open(&path, 1),
            Err(crate::StorageError::StateCorrupt { source: None })
        ));
        assert!(matches!(
            crate::EngineStore::open_read_only(&path),
            Err(crate::StorageError::StateCorrupt { source: None })
        ));
    }
}
