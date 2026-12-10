use super::*;
use dohc_engine_storage::{MaterializationJobSpec, NoFaults, enqueue_job};
use dohc_test_scratch::ScratchDir;
use std::sync::atomic::{AtomicUsize, Ordering};
fn options(now_ms: i64, replacer: &dyn AtomicReplacer) -> MaterializeOptions<'_> {
    MaterializeOptions {
        holds: None,
        policy: DurabilityPolicy::none(),
        replacer,
        backoff: &NoBackoff,
        now_ms,
        faults: &NoFaults,
    }
}
fn job(
    store: &mut EngineStore,
    id: &str,
    path: &str,
    before: &[u8],
    after: &[u8],
    n: i64,
) -> MaterializationJob {
    let preimage = store.put_binary_blob(before).unwrap();
    let content = store.put_binary_blob(after).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            enqueue_job(
                tx,
                &MaterializationJobSpec {
                    job_id: id.into(),
                    workspace_id: "ws".into(),
                    target_path: path.into(),
                    content_sha256: content,
                    preimage: Preimage::Present(preimage),
                    target_generation: n,
                    now_ms: n,
                },
            )
        })
        .unwrap();
    store.load_materialization_job(id).unwrap().unwrap()
}
#[cfg(unix)]
fn sweep(store: &EngineStore, root: &Path, now: i64) {
    use crate::retained::{Inspection, inspect};
    let mut cursor = 0;
    loop {
        let rows = store.retained_displacements_after(cursor).unwrap();
        if rows.is_empty() {
            break;
        }
        cursor = rows.last().unwrap().displacement_id;
        for row in rows {
            let held = crate::materialize::placement_is_held_in(
                store,
                &row.workspace_id,
                &row.target_path,
            )
            .unwrap();
            match inspect(root, store.database_path(), &row, now, held, 0).unwrap() {
                Inspection::Release(token) => {
                    if crate::materialize::placement_is_held_in(
                        store,
                        &row.workspace_id,
                        &row.target_path,
                    )
                    .unwrap()
                    {
                        continue;
                    }
                    if !token.remove().unwrap() {
                        continue;
                    }
                    store.release_retained(row.displacement_id).unwrap();
                    cleanup_staging_directory(
                        store,
                        root,
                        root.join(&row.source_path).parent().unwrap(),
                    )
                    .unwrap();
                }
                Inspection::Changed { current, bytes } => store
                    .record_retained_read(&row, &current, &bytes, now)
                    .unwrap(),
                Inspection::Missing => {
                    if !crate::materialize::placement_is_held_in(
                        store,
                        &row.workspace_id,
                        &row.target_path,
                    )
                    .unwrap()
                    {
                        store.release_retained(row.displacement_id).unwrap();
                    }
                }
                Inspection::Oversized => store.keep_oversized_retained(&row, now).unwrap(),
                Inspection::BusyCheck { unsupported } => {
                    store.record_retained_busy_check(&row, unsupported).unwrap()
                }
                Inspection::Keep => {}
            }
        }
    }
}
#[cfg(target_os = "linux")]
#[test]
fn p0_linux_held_writable_descriptor_blocks_release() {
    let scratch = ScratchDir::new_named("p0-held-descriptor").unwrap();
    let root = scratch.path();
    let mut store = EngineStore::open(&root.join("engine.db"), 0).unwrap();
    let target = root.join("notes.md");
    std::fs::write(&target, b"before").unwrap();
    let writer = std::fs::OpenOptions::new()
        .write(true)
        .open(&target)
        .unwrap();
    let j = job(&mut store, "settle", "notes.md", b"before", b"after", 1);
    materialize_one(&store, root, &j, &options(0, &StdReplacer)).unwrap();
    let row = store.retained_displacements_after(0).unwrap().remove(0);
    let file = open_displaced(&root.join(&row.source_path)).unwrap();
    assert_eq!(
        dohc_linux_files::probe(&file).unwrap(),
        dohc_linux_files::LeaseProbe::WriterPresent
    );
    sweep(&store, root, 90_000);
    assert!(root.join(&row.source_path).exists());
    drop(writer);
    sweep(&store, root, 90_001);
    assert!(!root.join(&row.source_path).exists());
}
#[cfg(target_vendor = "apple")]
#[test]
fn macos_open_descriptor_keeps_the_original_until_it_closes() {
    use std::io::Write;
    use std::os::unix::fs::MetadataExt;
    let scratch = ScratchDir::new_named("macos-held-descriptor").unwrap();
    let root = scratch.path();
    let mut store = EngineStore::open(&root.join("engine.db"), 0).unwrap();
    let target = root.join("notes.md");
    std::fs::write(&target, b"before").unwrap();
    let mut writer = std::fs::OpenOptions::new()
        .append(true)
        .open(&target)
        .unwrap();
    let j = job(&mut store, "settle", "notes.md", b"before", b"after", 1);
    materialize_one(&store, root, &j, &options(0, &StdReplacer)).unwrap();
    let row = store.retained_displacements_after(0).unwrap().remove(0);
    let source = root.join(&row.source_path);
    sweep(&store, root, 90_000);
    writer.write_all(b" appended after Q").unwrap();
    assert!(
        writer.metadata().unwrap().nlink() > 0,
        "the original was unlinked while a writer still held it"
    );
    drop(writer);
    sweep(&store, root, 90_001);
    let row = store.retained_displacements_after(0).unwrap().remove(0);
    assert_eq!(row.digest, hex_sha256(b"before appended after Q"));
    let reader = std::fs::File::open(&source).unwrap();
    sweep(&store, root, 200_000);
    assert!(source.exists(), "a reader also keeps the original");
    drop(reader);
    sweep(&store, root, 200_001);
    assert!(!source.exists());
    assert!(store.retained_displacements_after(0).unwrap().is_empty());
    assert_eq!(std::fs::read(&target).unwrap(), b"after");
}
struct CrossVolume(AtomicUsize);
impl AtomicReplacer for CrossVolume {
    fn displace(&self, target: &Path, staged: &Path) -> std::io::Result<()> {
        self.0.fetch_add(1, Ordering::Relaxed);
        if staged.parent().unwrap().file_name() == Some(OsStr::new("displaced")) {
            Err(std::io::Error::from(ErrorKind::CrossesDevices))
        } else {
            std::fs::rename(target, staged)
        }
    }
}

