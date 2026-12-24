//! Durable storage core: blob dedup/integrity, verified
//! restore-tested backups (+ disk-full + crash boundaries), corruption
//! classification with evidence preservation, and the materialization-job
//! ledger (+ phase-1 atomicity). Crash-injection cases are gated on the
//! `fault-injection` feature (armed workspace-wide by the testkit under
//! `cargo test --workspace`).

use dohc_engine_storage::{
    BackupOutcome, CorruptionKind, EngineStore, FreeSpaceProbe, MaterializationJobSpec, NoFaults,
    Preimage, StorageError, classify, create_verified_backup, enqueue_job, hex_sha256,
    load_valid_backup,
};
use dohc_test_scratch::ScratchDir;
use rusqlite::{Connection, OptionalExtension};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

struct Scratch {
    root: ScratchDir,
}
impl Scratch {
    fn new(tag: &str) -> Self {
        let root = ScratchDir::new_named(&format!("r04-{tag}")).expect("mkdir scratch");
        Scratch { root }
    }
    fn db_path(&self) -> PathBuf {
        self.root.join("engine.db")
    }
    fn sub(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }
}
/// A free-space probe returning a fixed number, so disk-full is testable without
/// filling a disk.
struct FakeSpace(u64);
impl FreeSpaceProbe for FakeSpace {
    fn available_bytes(&self, _path: &Path) -> Result<u64, StorageError> {
        Ok(self.0)
    }
}

/// Store `text` under `name` in the text blob table (keyed by the sha of the
/// name so a test can read it back by name).
fn write_doc(store: &mut EngineStore, name: &str, text: &str) {
    let key = hex_sha256(name.as_bytes());
    let outcome = store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO blobs (sha256, byte_length, text) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(sha256) DO UPDATE SET text = excluded.text, \
                 byte_length = excluded.byte_length",
                rusqlite::params![key, text.len() as i64, text],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("write");
    assert!(matches!(
        outcome,
        dohc_engine_storage::TxnOutcome::Committed(())
    ));
}

fn read_doc(store: &EngineStore, name: &str) -> Option<String> {
    let key = hex_sha256(name.as_bytes());
    store
        .read_with(|conn| {
            conn.query_row("SELECT text FROM blobs WHERE sha256 = ?1", [key], |row| {
                row.get(0)
            })
            .optional()
        })
        .expect("read")
}

#[test]
fn verified_backup_restore_roundtrips_the_data() {
    let scratch = Scratch::new("backup-ok");
    let recovery = scratch.sub("recovery"); // outside the (nonexistent) workspace root
    {
        let mut store = EngineStore::open(&scratch.db_path(), 1).expect("open");
        write_doc(&mut store, "doc-a", "alpha");
        write_doc(&mut store, "doc-b", "beta");
        store.put_binary_blob(b"blobby").expect("blob");

        let outcome = create_verified_backup(
            &store,
            &recovery,
            "snapshot",
            "periodic",
            999,
            &FakeSpace(1 << 30),
            &NoFaults,
        )
        .expect("backup");
        let record = match outcome {
            BackupOutcome::Verified(r) => r,
            other => panic!("expected verified backup, got {other:?}"),
        };
        assert!(record.manifest.verified);
        assert!(record.backup_path.exists(), "backup db present");
        assert!(record.manifest_path.exists(), "manifest present");
        assert!(!record.manifest.engine_uuid.is_empty());
    }
    let backup_db = recovery.join("snapshot.db");
    let restored = EngineStore::open(&backup_db, 1000).expect("open backup as store");
    assert_eq!(read_doc(&restored, "doc-a"), Some("alpha".to_owned()));
    assert_eq!(read_doc(&restored, "doc-b"), Some("beta".to_owned()));
}

const NEWER_BUILD_MIGRATION: &str = "
    BEGIN;
    CREATE TABLE from_a_newer_build (x INTEGER);
    INSERT INTO engine_migrations
        (ordinal, id, checksum, engine_build, protocol_version,
         transactional, started_at, completed_at, integrity_ok)
    SELECT MAX(ordinal) + 1, 'from-a-newer-build', 'newer', 'newer', 1, 1, 2, 2, 1
    FROM engine_migrations;
    COMMIT;";

