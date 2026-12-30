use super::*;

#[test]
fn a_readable_directory_can_leave_the_unread_list() {
    let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
    assert!(readable_or_gone(scratch.path()));
}

#[test]
fn ready_is_a_one_way_startup_barrier() {
    let status = DriverStatus::default();
    status.set_initial_phase(CapturePhase::Importing);
    status.mark_initial_ready();
    status.mark_initial_degraded();
    let snapshot = status.snapshot();
    assert_eq!(snapshot.phase, CapturePhase::Ready);
    assert!(snapshot.degraded);
}

#[test]
fn a_restarted_layer_cannot_republish_the_startup_import_phase() {
    let status = DriverStatus::default();
    assert!(may_publish_early_import(&status));
    status.mark_initial_degraded();
    assert!(!may_publish_early_import(&status));
    status.set_initial_phase(CapturePhase::Importing);
    assert!(!may_publish_early_import(&status));
    status.mark_initial_ready();
    assert!(!may_publish_early_import(&status));
}

#[test]
fn only_a_look_the_open_waits_for_uses_the_opening_bounds() {
    let status = DriverStatus::default();
    let opening = ScanBounds::for_opening_look().first_scan_hash_workers;
    assert!(opening.is_some());
    assert_eq!(layer_scan_bounds(&status).first_scan_hash_workers, opening);
    for phase in [
        CapturePhase::Importing,
        CapturePhase::Degraded,
        CapturePhase::Ready,
    ] {
        status.set_initial_phase(phase);
        assert_eq!(layer_scan_bounds(&status).first_scan_hash_workers, None);
    }
}

/// A large import outlasts the limit many times over, so only silence may end
/// it, and silence always does.
#[tokio::test(start_paused = true)]
async fn an_import_ends_early_only_after_it_stops_making_progress() {
    let status = DriverStatus::default();
    let hashes = std::cell::Cell::new(0);
    let wakes = std::cell::Cell::new(0);
    let stalled = import_stalled(
        || (status.import_commits.load(Ordering::Relaxed), hashes.get()),
        || wakes.set(wakes.get() + 1),
    );
    tokio::pin!(stalled);
    let just_under = EARLY_IMPORT_STALL_LIMIT - 2 * EARLY_IMPORT_STALL_POLL;
    for _ in 0..3 {
        assert!(
            tokio::time::timeout(just_under, &mut stalled)
                .await
                .is_err(),
            "an import that still commits is not cut off"
        );
        status.import_commits.fetch_add(1, Ordering::Relaxed);
    }
    // Commits already wake fenced reads. A retry scan can keep hashing
    // for longer than the client's silence limit before its next commit.
    for count in 0..=2 {
        hashes.set(count * 100);
        assert!(
            tokio::time::timeout(just_under, &mut stalled)
                .await
                .is_err()
        );
        assert_eq!(wakes.get(), count, "wake once per change in hash count");
    }
    tokio::time::timeout(
        EARLY_IMPORT_STALL_LIMIT + 2 * EARLY_IMPORT_STALL_POLL,
        stalled,
    )
    .await
    .expect("an import that stopped committing is cut off");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_first_layer_start_releases_link_drain_in_the_open_workspace() {
    use dohc_engine_storage::{EngineStore, NoFaults};
    use dohc_engine_testkit::ScratchDir;
    use std::sync::atomic::AtomicU64;
    use std::time::Duration;
    let scratch = ScratchDir::new().unwrap();
    let db = scratch.path().join("engine.db");
    let supervisor = dohc_engine_runtime::WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let hold = actor.hold_link_drain();
    actor
        .capture_ingest(
            dohc_engine_domain::CaptureIngest {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                path: "source.md".into(),
                text: "[[target]]".into(),
                metadata_origin: "capture".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
                claim_foreign_head: false,
            },
            LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let events = EngineEvents::default();
    let (open_ready_tx, _) = tokio::sync::watch::channel(false);
    let mut env = RealEnv {
        observation: crate::file_observation::FileObservation::new(events.clone(), "ws".into()),
        root: scratch.path().join("missing-root"),
        initial_links_hold: Some(hold),
        actor,
        lease_releases_seen: 0,
        lease_offer_seen: 0,
        workspace_id: "ws".into(),
        leases: LeaseRegistry::new(),
        status: Arc::new(DriverStatus::default()),
        author_json: Arc::new(Mutex::new(None)),
        self_writes: SelfWriteSuppression::default(),
        apply_gate: Arc::new(tokio::sync::Mutex::new(())),
        store_freshly_created: true,
        open_ready_tx,
        refresh_epoch: Arc::new(AtomicU64::new(0)),
        live_files: LiveFiles::default(),
        events,
        apply_probe: None,
        scan: ScanGauge::default(),
        import_priority: Arc::new(ImportPriority::new(|| {})),
        no_atomic_placement_announced: false,
        first_import: None,
        carried: None,
        rules: None,
        quarantine_retry_at: None,
        unread_new: Vec::new(),
        ready_once_converged: false,
        stat_hints: StatHintsState::default(),
        names: LayerNames::default(),
        disk_names: None,
    };
    assert!(env.start_layer(&CancellationToken::new()).await.is_err());
    assert_eq!(env.status.snapshot().phase, CapturePhase::Degraded);
    assert!(env.initial_links_hold.is_none());
    let observer = EngineStore::open_read_only(&db).unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut poll = tokio::time::interval(Duration::from_millis(10));
        while observer.table_row_count("links").unwrap() != 1 {
            poll.tick().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(observer.table_row_count("links").unwrap(), 1);
    drop(observer);
    drop(env);
    tokio::task::spawn_blocking(move || supervisor.close(&db))
        .await
        .unwrap()
        .unwrap();
}