#[cfg(feature = "fault-injection")]
#[test]
fn p0_sibling_staging_crash_recovers_pending_job() {
    struct CrashAt(FaultPoint);
    impl FaultInjector for CrashAt {
        fn poll(&self, point: FaultPoint) -> dohc_engine_storage::FaultAction {
            if point == self.0 {
                dohc_engine_storage::FaultAction::Crash
            } else {
                dohc_engine_storage::FaultAction::Continue
            }
        }
    }
    for point in [
        FaultPoint::MaterializeAfterDisplaceBeforePlace,
        FaultPoint::MaterializeAfterRenameBeforeComplete,
        FaultPoint::MaterializeAfterDisplacedHash,
        FaultPoint::MaterializeAfterKnownCopyDeletion,
    ] {
        let scratch = ScratchDir::new_named("p0-sibling-crash").unwrap();
        let root = scratch.path();
        let db = root.join("engine.db");
        let mut store = EngineStore::open(&db, 0).unwrap();
        std::fs::write(root.join("notes.md"), b"before").unwrap();
        let j = job(&mut store, "settle", "notes.md", b"before", b"after", 1);
        let replacer = CrossVolume(AtomicUsize::new(0));
        let crash = CrashAt(point);
        let mut opts = options(0, &replacer);
        opts.faults = &crash;
        assert_eq!(
            materialize_one(&store, root, &j, &opts).unwrap(),
            JobOutcome::Crashed(point)
        );
        drop(store);
        let store = EngineStore::open(&db, 1000).unwrap();
        recover_displacements(&store, root, Some("ws"), &options(1000, &StdReplacer)).unwrap();
        let j = store.load_materialization_job("settle").unwrap().unwrap();
        materialize_one(&store, root, &j, &options(1000, &StdReplacer)).unwrap();
        assert_eq!(std::fs::read(root.join("notes.md")).unwrap(), b"after");
        #[cfg(unix)]
        assert_eq!(
            std::fs::read(
                root.join(&store.retained_displacements_after(0).unwrap()[0].source_path)
            )
            .unwrap(),
            b"before"
        );
    }
}