#[test]
fn a_store_a_newer_build_migrated_is_refused_and_left_byte_identical() {
    let scratch = Scratch::new("newer-build-fence");
    let db = scratch.db_path();
    {
        let mut store = EngineStore::open(&db, 1).expect("open");
        write_doc(&mut store, "doc-a", "kept");
    }
    {
        let conn = Connection::open(&db).expect("raw");
        conn.execute_batch(NEWER_BUILD_MIGRATION)
            .expect("a newer build migrates");
        conn.close().expect("close");
    }
    let wal = scratch.sub("engine.db-wal");
    assert!(!wal.exists(), "the last close checkpointed the WAL");
    let before = std::fs::read(&db).expect("read before");

    for refused in [
        EngineStore::open(&db, 2).unwrap_err(),
        EngineStore::open_read_only(&db).unwrap_err(),
    ] {
        assert_eq!(refused.code(), "migrated-by-newer-build");
        assert_eq!(classify(&refused), CorruptionKind::MigrationFailure);
    }

    let after = std::fs::read(&db).expect("read after");
    assert_eq!(before, after, "refused store left byte-identical");
    assert!(
        std::fs::metadata(&wal).map_or(true, |wal| wal.len() == 0),
        "no WAL frames left behind"
    );
}

#[test]
fn load_valid_backup_enforces_manifest_presence_and_checksum() {
    let scratch = Scratch::new("backup-validate");
    let recovery = scratch.sub("recovery");
    {
        let mut store = EngineStore::open(&scratch.db_path(), 1).expect("open");
        write_doc(&mut store, "doc-a", "payload");
        let outcome = create_verified_backup(
            &store,
            &recovery,
            "snap",
            "periodic",
            99,
            &FakeSpace(1 << 30),
            &NoFaults,
        )
        .expect("backup");
        assert!(matches!(outcome, BackupOutcome::Verified(_)));
    }
    assert!(
        load_valid_backup(&recovery, "snap")
            .expect("load")
            .is_some()
    );

    std::fs::remove_file(recovery.join("snap.manifest.json")).expect("rm manifest");
    assert!(
        load_valid_backup(&recovery, "snap")
            .expect("load")
            .is_none()
    );

    {
        let store = EngineStore::open(&scratch.db_path(), 2).expect("reopen");
        create_verified_backup(
            &store,
            &recovery,
            "snap",
            "periodic",
            100,
            &FakeSpace(1 << 30),
            &NoFaults,
        )
        .expect("backup2");
    }
    assert!(
        load_valid_backup(&recovery, "snap")
            .expect("load")
            .is_some()
    );
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .open(recovery.join("snap.db"))
            .expect("open backup");
        f.seek(SeekFrom::Start(4096)).expect("seek");
        f.write_all(&[0x00u8; 64]).expect("tamper");
        f.sync_all().expect("sync");
    }
    assert!(
        load_valid_backup(&recovery, "snap")
            .expect("load")
            .is_none(),
        "tampered bytes must fail the checksum check"
    );
}

fn job_spec(id: &str, path: &str, content_sha: &str, now: i64) -> MaterializationJobSpec {
    MaterializationJobSpec {
        job_id: id.to_owned(),
        workspace_id: "ws".to_owned(),
        target_path: path.to_owned(),
        content_sha256: content_sha.to_owned(),
        preimage: Preimage::Absent,
        target_generation: 1,
        now_ms: now,
    }
}

#[test]
fn completed_generation_watermarks_are_workspace_scoped() {
    let scratch = Scratch::new("job-workspace-watermark");
    let mut store = EngineStore::open(&scratch.db_path(), 1).expect("open");
    let sha = store.put_binary_blob(b"content").expect("blob");
    let mut workspace_a = job_spec("a-job", "shared.bin", &sha, 10);
    workspace_a.workspace_id = "workspace-a".to_owned();
    workspace_a.target_generation = 4;
    let mut workspace_b = job_spec("b-job", "shared.bin", &sha, 11);
    workspace_b.workspace_id = "workspace-b".to_owned();
    workspace_b.target_generation = 9;
    store
        .write_with(&NoFaults, |tx| {
            enqueue_job(tx, &workspace_a)?;
            enqueue_job(tx, &workspace_b)?;
            Ok::<_, StorageError>(())
        })
        .expect("enqueue");
    store
        .mark_materialization_complete("b-job", 12)
        .expect("complete B");

    assert_eq!(
        store
            .max_completed_generation_for_path("workspace-a", "shared.bin")
            .expect("workspace A watermark"),
        None
    );
    assert_eq!(
        store
            .max_completed_generation_for_path("workspace-b", "shared.bin")
            .expect("workspace B watermark"),
        Some(9)
    );

    store
        .mark_materialization_complete("a-job", 13)
        .expect("complete A");
    assert_eq!(
        store
            .max_completed_generation_for_path("workspace-a", "shared.bin")
            .expect("workspace A completed watermark"),
        Some(4)
    );
}
