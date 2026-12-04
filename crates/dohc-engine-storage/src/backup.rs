//! Verified, restore-tested backups.
//!
//! A backup is done when a restore test proves the copy is openable and
//! consistent, not when the bytes are copied. This module:
//!
//! 1. **Preflights free space** through the [`FreeSpaceProbe`] seam and refuses
//!    on disk-full before touching anything — it never deletes the only valid
//!    source to make room.
//! 2. **Copies** the live database with `VACUUM INTO` (a clean, WAL-free single-
//!    file snapshot) into a private recovery directory the caller places
//!    outside the workspace root (owner-only where supported; the caller keeps
//!    it excluded from watch/search/sync).
//! 3. **Restore-tests**: opens the copy read-only, runs `integrity_check`, and
//!    compares row counts of the durable tables against the source. Only then
//!    is the manifest written and the backup declared valid.
//! 4. **Writes a redaction-safe manifest** (opaque engine id, build, schema
//!    fingerprint, checksum, size, retention), never document content. A
//!    backup with no manifest is invalid-by-absence and never counted.
//! 5. **Reads back through [`load_valid_backup`]**, which returns `None` for a
//!    missing manifest or a checksum that no longer matches the db bytes
//!    (tamper or partial write). A backup is trusted only through this
//!    validated read path.
//!
//! Two named fault points make the crash boundary testable:
//! `backup.after-copy-before-manifest` and `backup.during-restore-verify`.
//!
//! **Same-stem republish window.** When a backup reuses an existing stem, the
//! copy is staged and verified first, then published by atomic rename. The
//! prior manifest is cleared just before the rename, so it can never describe
//! the newly published db. For a narrow window that stem has a db but no
//! manifest. [`load_valid_backup`] reports it invalid-by-absence, and a retry
//! rewrites the manifest. The live source database and every other stem's
//! backup are untouched. The guarantee is "never destroy a valid restore
//! point to make room for an unverified one", not "the target stem is
//! atomically valid at every instant".

use crate::error::StorageError;
use crate::faults::{FaultInjector, FaultPoint};
use crate::limits::ENGINE_SCHEMA_VERSION;
use crate::store::EngineStore;
use rusqlite::{Connection, OpenFlags};
use std::io::Read;
use std::path::{Path, PathBuf};

/// The durable tables whose row counts a restore test compares source-vs-copy.
/// A mismatch means the copy is not a faithful snapshot — the backup fails.
const COMPARED_TABLES: &[&str] = &[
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
    "versioned_workspaces",
    "versions",
    "active_versions",
    "file_objects",
    "capture_file_holds",
    "held_outside_changes",
    "capture_first_imports",
    "work_references",
    "work_reference_outbox",
    "blobs",
    "binary_blobs",
    "path_aliases",
    "snapshots",
    "fork_base_snapshots",
    "merge_bases",
    "moments",
    "scene_asset_delete_authorities",
    "scene_asset_delete_authority_items",
    "collections",
    "collection_records",
    "collection_record_fields",
    "collection_field_history",
    "collection_relation_edges",
    "materialization_jobs",
    "materialization_displacements",
    "materialization_retained",
    "materialization_displacement_reads",
    "materialization_staging_locations",
    "materialization_staged_dacls",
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
    "sync_identity",
    "replication_log",
    "hosted_replicas",
    "hosted_documents",
    "hosted_document_lines",
    "hosted_withheld_befores",
    "hosted_deferred_ops",
    "hosted_retired_files",
    "hosted_parked_snapshots",
    "hosted_parked_path_aliases",
    "replication_refused_moment_blobs",
    "replication_refused_ydoc_blobs",
    "replication_pending_conflict_bundles",
    "replication_pending_conflict_ops",
    "replication_pending_conflict_moments",
    "replication_pending_conflict_text_blobs",
    "replication_pending_conflict_binary_blobs",
    // Secret-backed-file tables: their ciphertext tips / fork bases /
    // history moments are durable state, so a backup missing or truncating them
    // must fail the restore-test row-count compare (never mark a lossy copy
    // verified).
    "secret_files",
    "secret_fork_bases",
    "secret_merge_bases",
    "secret_moments",
];

/// Extra headroom (bytes) required over the source size before a backup is
/// allowed — the copy plus its short-lived restore-test open.
const BACKUP_HEADROOM_BYTES: u64 = 4 * 1024 * 1024;

