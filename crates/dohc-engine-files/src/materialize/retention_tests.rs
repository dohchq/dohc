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

/// A volume that takes no staging directory: the file there is replaced or
/// deleted in place, so History must hold it whole first.
#[test]
fn a_large_file_on_another_volume_stays_until_history_holds_it() {
    struct NoStaging;
    impl AtomicReplacer for NoStaging {
        fn displace(&self, _target: &Path, _staged: &Path) -> std::io::Result<()> {
            Err(std::io::Error::from(ErrorKind::CrossesDevices))
        }
    }
    let film = vec![7; MAX_ORDINARY_FILE_BYTES + 1];
    for whole in [false, true] {
        for deletes in [false, true] {
            let scratch = ScratchDir::new_named("large-cross-volume").unwrap();
            let root = scratch.path();
            let mut store = EngineStore::open(&root.join("engine.db"), 0).unwrap();
            let target = root.join("film.mov");
            std::fs::write(&target, &film).unwrap();
            let mut j = job(&mut store, "settle", "film.mov", &film, b"after", 1);
            store
                .write_with(&NoFaults, |tx| {
                    if deletes {
                        dohc_engine_storage::enqueue_delete_job(
                            tx,
                            &MaterializationJobSpec {
                                job_id: "delete".into(),
                                workspace_id: "ws".into(),
                                target_path: "film.mov".into(),
                                content_sha256: hex_sha256(&film),
                                preimage: Preimage::Present(hex_sha256(&film)),
                                target_generation: 2,
                                now_ms: 2,
                            },
                        )?;
                    }
                    if !whole {
                        // Damage that also shortened the copy and its length.
                        tx.execute(
                            "UPDATE binary_blobs SET byte_length=3, bytes=zeroblob(3) \
                             WHERE sha256=?1",
                            [hex_sha256(&film)],
                        )
                        .map_err(dohc_engine_storage::StorageError::persist_public)?;
                    }
                    Ok::<_, dohc_engine_storage::StorageError>(())
                })
                .unwrap();
            if deletes {
                j = store.load_materialization_job("delete").unwrap().unwrap();
            }
            let outcome = materialize_one(&store, root, &j, &options(3, &NoStaging)).unwrap();
            let case = format!("whole: {whole}, deletes: {deletes}");
            if whole {
                assert_eq!(outcome, JobOutcome::Completed, "{case}");
                let left = std::fs::read(&target).ok();
                assert_eq!(left, (!deletes).then(|| b"after".to_vec()), "{case}");
            } else {
                assert_eq!(outcome, JobOutcome::Conflict, "{case}");
                assert!(std::fs::read(&target).unwrap() == film, "{case}");
            }
        }
    }
}

/// Reading a large copy back from History takes a while.
#[test]
fn a_large_file_saved_while_history_is_read_is_not_replaced() {
    let scratch = ScratchDir::new_named("large-saved-meanwhile").unwrap();
    let target = scratch.path().join("film.mov");
    let film = vec![7; MAX_ORDINARY_FILE_BYTES + 1];
    let preimage = Preimage::Present(hex_sha256(&film));
    for saved in [None, Some(b"a newer save")] {
        std::fs::write(&target, &film).unwrap();
        let may = may_replace(
            &target,
            &preimage,
            read_current_no_follow,
            |sha256, is_large| {
                assert!(is_large && sha256 == hex_sha256(&film));
                if let Some(saved) = saved {
                    std::fs::write(&target, saved).unwrap();
                }
                Ok(true)
            },
        );
        assert_eq!(may.unwrap(), saved.is_none());
    }
}

#[test]
fn a_large_file_saved_while_it_is_checked_again_is_not_replaced() {
    let scratch = ScratchDir::new_named("large-saved-in-check").unwrap();
    let target = scratch.path().join("film.mov");
    let film = vec![7; MAX_ORDINARY_FILE_BYTES + 1];
    let preimage = Preimage::Present(hex_sha256(&film));
    let edited = vec![8; film.len()];
    let swap = |saved: &[u8]| {
        let new = scratch.path().join("film.new");
        std::fs::write(&new, saved).unwrap();
        // As a save that keeps the time does.
        let times = std::fs::metadata(&target).unwrap().modified().unwrap();
        let file = std::fs::File::options().write(true).open(&new).unwrap();
        file.set_modified(times).unwrap();
        drop(file);
        std::fs::rename(&new, &target).unwrap();
    };
    let save = |saved: &[u8]| std::fs::write(&target, saved).unwrap();
    let saves: [Option<&dyn Fn()>; 4] = [
        None,
        Some(&|| swap(&edited)),
        Some(&|| save(b"a newer save")),
        Some(&|| std::fs::remove_file(&target).unwrap()),
    ];
    for save_now in saves {
        std::fs::write(&target, &film).unwrap();
        let mut reads = 0;
        let may = may_replace(
            &target,
            &preimage,
            |target| {
                let read = read_current_no_follow(target);
                reads += 1;
                if reads == 2
                    && let Some(save_now) = save_now
                {
                    save_now();
                }
                read
            },
            |_, _| Ok(true),
        );
        assert_eq!(may.unwrap(), save_now.is_none());
        assert_eq!(reads, 2);
    }
}

/// Opening a pipe the usual way waits until something writes to it.
#[cfg(unix)]
#[test]
fn a_pipe_in_place_of_a_large_file_does_not_hold_up_the_check() {
    let scratch = ScratchDir::new_named("large-pipe-in-check").unwrap();
    let target = scratch.path().join("film.mov");
    let film = vec![7; MAX_ORDINARY_FILE_BYTES + 1];
    std::fs::write(&target, &film).unwrap();
    let may = may_replace(
        &target,
        &Preimage::Present(hex_sha256(&film)),
        read_current_no_follow,
        |_, _| {
            std::fs::remove_file(&target).unwrap();
            let made = std::process::Command::new("mkfifo").arg(&target).status();
            assert!(made.unwrap().success());
            Ok(true)
        },
    );
    assert!(!may.unwrap());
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