#[cfg(unix)]
fn checked_delete_job(store: &mut EngineStore) -> MaterializationJob {
    let before = store.put_binary_blob(b"before").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::enqueue_delete_job(
                tx,
                &MaterializationJobSpec {
                    job_id: "restore-delete-mat_crash-retention".into(),
                    workspace_id: "ws".into(),
                    target_path: "notes.md".into(),
                    content_sha256: before.clone(),
                    preimage: Preimage::Present(before),
                    target_generation: 1,
                    now_ms: 0,
                },
            )
        })
        .unwrap();
    store
        .load_materialization_job("restore-delete-mat_crash-retention")
        .unwrap()
        .unwrap()
}

#[cfg(unix)]
#[test]
fn checked_delete_receipt_failure_returns_retained_original() {
    use std::sync::Arc;
    for (linked, occupied) in [(false, false), (true, false), (false, true)] {
        let scratch = ScratchDir::new_named("checked-delete-retained-rollback").unwrap();
        let root = scratch.path();
        let mut store = EngineStore::open(&root.join("engine.db"), 0).unwrap();
        let target = root.join("notes.md");
        std::fs::write(&target, b"before").unwrap();
        if linked {
            std::fs::hard_link(&target, root.join("other.md")).unwrap();
        }
        let j = checked_delete_job(&mut store);
        let commits = Arc::new(AtomicUsize::new(0));
        let hook = commits.clone();
        let competing_target = target.clone();
        store
            .hooks_with(|conn| {
                conn.commit_hook(Some(move || {
                    let refuse = hook.fetch_add(1, Ordering::SeqCst) == 1;
                    if refuse && occupied {
                        std::fs::write(&competing_target, b"outside replacement").unwrap();
                    }
                    refuse
                }))
                .unwrap();
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .unwrap();
        assert!(matches!(
            materialize_one_ordinary(&store, root, &j, &options(0, &StdReplacer)),
            Err(MaterializeError::Storage(_))
        ));
        assert!(commits.load(Ordering::SeqCst) >= 3);
        store
            .hooks_with(|conn| {
                conn.commit_hook(None::<fn() -> bool>).unwrap();
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .unwrap();
        assert!(store.retained_displacements_after(0).unwrap().is_empty());
        if occupied {
            assert_eq!(std::fs::read(&target).unwrap(), b"outside replacement");
            let kept = store.list_kept_displacements("ws").unwrap();
            assert_eq!(kept.len(), 1);
            assert_eq!(
                std::fs::read(root.join(STAGING_DIR).join(&kept[0].displaced_name)).unwrap(),
                b"before"
            );
            sweep(&store, root, 100_000);
            assert!(
                root.join(STAGING_DIR)
                    .join(&kept[0].displaced_name)
                    .exists()
            );
            continue;
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"before");
        assert_eq!(
            store
                .load_materialization_job(&j.job_id)
                .unwrap()
                .unwrap()
                .status,
            JobStatus::Pending
        );
        sweep(&store, root, 1000);
        assert!(store.retained_displacements_after(0).unwrap().is_empty());
        assert_eq!(
            materialize_one_ordinary(&store, root, &j, &options(1000, &StdReplacer)).unwrap(),
            JobOutcome::Completed
        );
        assert!(!target.exists());
        if linked {
            assert_eq!(std::fs::read(root.join("other.md")).unwrap(), b"before");
        }
    }
}

#[cfg(all(unix, feature = "fault-injection"))]
#[test]
fn capture_file_hold_parks_checked_delete_replay_and_preserves_late_retained_source() {
    held_checked_delete_recovery(FaultPoint::MaterializeAfterKnownCopyDeletion, true);
}

#[cfg(all(unix, feature = "fault-injection"))]
fn held_checked_delete_recovery(point: FaultPoint, retained: bool) {
    use std::io::Write;
    struct CrashAt(FaultPoint);
    impl FaultInjector for CrashAt {
        fn poll(&self, point: FaultPoint) -> dohc_engine_storage::FaultAction {
            if point == self.0 {
                dohc_engine_storage::FaultAction::Crash
            } else {
                dohc_engine_storage::FaultAction::Continue
            }
        }
    }
    let scratch = ScratchDir::new_named("held-checked-delete-retention").unwrap();
    let root = scratch.path();
    let db = root.join("engine.db");
    let target = root.join("notes.md");
    std::fs::write(&target, b"before").unwrap();
    let mut writer = std::fs::OpenOptions::new()
        .write(true)
        .open(&target)
        .unwrap();
    let mut store = EngineStore::open(&db, 0).unwrap();
    let j = checked_delete_job(&mut store);
    let crash = CrashAt(point);
    let mut settings = options(0, &StdReplacer);
    settings.faults = &crash;
    assert_eq!(
        materialize_one_ordinary(&store, root, &j, &settings).unwrap(),
        JobOutcome::Crashed(point)
    );
    let rows = store.retained_displacements_after(0).unwrap();
    assert_eq!(rows.len(), usize::from(retained));
    let source = std::fs::read_dir(root.join(STAGING_DIR))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    writer.write_all(b"late outside write").unwrap();
    drop(writer);
    std::fs::write(&target, b"held outside version").unwrap();
    store.write_with(&NoFaults, |tx| {
        tx.execute_batch("INSERT INTO versioned_workspaces VALUES ('ws','main'); INSERT INTO versions(workspace_id,version_id,kind,name,created_at_ms) VALUES ('ws','main','main','Main',1); INSERT INTO file_objects VALUES ('ws','held-object',1);").map_err(dohc_engine_storage::StorageError::persist_public)?;
        dohc_engine_storage::capture_file_holds::record_in(tx, &dohc_engine_storage::capture_file_holds::CaptureFileHold {
            workspace_id: "ws".into(), source_version_id: "main".into(), object_id: "held-object".into(), path: "notes.md".into(), observed_sha256: hex_sha256(b"held outside version"), observed_size: 20, reason: dohc_engine_storage::capture_file_holds::NOT_REPRESENTABLE.into(), observed_at_ms: 1, attempt_count: 1, retry_requested: false,
        })
    }).unwrap();
    drop(store);
    let mut store = EngineStore::open(&db, 1000).unwrap();
    // The pre-retention crash enters RecoveryEntry::recover; a retained source
    // instead stays owned by its row and is inspected by the worker.
    recover_displacements(&store, root, Some("ws"), &options(1000, &StdReplacer)).unwrap();
    assert_eq!(
        store
            .load_materialization_job(&j.job_id)
            .unwrap()
            .unwrap()
            .status,
        JobStatus::Pending
    );
    let pending = store.load_materialization_job(&j.job_id).unwrap().unwrap();
    assert_eq!(
        materialize_one_ordinary(&store, root, &pending, &options(1000, &StdReplacer)).unwrap(),
        JobOutcome::Parked
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"held outside version");
    assert_eq!(std::fs::read(&source).unwrap(), b"late outside write");
    assert_eq!(store.retained_displacements_after(0).unwrap(), rows);
    sweep(&store, root, 1000);
    sweep(&store, root, 31_000);
    assert!(source.exists(), "a hold must fence quiet release");
    if retained {
        let bytes: Vec<u8> = store
            .read_with(|c| {
                c.query_row(
                    "SELECT bytes FROM materialization_displacement_reads",
                    [],
                    |r| r.get(0),
                )
            })
            .unwrap();
        assert_eq!(bytes, b"late outside write");
    } else {
        let open = store.list_unsettled_displacements().unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(
            open[0].state,
            DisplacementState::Open,
            "recovery must stop at the hold gate"
        );
    }
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::capture_file_holds::clear_in(tx, "ws", "notes.md")
        })
        .unwrap();
    recover_displacements(&store, root, Some("ws"), &options(31_001, &StdReplacer)).unwrap();
    let replay = store.load_materialization_job(&j.job_id).unwrap().unwrap();
    assert_eq!(
        materialize_one_ordinary(&store, root, &replay, &options(31_001, &StdReplacer)).unwrap(),
        JobOutcome::Conflict
    );
    assert_eq!(
        store
            .load_materialization_job(&j.job_id)
            .unwrap()
            .unwrap()
            .status,
        JobStatus::Conflict
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"held outside version");
    assert_eq!(std::fs::read(&source).unwrap(), b"late outside write");
    if retained {
        sweep(&store, root, 31_001);
        assert!(!source.exists());
        assert!(store.retained_displacements_after(0).unwrap().is_empty());
        assert_eq!(
            store
                .table_row_count("materialization_displacement_reads")
                .unwrap(),
            1
        );
    } else {
        let kept = store.list_kept_displacements("ws").unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].state, DisplacementState::Kept);
        recover_displacements(&store, root, Some("ws"), &options(31_002, &StdReplacer)).unwrap();
        assert_eq!(store.list_kept_displacements("ws").unwrap(), kept);
        assert_eq!(std::fs::read(&source).unwrap(), b"late outside write");
    }
    assert_eq!(std::fs::read(&target).unwrap(), b"held outside version");
}