/// A seam over "how much free space does this volume have". Behind a trait so
/// the disk-full behavior is testable without actually filling a disk
/// (portability guardrail 2: fs access behind the same seams as the clock).
pub trait FreeSpaceProbe: Send + Sync {
    /// Bytes available to a non-privileged writer at `path` (or its nearest
    /// existing ancestor).
    fn available_bytes(&self, path: &Path) -> Result<u64, StorageError>;
}

/// The production probe. Uses `fs4`'s safe wrapper over the platform statvfs /
/// `GetDiskFreeSpaceEx` call, so the engine crate keeps `forbid(unsafe_code)`.
#[derive(Debug, Clone, Copy, Default)]
pub struct RealFreeSpace;

impl FreeSpaceProbe for RealFreeSpace {
    fn available_bytes(&self, path: &Path) -> Result<u64, StorageError> {
        // Walk to the nearest existing ancestor: the recovery dir may not exist
        // yet at preflight time.
        let mut probe = path;
        loop {
            if probe.exists() {
                return fs4::available_space(probe).map_err(StorageError::classify_io);
            }
            match probe.parent() {
                Some(parent) => probe = parent,
                None => {
                    return Err(StorageError::backup(std::io::Error::other(
                        "no volume root",
                    )));
                }
            }
        }
    }
}

/// A redaction-safe backup manifest. No document bodies, secrets, keys, or user
/// file paths — only opaque identity and integrity metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupManifest {
    /// Opaque engine identity (the `engine_ownership.engine_uuid`), not a path.
    pub engine_uuid: String,
    pub engine_build: String,
    pub schema_fingerprint: i64,
    /// sha-256 of the backup database file.
    pub checksum: String,
    pub size_bytes: u64,
    pub created_at_ms: i64,
    /// Retention class (caller policy, e.g. "cutover" / "periodic"). Opaque.
    pub retention: String,
    /// Set true only after the restore test passes.
    pub verified: bool,
}

impl BackupManifest {
    /// Serialize to a compact, dependency-free JSON object. Every field is a
    /// number, bool, or a string escaped for JSON — no nested user data.
    fn to_json(&self) -> String {
        format!(
            "{{\"engine_uuid\":{},\"engine_build\":{},\"schema_fingerprint\":{},\
             \"checksum\":{},\"size_bytes\":{},\"created_at_ms\":{},\
             \"retention\":{},\"verified\":{}}}",
            json_string(&self.engine_uuid),
            json_string(&self.engine_build),
            self.schema_fingerprint,
            json_string(&self.checksum),
            self.size_bytes,
            self.created_at_ms,
            json_string(&self.retention),
            self.verified,
        )
    }
}

impl BackupManifest {
    fn from_json(text: &str) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        let obj = value.as_object()?;
        Some(BackupManifest {
            engine_uuid: obj.get("engine_uuid")?.as_str()?.to_owned(),
            engine_build: obj.get("engine_build")?.as_str()?.to_owned(),
            schema_fingerprint: obj.get("schema_fingerprint")?.as_i64()?,
            checksum: obj.get("checksum")?.as_str()?.to_owned(),
            size_bytes: obj.get("size_bytes")?.as_u64()?,
            created_at_ms: obj.get("created_at_ms")?.as_i64()?,
            retention: obj.get("retention")?.as_str()?.to_owned(),
            verified: obj.get("verified")?.as_bool()?,
        })
    }
}

/// Load and validate a backup pair `(<stem>.db, <stem>.manifest.json)` from
/// `recovery_dir`. Returns `Some(record)` only when the manifest is present,
/// well-formed, marked `verified`, and its recorded checksum matches the current
/// db bytes. Returns `None` for:
/// - a missing manifest (invalid-by-absence — including the same-stem republish
///   crash window),
/// - a missing db,
/// - an unverified manifest,
/// - a checksum mismatch (tampered or partially-written bytes).
///
/// This is the only sanctioned way to trust a backup; the documented invariants
/// are enforced here rather than assumed by a reader.
pub fn load_valid_backup(
    recovery_dir: &Path,
    backup_stem: &str,
) -> Result<Option<BackupRecord>, StorageError> {
    let backup_path = recovery_dir.join(format!("{backup_stem}.db"));
    let manifest_path = recovery_dir.join(format!("{backup_stem}.manifest.json"));

    let manifest_text = match std::fs::read_to_string(&manifest_path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(StorageError::classify_io(err)),
    };
    let Some(manifest) = BackupManifest::from_json(&manifest_text) else {
        return Ok(None);
    };
    if !manifest.verified || !backup_path.exists() {
        return Ok(None);
    }
    // Integrity: the db bytes must still hash to the recorded checksum.
    let actual = hash_file(&backup_path)?;
    if actual != manifest.checksum {
        return Ok(None);
    }
    Ok(Some(BackupRecord {
        backup_path,
        manifest_path,
        manifest,
    }))
}

/// Minimal JSON string escaper (control chars, quote, backslash). The manifest
/// fields are engine-controlled identifiers, but escape defensively anyway.
fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A completed, verified backup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupRecord {
    pub backup_path: PathBuf,
    pub manifest_path: PathBuf,
    pub manifest: BackupManifest,
}

/// The outcome of a backup attempt.
#[derive(Debug)]
pub enum BackupOutcome {
    /// Restore-tested and manifested.
    Verified(BackupRecord),
    /// A crash fault fired. `after_copy` distinguishes the two boundaries: with
    /// it true the backup bytes exist but no manifest was written (invalid-by-
    /// absence); with it false the crash was during restore verification and no
    /// manifest / verified flag was ever set. Either way the source is intact.
    Crashed { after_copy: bool },
}

#[cfg(feature = "fault-injection")]
#[inline]
fn should_crash(faults: &dyn FaultInjector, point: FaultPoint) -> bool {
    faults.poll(point) == crate::faults::FaultAction::Crash
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
fn should_crash(_faults: &dyn FaultInjector, _point: FaultPoint) -> bool {
    false
}

/// Create a verified backup of `store` into `recovery_dir` (which the caller
/// keeps outside the workspace root). `backup_stem` names the pair
/// (`<stem>.db` + `<stem>.manifest.json`).
pub fn create_verified_backup(
    store: &EngineStore,
    recovery_dir: &Path,
    backup_stem: &str,
    retention: &str,
    now_ms: i64,
    probe: &dyn FreeSpaceProbe,
    faults: &dyn FaultInjector,
) -> Result<BackupOutcome, StorageError> {
    let source_size = store.database_size_bytes()?;
    let needed = source_size.saturating_add(BACKUP_HEADROOM_BYTES);

    // 1. Preflight free space before touching disk. Fail closed on disk-full;
    //    never delete the only valid source to make room.
    let available = probe.available_bytes(recovery_dir)?;
    if available < needed {
        return Err(StorageError::DiskFull {
            shortfall: Some(crate::SpaceShortfall { needed, available }),
        });
    }

    // 2. Ensure the recovery dir (owner-only where supported).
    create_recovery_dir(recovery_dir)?;

    let backup_path = recovery_dir.join(format!("{backup_stem}.db"));
    let manifest_path = recovery_dir.join(format!("{backup_stem}.manifest.json"));
    // Copy into a disposable STAGING path first, so any existing verified backup
    // with this stem is only replaced after the new copy is restore-tested — a
    // crash never destroys the last valid restore point to make room for an
    // unverified one. VACUUM INTO also refuses a pre-existing target, so a stale
    // staging file is cleared (staging is scratch, safe to delete).
    let staging_path = recovery_dir.join(format!("{backup_stem}.db.staging"));
    remove_if_exists(&staging_path)?;

    // Copy the live DB as a clean single-file snapshot into staging.
    store.vacuum_into(&staging_path)?;

    // Fault: bytes copied to staging, nothing published or manifested.
    if should_crash(faults, FaultPoint::BackupAfterCopyBeforeManifest) {
        return Ok(BackupOutcome::Crashed { after_copy: true });
    }

    // 3. Restore test the STAGING copy: integrity + row-count compare. A crash
    //    mid-verify publishes nothing (source and any prior backup untouched).
    if !restore_test(store, &staging_path, faults)? {
        return Ok(BackupOutcome::Crashed { after_copy: false });
    }

    // 4. Compute checksum + size on the verified staging copy.
    let size_bytes = std::fs::metadata(&staging_path)
        .map_err(StorageError::classify_io)?
        .len();
    let checksum = hash_file(&staging_path)?;
    let (engine_uuid, engine_build) = store.ownership()?;
    let manifest = BackupManifest {
        engine_uuid,
        engine_build,
        schema_fingerprint: ENGINE_SCHEMA_VERSION,
        checksum,
        size_bytes,
        created_at_ms: now_ms,
        retention: retention.to_owned(),
        verified: true,
    };

    // 5. Publish: the verified staging copy is atomically renamed into place
    //    first (a prior backup's bytes are replaced only by verified bytes),
    //    then the manifest is written LAST. The manifest is the validity marker,
    //    so a crash after the db-rename but before the manifest leaves the new
    //    verified db invalid-by-absence-of-manifest; a retry re-manifests and no
    //    verified data is lost. A stale prior manifest is cleared before the
    //    db-rename so it can never describe the newly published (unmanifested) db.
    remove_if_exists(&manifest_path)?;
    std::fs::rename(&staging_path, &backup_path).map_err(StorageError::classify_io)?;
    write_manifest_atomic(&manifest_path, &manifest)?;

    Ok(BackupOutcome::Verified(BackupRecord {
        backup_path,
        manifest_path,
        manifest,
    }))
}

/// Restore-test a backup file: open read-only, `integrity_check`, and compare
/// durable-table row counts against the source. Returns `Ok(true)` when the
/// copy is verified, `Ok(false)` when a crash fault fired mid-verify (the
/// caller then reports `Crashed` and never writes the manifest). Any real
/// inconsistency is `backup-failed`.
fn restore_test(
    store: &EngineStore,
    backup_path: &Path,
    faults: &dyn FaultInjector,
) -> Result<bool, StorageError> {
    let copy = Connection::open_with_flags(backup_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(StorageError::backup)?;

    let check: String = copy
        .pragma_query_value(None, "integrity_check", |row| row.get(0))
        .map_err(StorageError::backup)?;
    if !check.eq_ignore_ascii_case("ok") {
        return Err(StorageError::BackupFailed { source: None });
    }

    // `backup.during-restore-verify`: a crash between integrity and the row
    // compare — the verification never completes, so the copy is never declared
    // valid. Single poll (a one-shot injector fires here, not twice).
    if should_crash(faults, FaultPoint::BackupDuringRestoreVerify) {
        return Ok(false);
    }

    for table in COMPARED_TABLES {
        let source_count = store.table_row_count(table)?;
        let copy_count: i64 = copy
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .map_err(StorageError::backup)?;
        if source_count != copy_count {
            return Err(StorageError::BackupFailed { source: None });
        }
    }
    Ok(true)
}

fn create_recovery_dir(dir: &Path) -> Result<(), StorageError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        if !dir.exists() {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(StorageError::classify_io)?;
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        // Windows: owner-only ACLs are a packaging concern; std has no portable
        // mode. Create the directory; the caller places it under a private
        // per-user recovery root.
        std::fs::create_dir_all(dir).map_err(StorageError::classify_io)
    }
}

fn remove_if_exists(path: &Path) -> Result<(), StorageError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(StorageError::classify_io(err)),
    }
}

/// Stream-hash a file with a bounded buffer (never loads the whole file).
fn hash_file(path: &Path) -> Result<String, StorageError> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).map_err(StorageError::classify_io)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buf).map_err(StorageError::classify_io)?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(crate::blob::hex(&hasher.finalize()))
}

/// Write the manifest via temp-then-rename so a crash never leaves a half-
/// written manifest that would falsely validate the backup.
fn write_manifest_atomic(
    manifest_path: &Path,
    manifest: &BackupManifest,
) -> Result<(), StorageError> {
    let tmp = manifest_path.with_extension("json.tmp");
    std::fs::write(&tmp, manifest.to_json().as_bytes()).map_err(StorageError::classify_io)?;
    std::fs::rename(&tmp, manifest_path).map_err(StorageError::classify_io)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::COMPARED_TABLES;

    #[test]
    fn vacuum_backup_includes_commits_retained_in_wal_after_actor_close() {
        use crate::{EngineStore, NoFaults, StorageError};
        use dohc_test_scratch::ScratchDir;
        let dir = ScratchDir::new().unwrap();
        let path = dir.join("engine.db");
        let mut store = EngineStore::open_for_actor(&path, 0, None, None).unwrap();
        store
            .read_with(|c| c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)"))
            .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(
                    "CREATE TABLE backup_wal_proof(id INTEGER PRIMARY KEY, body TEXT);
                INSERT INTO backup_wal_proof VALUES(1,'committed')",
                )
                .map_err(StorageError::corrupt_public)?;
                Ok::<_, StorageError>(())
            })
            .unwrap();
        let (log, backfilled): (i64, i64) = store
            .read_with(|c| {
                c.query_row("PRAGMA wal_checkpoint(NOOP)", [], |r| {
                    Ok((r.get(1)?, r.get(2)?))
                })
            })
            .unwrap();
        assert!(log > backfilled, "fixture must contain WAL-only commits");
        drop(store);
        assert!(std::fs::metadata(dir.join("engine.db-wal")).unwrap().len() > 0);
        let store = EngineStore::open_read_only(&path).unwrap();
        let snapshot = dir.join("snapshot.db");
        store.vacuum_into(&snapshot).unwrap();
        let restored = rusqlite::Connection::open(&snapshot).unwrap();
        let value: String = restored
            .query_row("SELECT body FROM backup_wal_proof WHERE id=1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(value, "committed");
        assert!(!dir.join("snapshot.db-wal").exists());
    }

    #[test]
    fn restore_comparison_rejects_missing_or_lost_live_and_recovery_tables() {
        use crate::{EngineStore, NoFaults, StorageError};
        use dohc_test_scratch::ScratchDir;
        let dir = ScratchDir::new_named("backup-application-comparison").unwrap();
        let mut store = EngineStore::open(&dir.join("source.db"), 0).unwrap();
        store.write_with(&NoFaults, |tx| {
            let sha = crate::put_binary_blob(tx, &[0, 0]).unwrap();
            tx.execute("INSERT INTO versioned_workspaces VALUES ('workspace','main')",[]).unwrap();
            tx.execute("INSERT INTO live_accepted_updates VALUES ('relay','workspace','main','object',?1,1,1,'delivery','{}',?1,1,2,?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_accepted_checkpoints VALUES ('relay','workspace','main','object',?1,0,0,'null','{}',?1,?1,?1,NULL,NULL)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_accepted_reader_history VALUES ('relay','workspace','main','object',?1,0)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_restore_fences(workspace_id,main_version_id,object_id,relay_database_namespace,operation_id,input_json,receipt_json) VALUES ('workspace','main','object','relay','restore','{}','{}')",[]).unwrap();
            tx.execute("INSERT INTO live_restore_cancellations VALUES ('relay','cancelled','workspace','main','object',?1,1,0)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_device_bootstraps VALUES ('relay','workspace','main','object',?1,'bootstrap','bootstrap-moment','{}',?1,2,0,0,?1,0,0,'{}')",[&sha]).unwrap();
            tx.execute("INSERT INTO live_device_application_bindings VALUES ('relay','workspace','main','object','lineage','a.md','[\"a.md\"]',0,'host',1,'instance','connection',1,'adoption')", []).unwrap();
            tx.execute("INSERT INTO live_device_update_applications VALUES ('relay','workspace','delivery','main','object','lineage','a.md','[\"a.md\"]',0,?1,2,1,1,'owner','person',NULL,NULL,0,1,1,'host',1,'instance','connection',NULL)", [&sha]).unwrap();
            tx.execute("INSERT INTO live_device_application_first_seen VALUES ('relay','workspace','delivery',0,1,0,1)", []).unwrap();
            tx.execute("INSERT INTO live_device_settlements VALUES ('settlement','relay','workspace','main','object','lineage',0,1,0,1,1,?1,'moment',?1,?1,'{}','{}',0,'ordinary',NULL)",[&sha]).unwrap();
            let source=crate::hex_sha256(b"");
            tx.execute("INSERT INTO blobs(sha256,text,byte_length) VALUES (?1,'',0)",[&source]).unwrap();
            tx.execute("INSERT INTO file_objects(workspace_id,object_id,created_at_ms) VALUES ('workspace','owner',0)",[]).unwrap();
            tx.execute("INSERT INTO versions(workspace_id,version_id,kind,name,created_at_ms) VALUES ('workspace','main','main','Main',0)",[]).unwrap();
            tx.execute("INSERT INTO capture_file_holds VALUES ('workspace','main','owner','held.md',?1,1,'ydoc-resolution-not-representable',0,1,0)",[&sha]).unwrap();
            tx.execute("INSERT INTO held_outside_changes VALUES ('workspace','main','owner','outside.md',?1,1,0,0,NULL)",[&sha]).unwrap();
            tx.execute("INSERT INTO ydoc_docs(workspace_id,version_id,object_id,updated_at_ms) VALUES ('workspace','main','owner',0)",[]).unwrap();
            tx.execute("INSERT INTO ydoc_owner_base_sources VALUES ('workspace','main','owner',?1,'owner.md','source',?2,0)",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO ydoc_owner_activation_sources VALUES ('activation','relay','workspace','main','owner',?1,'source',?2,?1,'{}')",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO live_owner_adoptions VALUES ('relay','adoption','workspace','main','owner',?1,'{}','source',?2,0,1,0,?1,?1,0,0,0,'null','{}',1000000,60000)",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO live_owner_activations VALUES ('relay','adoption','workspace','main','owner',?1,'adoption',NULL,'{}','source',?2,0,1,0,'{}',?1,?1,0,0,0,'null',1000000,60000,NULL,NULL,NULL,NULL,NULL,NULL)",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO live_owner_retirements VALUES ('relay','adoption','workspace','main','owner',?1,0)",[&sha]).unwrap();
            tx.execute("INSERT INTO released_hold_revisions VALUES ('workspace','owner',1)",[]).unwrap();
            tx.execute("INSERT INTO owner_ydoc_outboxes(outbox_id,workspace_id,main_version_id,object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,base_update_digest,base_blob_digest,base_byte_length,state,pending_bytes,oldest_entry_at_ms,next_sequence,quarantine_reason,observed_binding_json,created_at_ms) VALUES ('outbox','workspace','main','owner',?1,'owner.md','[\"owner.md\"]',0,?1,?1,2,'quarantined',0,NULL,1,'invalid-update',NULL,0)",[&sha]).unwrap();
            tx.execute("INSERT INTO owner_ydoc_outbox_refusals VALUES ('outbox','delivery','refusal-key')",[]).unwrap();
            tx.execute("INSERT INTO replication_log VALUES ('workspace','peer',0,'moment.append','{}',0,1,'refused')",[]).unwrap();
            tx.execute("INSERT INTO replication_refused_moment_blobs VALUES ('workspace','peer',0,'payload-after',NULL,?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO replication_refused_ydoc_blobs (workspace_id,origin_id,origin_seq,update_sha256) VALUES ('workspace','peer',0,?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_base_publications VALUES ('relay','workspace','main','object',?1,'{}',?1,'peer',0)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_bases VALUES ('relay','workspace','main','object',?1,?1,'{}',?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_base_conflicts VALUES ('workspace','peer',0,?1,'{}',?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_record_manifests VALUES (?1,'{}',?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_pending_exports VALUES ('relay','workspace','main','object',?1,0,-1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_settlements VALUES ('settlement','workspace',?1,'{}',?2)",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO live_audit_settlement_publications VALUES ('settlement','workspace','relay','main','object',?1,0,?2,'peer',0)",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO live_audit_settlement_conflicts VALUES ('workspace','peer',0,?1,'{}',?2)",rusqlite::params![sha,source]).unwrap();
            tx.execute("INSERT INTO live_audit_record_chunks VALUES (?1,0,?1)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_events VALUES ('relay','workspace','main','object',?1,1,?1,?1,1,'delivery',1,NULL,NULL,1,0)",[&sha]).unwrap();
            tx.execute(r#"INSERT INTO live_audit_projection_authors VALUES ('workspace','peer',0,'main','object','note.md','lineage','[{"kind":"human","humanId":"recipient","humanName":"Recipient"}]',NULL)"#,[]).unwrap();
            tx.execute(r#"INSERT INTO live_audit_projection_contributions VALUES ('workspace','peer',0,?1,'[{"kind":"human","humanId":"recipient","humanName":"Recipient"}]')"#,[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_event_publications VALUES ('relay','workspace','main','object',?1,1,'peer',0)",[&sha]).unwrap();
            tx.execute("INSERT INTO live_audit_event_conflicts VALUES ('workspace','peer',0,?1)",[&sha]).unwrap();
            Ok::<_, StorageError>(())
        }).unwrap();
        for (index, table) in [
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
            "live_audit_base_publications",
            "live_audit_bases",
            "live_audit_base_conflicts",
            "live_accepted_updates",
            "live_accepted_checkpoints",
            "live_accepted_reader_history",
            "live_restore_fences",
            "live_restore_cancellations",
            "ydoc_owner_base_sources",
            "ydoc_owner_activation_sources",
            "live_owner_adoptions",
            "live_owner_activations",
            "live_owner_retirements",
            "released_tail_generations",
            "released_hold_revisions",
            "owner_ydoc_outbox_refusals",
            "live_device_bootstraps",
            "live_device_settlements",
            "live_device_application_bindings",
            "live_device_update_applications",
            "live_device_application_first_seen",
            "replication_log",
            "replication_refused_moment_blobs",
            "replication_refused_ydoc_blobs",
            "capture_file_holds",
            "held_outside_changes",
        ]
        .into_iter()
        .enumerate()
        {
            for missing in [false, true] {
                let copy_path = dir.join(format!("copy-{index}-{missing}.db"));
                store.vacuum_into(&copy_path).unwrap();
                assert!(super::restore_test(&store, &copy_path, &NoFaults).unwrap());
                let copy = rusqlite::Connection::open(&copy_path).unwrap();
                copy.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
                copy.execute_batch(&if missing {
                    format!("DROP TABLE {table}")
                } else if table == "released_tail_generations" {
                    // A generation outlives its document; only damage loses one.
                    format!("DROP TRIGGER released_tail_generation_kept; DELETE FROM {table}")
                } else if table == "released_hold_revisions" {
                    // So does a hold revision its hold.
                    format!("DROP TRIGGER released_hold_revision_kept; DELETE FROM {table}")
                } else {
                    format!("DELETE FROM {table}")
                })
                .unwrap();
                drop(copy);
                assert!(
                    matches!(
                        super::restore_test(&store, &copy_path, &NoFaults),
                        Err(StorageError::BackupFailed { .. })
                    ),
                    "{table}, missing={missing}"
                );
            }
        }
    }

    #[test]
    fn backup_compares_live_application_tables() {
        for table in [
            "live_audit_base_publications",
            "live_audit_held_records",
            "live_audit_held_blobs",
            "live_audit_held_exports",
            "live_audit_bases",
            "live_audit_base_conflicts",
            "live_accepted_updates",
            "live_accepted_checkpoints",
            "live_accepted_reader_history",
            "live_restore_fences",
            "live_restore_cancellations",
            "live_owner_adoptions",
            "live_owner_activations",
            "live_owner_retirements",
            "released_tail_generations",
            "released_hold_revisions",
            "live_device_bootstraps",
            "live_device_settlements",
            "live_empty_settlements",
            "live_device_application_bindings",
            "live_device_update_applications",
            "live_device_application_first_seen",
        ] {
            assert!(
                COMPARED_TABLES.contains(&table),
                "restore must compare {table}"
            );
        }
    }

    #[test]
    fn backup_compares_pending_conflict_bundle_tables() {
        for table in [
            "replication_pending_conflict_bundles",
            "replication_pending_conflict_ops",
            "replication_pending_conflict_moments",
            "replication_pending_conflict_text_blobs",
            "replication_pending_conflict_binary_blobs",
        ] {
            assert!(
                COMPARED_TABLES.contains(&table),
                "backup restore verification must compare {table}"
            );
        }
    }

    #[test]
    fn backup_compares_the_replication_identity_and_its_pull_progress() {
        assert!(COMPARED_TABLES.contains(&"sync_identity"));
    }

    #[test]
    fn backup_compares_ydoc_arbitration_tables() {
        for table in [
            "ydoc_base_relay_candidates",
            "ydoc_recovery_decisions",
            "ydoc_drain_reports",
            "released_hold_copy_decisions",
        ] {
            assert!(
                COMPARED_TABLES.contains(&table),
                "backup restore verification must compare {table}"
            );
        }
    }

    #[test]
    fn backup_compares_work_reference_tables() {
        for table in ["work_references", "work_reference_outbox"] {
            assert!(
                COMPARED_TABLES.contains(&table),
                "backup restore verification must compare {table}"
            );
        }
    }

    #[test]
    fn backup_compares_owner_ydoc_outbox_tables() {
        for table in [
            "owner_ydoc_outboxes",
            "owner_ydoc_outbox_entries",
            "owner_ydoc_outbox_refusals",
            "ydoc_owner_base_sources",
            "ydoc_owner_activation_sources",
        ] {
            assert!(
                COMPARED_TABLES.contains(&table),
                "backup restore verification must compare {table}"
            );
        }
    }
}
