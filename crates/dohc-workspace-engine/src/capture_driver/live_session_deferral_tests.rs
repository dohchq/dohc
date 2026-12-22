use super::*;
use dohc_engine_collab::DocKey;
use dohc_engine_domain::derive_capture_object_id;
use dohc_engine_runtime::WorkspaceSupervisor;
use dohc_engine_testkit::ScratchDir;

const WORKSPACE_ID: &str = "ws-live-session-deferral";
const NOTE: &str = "notes/note.md";
const SEED: &str = "Before.\n";
const OUTSIDE: &str = "Changed outside the editor.\n";

fn apply_context<'a>(
    root: &'a Path,
    actor: &'a ActorHandle,
    leases: &'a LeaseRegistry,
    status: &'a Arc<DriverStatus>,
    self_writes: &'a SelfWriteSuppression,
) -> ApplyRunContext<'a> {
    ApplyRunContext {
        root,
        actor,
        workspace_id: WORKSPACE_ID,
        leases,
        status,
        self_writes,
        author_json: None,
        provenance: CaptureProvenance::default(),
        events: EngineEvents::default(),
        apply_probe: None,
        import_priority: None,
        layer_rules: None,
    }
}

fn head_count(db: &Path, path: &str) -> i64 {
    rusqlite::Connection::open(db)
        .expect("open database observer")
        .query_row(
            "SELECT COUNT(*) FROM snapshots WHERE workspace_id = ?1 AND path = ?2",
            [WORKSPACE_ID, path],
            |row| row.get(0),
        )
        .expect("count heads")
}

fn head_origin(db: &Path, path: &str) -> String {
    rusqlite::Connection::open(db)
        .expect("open database observer")
        .query_row(
            "SELECT metadata_origin FROM snapshots WHERE workspace_id = ?1 AND path = ?2",
            [WORKSPACE_ID, path],
            |row| row.get(0),
        )
        .expect("read head origin")
}

/// Fields drop in order: a failed assertion closes the actor, and with it the
/// database, before the scratch trees are removed.
struct Harness {
    events: EngineEvents,
    root: PathBuf,
    db: PathBuf,
    supervisor: WorkspaceSupervisor,
    actor: ActorHandle,
    leases: LeaseRegistry,
    status: Arc<DriverStatus>,
    self_writes: SelfWriteSuppression,
    author_json: Option<String>,
    probe: CaptureApplyProbe,
    _store_scratch: ScratchDir,
    _capture_scratch: ScratchDir,
}

impl Harness {
    fn new() -> Self {
        let store_scratch = ScratchDir::new().expect("store scratch");
        let capture_scratch = ScratchDir::new().expect("capture scratch");
        let root = capture_scratch.path().to_path_buf();
        std::fs::create_dir_all(root.join("notes")).expect("notes directory");
        let db = dohc_engine_testkit::engine_db_path(&store_scratch).expect("engine database path");
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).expect("open actor").actor;
        Harness {
            events: EngineEvents::default(),
            root,
            db,
            supervisor,
            actor,
            leases: LeaseRegistry::new(),
            status: Arc::new(DriverStatus::default()),
            self_writes: SelfWriteSuppression::default(),
            author_json: None,
            probe: CaptureApplyProbe::default(),
            _store_scratch: store_scratch,
            _capture_scratch: capture_scratch,
        }
    }

    fn key(&self, object_id: &str) -> DocKey {
        DocKey::new(WORKSPACE_ID, "main", object_id).expect("document key")
    }

    async fn capture(&self, files: &FilesHandle) -> bool {
        let run = reconcile_if_dirty_bound(&self.root, files, CancellationToken::new())
            .await
            .expect("reconcile");
        let mut context = apply_context(
            &self.root,
            &self.actor,
            &self.leases,
            &self.status,
            &self.self_writes,
        );
        context.author_json = self.author_json.clone();
        context.events = self.events.clone();
        context.apply_probe = Some(self.probe.clone());
        apply_run(context, files, run, &CancellationToken::new())
            .await
            .clean
    }

    fn close(self) {
        self.supervisor.close(&self.db).expect("close actor");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oversized_files_only_announce_an_actual_retirement() {
    let harness = Harness::new();
    let mut events = harness.events.subscribe();
    let files = FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
        .await
        .unwrap();
    let files = FilesActorCloseGuard::new(files);
    let mut announced = || {
        std::iter::from_fn(|| events.try_recv().ok())
            .filter(|event| event.name == CAPTURE_MOMENT_RECORDED_EVENT)
            .map(|event| event.payload["paths"].clone())
            .collect::<Vec<_>>()
    };
    let note = harness.root.join(NOTE);
    let grow = || {
        std::fs::File::create(&note)
            .unwrap()
            .set_len(dohc_engine_files::MAX_CAPTURE_TEXT_BYTES + 1)
            .unwrap();
    };
    grow();
    assert!(harness.capture(&files.handle()).await);
    assert!(announced().is_empty());
    std::fs::write(&note, SEED).unwrap();
    files.handle().request_rescan();
    assert!(harness.capture(&files.handle()).await);
    assert_eq!(announced(), [serde_json::json!([NOTE])]);
    grow();
    files.handle().request_rescan();
    assert!(harness.capture(&files.handle()).await);
    assert_eq!(announced(), [serde_json::json!([NOTE])]);
    assert_eq!(head_count(&harness.db, NOTE), 0);
    files.handle().request_rescan();
    assert!(harness.capture(&files.handle()).await);
    assert!(announced().is_empty());
    files.close().await;
    harness.close();
}

// A file capture recorded is deleted outside dohc while its document is open.
// The session still holds the head and refuses every save over the missing
// file, so capture leaves the head alone. Capture is waiting, not failing, so
// it stays clean. The release alone brings the delete back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deleted_file_a_live_session_holds_is_retired_once_released() {
    let harness = Harness::new();
    let path = "notes/existing.md";
    std::fs::write(harness.root.join(path), "Before.\n").expect("existing file");
    let files = FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
        .await
        .expect("files actor");
    let files = FilesActorCloseGuard::new(files);
    assert!(
        harness.capture(&files.handle()).await,
        "the file is captured first"
    );
    let object_id = derive_capture_object_id(WORKSPACE_ID, "main", path);
    let lease = harness
        .leases
        .acquire(&harness.key(&object_id))
        .expect("a person opens the file");
    let mut releases_seen = harness.leases.release_generation(WORKSPACE_ID);

    std::fs::remove_file(harness.root.join(path)).expect("deleted outside dohc");
    files.handle().request_rescan();
    assert!(
        harness.capture(&files.handle()).await,
        "the held delete is not a failed capture"
    );
    assert!(!harness.status.degraded());
    let stats = files.handle().stats().await.expect("stats");
    assert_eq!((stats.deferred, stats.quarantined), (1, 0));
    assert!(
        !stats.dirty,
        "the layer is quiescent while the session lasts"
    );
    assert_eq!(
        head_count(&harness.db, path),
        1,
        "the session still holds it"
    );

    drop(lease);
    offer_unrecorded_after_release(
        &harness.actor,
        &harness.leases,
        WORKSPACE_ID,
        &mut releases_seen,
        &files.handle(),
    )
    .await;
    assert!(harness.capture(&files.handle()).await);
    assert_eq!(head_count(&harness.db, path), 0, "retired once released");
    assert_eq!(files.handle().stats().await.expect("stats").deferred, 0);

    files.close().await;
    harness.close();
}

fn object_at(db: &Path, path: &str) -> Option<String> {
    use rusqlite::OptionalExtension;
    rusqlite::Connection::open(db)
        .expect("open database observer")
        .query_row(
            "SELECT object_id FROM snapshots WHERE workspace_id = ?1 AND path = ?2",
            [WORKSPACE_ID, path],
            |row| row.get(0),
        )
        .optional()
        .expect("read the object at a path")
}

// A file is renamed outside dohc while a page has it open. Capture names the
// file, and a page that lets it go in time keeps its history at the new path.
// One that keeps it, as a page with unsaved edits does, leaves the paths apart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_page_that_lets_a_moved_file_go_keeps_its_history() {
    for lets_go in [true, false] {
        let harness = Harness::new();
        let (from, to) = (NOTE, "notes/renamed.md");
        std::fs::write(harness.root.join(from), SEED).expect("the note");
        std::fs::File::options()
            .write(true)
            .open(harness.root.join(from))
            .and_then(|file| {
                file.set_modified(
                    std::time::SystemTime::now() - std::time::Duration::from_secs(3_600),
                )
            })
            .expect("backdate the note");
        let files = FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
            .await
            .expect("files actor");
        let files = FilesActorCloseGuard::new(files);
        assert!(harness.capture(&files.handle()).await);
        let note = object_at(&harness.db, from).expect("the note is recorded");
        let lease = harness
            .leases
            .acquire(&harness.key(&note))
            .expect("a page opens the note");
        let mut events = harness.events.subscribe();

        std::fs::rename(harness.root.join(from), harness.root.join(to)).expect("rename outside");
        files.handle().request_rescan();
        let page = async {
            loop {
                let event = events.recv().await.expect("an engine event");
                if event.name == CAPTURE_OPEN_FILE_MOVED_EVENT {
                    assert_eq!(event.payload["path"], from);
                    break;
                }
            }
            if lets_go {
                drop(lease);
                None
            } else {
                Some(lease)
            }
        };
        let handle = files.handle();
        let (_, lease) = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            tokio::join!(harness.capture(&handle), page)
        })
        .await
        .expect("capture ends its wait");

        let moved = object_at(&harness.db, to).expect("the new path is recorded");
        assert_eq!(moved == note, lets_go);
        assert_eq!(object_at(&harness.db, from).is_none(), lets_go);
        drop(lease);
        files.close().await;
        harness.close();
    }
}

// An editor saves by renaming the old file aside, writing the new one and
// deleting the old one. The page open on that file is not asked to let it go.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_that_renames_the_old_file_aside_leaves_its_page_open() {
    let harness = Harness::new();
    let aside = harness.root.join("notes/plan-saving.md");
    let note_file = harness.root.join(NOTE);
    std::fs::write(&note_file, SEED).expect("the note");
    std::fs::File::options()
        .write(true)
        .open(&note_file)
        .and_then(|file| {
            file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3_600))
        })
        .expect("backdate the note");
    let files = FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
        .await
        .expect("files actor");
    let files = FilesActorCloseGuard::new(files);
    assert!(harness.capture(&files.handle()).await);
    let note = object_at(&harness.db, NOTE).expect("the note is recorded");
    let lease = harness
        .leases
        .acquire(&harness.key(&note))
        .expect("a page opens the note");
    let mut events = harness.events.subscribe();

    std::fs::rename(&note_file, &aside).expect("rename the old file aside");
    files.handle().request_rescan();
    let handle = files.handle();
    let save = async {
        while harness.probe.second_look_count() == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        std::fs::write(&note_file, "Saved by the editor.\n").expect("write the new file");
        std::fs::remove_file(&aside).expect("delete the old file");
    };
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        tokio::join!(harness.capture(&handle), save)
    })
    .await
    .expect("capture takes a second look");

    while let Ok(event) = events.try_recv() {
        assert_ne!(event.name, CAPTURE_OPEN_FILE_MOVED_EVENT);
    }
    assert_eq!(object_at(&harness.db, NOTE), Some(note));
    assert_eq!(object_at(&harness.db, "notes/plan-saving.md"), None);
    drop(lease);
    files.close().await;
    harness.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsettled_typing_on_a_held_file_is_kept_beside_the_outside_edit() {
    let harness = Harness::new();
    let path = "notes/existing.md";
    let typed = "Before.\nTyped while held.\n";
    let outside = "Changed outside the editor.\n";
    std::fs::write(harness.root.join(path), "Before.\n").expect("existing file");
    let files = FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
        .await
        .expect("files actor");
    let files = FilesActorCloseGuard::new(files);
    assert!(
        harness.capture(&files.handle()).await,
        "the file is captured first"
    );

    let key = seed_unsettled_typing(&harness, path, "Before.\n", "Typed while held.\n");

    let lease = harness
        .leases
        .acquire(&key)
        .expect("a person has the file open");
    std::fs::write(harness.root.join(path), outside).expect("outside write");
    files.handle().request_rescan();
    assert!(
        harness.capture(&files.handle()).await,
        "the held file waits without failing capture"
    );

    drop(lease);
    files.handle().request_rescan();
    assert!(
        harness.capture(&files.handle()).await,
        "the released file is captured"
    );
    assert_eq!(head_text(&harness.db, path), outside);
    let sibling = recovered_sibling_on_disk(&harness.root, "notes", "existing");
    assert_eq!(
        std::fs::read_to_string(harness.root.join(&sibling)).expect("sibling on disk"),
        typed,
        "the whole typed text is on disk"
    );
    assert_eq!(head_origin(&harness.db, &sibling), "ydoc");
    assert_eq!(moment_count(&harness.db, &sibling), 1);

    files.handle().request_rescan();
    assert!(harness.capture(&files.handle()).await);
    assert_eq!(
        moment_count(&harness.db, &sibling),
        1,
        "the engine's own write is not captured back"
    );
    assert_eq!(head_origin(&harness.db, &sibling), "ydoc");
    assert_eq!(head_text(&harness.db, path), outside);

    files.close().await;
    harness.close();
}

fn head_text(db: &Path, path: &str) -> String {
    rusqlite::Connection::open(db)
        .expect("open database observer")
        .query_row(
            "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256 = s.blob_sha256 \
             WHERE s.workspace_id = ?1 AND s.path = ?2",
            [WORKSPACE_ID, path],
            |row| row.get(0),
        )
        .expect("read head text")
}

fn moment_count(db: &Path, path: &str) -> i64 {
    rusqlite::Connection::open(db)
        .expect("open database observer")
        .query_row(
            "SELECT COUNT(*) FROM moments WHERE workspace_id = ?1 AND path = ?2",
            [WORKSPACE_ID, path],
            |row| row.get(0),
        )
        .expect("count moments")
}

fn recovered_sibling_on_disk(root: &Path, dir: &str, stem: &str) -> String {
    let prefix = format!("{stem} (recovered ");
    let names: Vec<String> = std::fs::read_dir(root.join(dir))
        .expect("read the directory")
        .map(|entry| {
            entry
                .expect("directory entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.starts_with(&prefix) && name.ends_with(".md"))
        .collect();
    assert_eq!(names.len(), 1, "exactly one recovered sibling: {names:?}");
    format!("{dir}/{}", names[0])
}

fn seed_unsettled_typing(harness: &Harness, path: &str, seed: &str, typing: &str) -> DocKey {
    use dohc_engine_collab::{
        ContentKind, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
    };
    use dohc_engine_domain::VersionedTextStore;
    use dohc_engine_storage::EngineStore;

    let object_id = derive_capture_object_id(WORKSPACE_ID, "main", path);
    let key = harness.key(&object_id);
    let mut store = EngineStore::open(&harness.db, 1).expect("open store");
    let head = VersionedTextStore::new(&mut store)
        .read_text(WORKSPACE_ID, "main", path)
        .expect("read head")
        .expect("captured head");
    let mut cache = WriterDocCache::new();
    let doc = Ydoc::wire();
    let marker = MarkerCreation {
        path: Some(path),
        content_kind: ContentKind::Plaintext,
        regime: Regime::LocalOnly,
    };
    let seed_update = doc.plaintext_insert(0, seed);
    dohc_engine_collab::record_local_update(
        &mut store,
        &mut cache,
        &key,
        &seed_update,
        LocalAppend {
            marker: Some(marker),
            is_seed: true,
            seed_source_sha256: Some(&head.blob_sha256),
            ..Default::default()
        },
        &NoFaults,
        2,
        |_tx, _outcome, _sha| Ok(()),
    )
    .expect("seed the lineage from the file");
    let typing_update = doc.plaintext_insert(seed.encode_utf16().count() as u32, typing);
    dohc_engine_collab::record_local_update(
        &mut store,
        &mut cache,
        &key,
        &typing_update,
        LocalAppend {
            marker: Some(marker),
            ..Default::default()
        },
        &NoFaults,
        3,
        |_tx, _outcome, _sha| Ok(()),
    )
    .expect("admit typing the session never settles");
    assert_eq!(doc.plaintext_string(), format!("{seed}{typing}"));
    key
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restored_secret_key_retries_quarantined_capture_without_content_changes() {
    let harness = Harness::new();
    let secret = harness.root.join(".env");
    std::fs::write(&secret, "TOKEN=original").expect("secret artifact");
    let files = FilesActorCloseGuard::new(
        FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
            .await
            .expect("files actor"),
    );
    assert!(harness.capture(&files.handle()).await);
    // Capture keeps the key beside the store's database. In a workspace that is
    // `.dohc/engine` under the root; this harness keeps the store elsewhere.
    let key = harness.db.with_file_name("secret.key");
    let staged_key = key.with_file_name("restored-key.tmp");
    std::fs::rename(&key, &staged_key).expect("park original key outside its known location");
    std::fs::write(&secret, "TOKEN=changed").expect("external secret edit");
    files.handle().request_rescan();
    for _ in 0..3 {
        assert!(!harness.capture(&files.handle()).await);
    }
    let parked = files.handle().stats().await.expect("parked stats");
    assert_eq!(
        (parked.quarantined, parked.deferred, parked.dirty),
        (1, 0, false)
    );
    assert!(
        !key.exists(),
        "capture must not mint over encrypted history"
    );

    // Deliver only the restored key through the callback queue and debounce.
    // OS backends can also emit ancestor-directory events for the rename,
    // which would hide a dropped key event. No lease or content event fires.
    std::fs::rename(&staged_key, &key).expect("atomic key restore");
    dohc_engine_files::watch::notify_settled_change_for_harness(
        harness.root.clone(),
        harness
            .root
            .join(dohc_engine_crypto::SECRET_KEY_FILE_RELATIVE),
        &files.handle(),
    );
    let noticed = files.handle().stats().await.expect("callback stats").dirty;
    if !noticed {
        files.close().await;
        harness.close();
        panic!("key restore never reached callback/debounce rescan");
    }
    assert!(harness.capture(&files.handle()).await);
    let recovered = files.handle().stats().await.expect("recovered stats");
    assert_eq!(
        (recovered.quarantined, recovered.deferred, recovered.dirty),
        (0, 0, false)
    );
    let mut store = dohc_engine_storage::EngineStore::open(&harness.db, 1).expect("store observer");
    let loaded_key = dohc_engine_crypto::load_key_file(key.parent().expect("store folder"))
        .expect("load restored key")
        .expect("original key restored");
    let captured = dohc_engine_domain::SecretFileStore::new(&mut store, &loaded_key)
        .materialize_secret_file(WORKSPACE_ID, "main", ".env")
        .expect("decrypt captured secret")
        .expect("secret tip");
    assert_eq!(captured, "TOKEN=changed".into());
    assert_eq!(
        std::fs::read(&secret).expect("intact secret"),
        captured.as_bytes()
    );
    drop(store);
    files.close().await;
    harness.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "manual capture cost measurement"]
async fn capture_file_hold_capture_and_idle_cost() {
    for count in [0, 100] {
        let harness = Harness::new();
        let outside = format!("{} too deep\n", "> ".repeat(121));
        let mut store = dohc_engine_storage::EngineStore::open(&harness.db, 1).unwrap();
        dohc_engine_domain::VersionedTextStore::new(&mut store)
            .ensure_main_version(WORKSPACE_ID, "main", 1, &NoFaults)
            .unwrap();
        for index in 0..100 {
            let path = format!("notes/held-{index:03}.md");
            let input = dohc_engine_domain::CaptureIngest {
                workspace_id: WORKSPACE_ID.into(),
                version_id: "main".into(),
                path: path.clone(),
                text: SEED.into(),
                metadata_origin: "capture".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
                claim_foreign_head: false,
            };
            let head = dohc_engine_domain::VersionedTextStore::new(&mut store)
                .capture_ingest(&input, &NoFaults)
                .unwrap()
                .snapshot;
            let key = harness.key(&head.object_id);
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.rewrite_content_to_markdown_preserving_source(
                dohc_engine_collab::ContentKind::Richdoc,
                SEED,
            )
            .unwrap();
            dohc_engine_collab::record_local_update(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &key,
                &doc.encode_full_state(),
                dohc_engine_collab::LocalAppend {
                    marker: Some(dohc_engine_collab::MarkerCreation {
                        path: Some(&path),
                        content_kind: dohc_engine_collab::ContentKind::Richdoc,
                        regime: dohc_engine_collab::Regime::LocalOnly,
                    }),
                    is_seed: true,
                    seed_source_sha256: Some(&head.blob_sha256),
                    ..Default::default()
                },
                &NoFaults,
                3,
                |_tx, _outcome, _sha| Ok(()),
            )
            .unwrap();
            std::fs::write(
                harness.root.join(&path),
                if count == 0 { SEED } else { &outside },
            )
            .unwrap();
        }
        drop(store);
        let seed = manifest_seed(&harness.root, &harness.actor, WORKSPACE_ID, None, None)
            .await
            .unwrap();
        let files = FilesActorCloseGuard::new(
            FilesActor::spawn_async_with_manifest(
                harness.root.clone(),
                ScanBounds::default(),
                seed.into_scan_seed(),
            )
            .await
            .unwrap(),
        );
        assert!(harness.capture(&files.handle()).await);
        let held_count: i64 = rusqlite::Connection::open(&harness.db)
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM capture_file_holds WHERE workspace_id=?1",
                [WORKSPACE_ID],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(held_count, count as i64);
        let mut capture = Vec::new();
        let mut idle = Vec::new();
        let mut phases = Vec::new();
        for sample in 0..33 {
            std::fs::write(
                harness.root.join("notes/sibling.txt"),
                format!("Sibling {sample}.\n"),
            )
            .unwrap();
            files.handle().request_rescan();
            let start = std::time::Instant::now();
            let run =
                reconcile_if_dirty_bound(&harness.root, &files.handle(), CancellationToken::new())
                    .await
                    .unwrap();
            let scan_ms = start.elapsed().as_secs_f64() * 1000.0;
            let apply_start = std::time::Instant::now();
            assert!(
                apply_bound_run_with_handle(
                    apply_context(
                        &harness.root,
                        &harness.actor,
                        &harness.leases,
                        &harness.status,
                        &harness.self_writes
                    ),
                    &files.handle(),
                    run,
                    &CancellationToken::new()
                )
                .await
                .clean
            );
            let apply_ms = apply_start.elapsed().as_secs_f64() * 1000.0;
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            let start = std::time::Instant::now();
            assert!(harness.capture(&files.handle()).await);
            let idle_elapsed = start.elapsed().as_secs_f64() * 1000.0;
            if sample >= 3 {
                capture.push(elapsed);
                idle.push(idle_elapsed);
                phases.push((scan_ms, apply_ms));
            }
        }
        println!("capture_phases held_files={count} scan_apply_ms={phases:?}");
        let attempts: i64 = rusqlite::Connection::open(&harness.db)
            .unwrap()
            .query_row("SELECT COALESCE(SUM(attempt_count),0) FROM capture_file_holds WHERE workspace_id=?1", [WORKSPACE_ID], |row| row.get(0))
            .unwrap();
        assert_eq!(
            attempts, count as i64,
            "unchanged holds must not retry during measurement"
        );
        println!(
            "capture_attempts held_files={count} attempts_before={count} attempts_after={attempts}"
        );
        for (name, mut samples) in [("capture_pass", capture), ("idle_capture_tick", idle)] {
            println!("{name}_samples held_files={count} ms={samples:?}");
            samples.sort_by(f64::total_cmp);
            println!(
                "{name} held_files={count} files=101 warmups=3 samples=30 median_ms={:.6} p95_ms={:.6}",
                (samples[14] + samples[15]) / 2.0,
                samples[28]
            );
        }
        files.close().await;
        harness.close();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "manual capture cost measurement"]
async fn fix1_no_hold_capture_and_idle_cost() {
    for count in [0] {
        let harness = Harness::new();
        let outside = format!("{} too deep\n", "> ".repeat(121));
        let mut store = dohc_engine_storage::EngineStore::open(&harness.db, 1).unwrap();
        dohc_engine_domain::VersionedTextStore::new(&mut store)
            .ensure_main_version(WORKSPACE_ID, "main", 1, &NoFaults)
            .unwrap();
        for index in 0..100 {
            let path = format!("notes/held-{index:03}.md");
            let input = dohc_engine_domain::CaptureIngest {
                workspace_id: WORKSPACE_ID.into(),
                version_id: "main".into(),
                path: path.clone(),
                text: SEED.into(),
                metadata_origin: "capture".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
                claim_foreign_head: false,
            };
            let head = dohc_engine_domain::VersionedTextStore::new(&mut store)
                .capture_ingest(&input, &NoFaults)
                .unwrap()
                .snapshot;
            let key = harness.key(&head.object_id);
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.rewrite_content_to_markdown_preserving_source(
                dohc_engine_collab::ContentKind::Richdoc,
                SEED,
            )
            .unwrap();
            dohc_engine_collab::record_local_update(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &key,
                &doc.encode_full_state(),
                dohc_engine_collab::LocalAppend {
                    marker: Some(dohc_engine_collab::MarkerCreation {
                        path: Some(&path),
                        content_kind: dohc_engine_collab::ContentKind::Richdoc,
                        regime: dohc_engine_collab::Regime::LocalOnly,
                    }),
                    is_seed: true,
                    seed_source_sha256: Some(&head.blob_sha256),
                    ..Default::default()
                },
                &NoFaults,
                3,
                |_tx, _outcome, _sha| Ok(()),
            )
            .unwrap();
            std::fs::write(
                harness.root.join(&path),
                if count == 0 { SEED } else { &outside },
            )
            .unwrap();
        }
        drop(store);
        let seed = manifest_seed(&harness.root, &harness.actor, WORKSPACE_ID, None, None)
            .await
            .unwrap();
        let files = FilesActorCloseGuard::new(
            FilesActor::spawn_async_with_manifest(
                harness.root.clone(),
                ScanBounds::default(),
                seed.into_scan_seed(),
            )
            .await
            .unwrap(),
        );
        assert!(harness.capture(&files.handle()).await);
        let mut capture = Vec::new();
        let mut idle = Vec::new();
        for sample in 0..33 {
            std::fs::write(
                harness.root.join("notes/sibling.txt"),
                format!("Sibling {sample}.\n"),
            )
            .unwrap();
            files.handle().request_rescan();
            let start = std::time::Instant::now();
            assert!(harness.capture(&files.handle()).await);
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            let start = std::time::Instant::now();
            assert!(harness.capture(&files.handle()).await);
            let idle_elapsed = start.elapsed().as_secs_f64() * 1000.0;
            if sample >= 3 {
                capture.push(elapsed);
                idle.push(idle_elapsed);
            }
        }
        for (name, mut samples) in [("capture_pass", capture), ("idle_capture_tick", idle)] {
            println!("{name}_samples held_files={count} ms={samples:?}");
            samples.sort_by(f64::total_cmp);
            println!(
                "{name} held_files={count} files=101 warmups=3 samples=30 median_ms={:.6} p95_ms={:.6}",
                (samples[14] + samples[15]) / 2.0,
                samples[28]
            );
        }
        files.close().await;
        harness.close();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "manual placement replay cost measurement"]
async fn fix1_no_hold_placement_replay_cost() {
    let mut samples = Vec::new();
    for sample in 0..33 {
        let harness = Harness::new();
        let mut store = dohc_engine_storage::EngineStore::open(&harness.db, 1).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                let text = "Replay content.\n";
                let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
                tx.execute(
                    "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                    rusqlite::params![sha, text.len() as i64, text],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
                for index in 0..100 {
                    dohc_engine_storage::enqueue_job(
                        tx,
                        &dohc_engine_storage::MaterializationJobSpec {
                            job_id: format!("replay-{index}"),
                            workspace_id: WORKSPACE_ID.into(),
                            target_path: format!("notes/replay-{index}.txt"),
                            content_sha256: sha.clone(),
                            preimage: dohc_engine_storage::Preimage::Absent,
                            target_generation: index + 1,
                            now_ms: 2,
                        },
                    )?;
                }
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .unwrap();
        drop(store);
        let start = std::time::Instant::now();
        assert_eq!(
            harness
                .actor
                .materialize_replay_pending(harness.root.clone(), WORKSPACE_ID.into(), 3)
                .await
                .unwrap(),
            100
        );
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        if sample >= 3 {
            samples.push(elapsed);
        }
        harness.close();
    }
    println!("placement_replay_samples jobs=100 ms={samples:?}");
    samples.sort_by(f64::total_cmp);
    println!(
        "placement_replay held_files=0 jobs=100 warmups=3 samples=30 median_ms={:.6} p95_ms={:.6}",
        (samples[14] + samples[15]) / 2.0,
        samples[28]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn placement_against_a_deferred_writes_old_base_conflicts_without_overwriting() {
    let harness = Harness::new();
    std::fs::write(harness.root.join(NOTE), SEED).unwrap();
    let files = FilesActorCloseGuard::new(
        FilesActor::spawn_async(harness.root.clone(), ScanBounds::default())
            .await
            .unwrap(),
    );
    assert!(harness.capture(&files.handle()).await);
    let object_id = derive_capture_object_id(WORKSPACE_ID, "main", NOTE);
    let lease = harness.leases.acquire(&harness.key(&object_id)).unwrap();
    std::fs::write(harness.root.join(NOTE), OUTSIDE).unwrap();
    files.handle().request_rescan();
    assert!(harness.capture(&files.handle()).await);
    assert_eq!(harness.status.deferred_writes(), vec![NOTE]);
    assert_eq!(
        dohc_engine_files::materialize::write_precondition_sha256(&harness.root, NOTE).unwrap(),
        Some(dohc_engine_storage::hex_sha256(OUTSIDE.as_bytes()))
    );
    let rewritten = "Rewritten document from the old base.\n";
    let mut store = dohc_engine_storage::EngineStore::open(&harness.db, 1).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            let sha = dohc_engine_storage::hex_sha256(rewritten.as_bytes());
            tx.execute(
                "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                rusqlite::params![sha, rewritten.len() as i64, rewritten],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
            dohc_engine_storage::enqueue_job(
                tx,
                &dohc_engine_storage::MaterializationJobSpec {
                    job_id: "deferred-preimage-placement".into(),
                    workspace_id: WORKSPACE_ID.into(),
                    target_path: NOTE.into(),
                    content_sha256: sha,
                    preimage: dohc_engine_storage::Preimage::Present(
                        dohc_engine_storage::hex_sha256(SEED.as_bytes()),
                    ),
                    target_generation: 1000,
                    now_ms: 2,
                },
            )?;
            Ok::<_, dohc_engine_storage::StorageError>(())
        })
        .unwrap();
    drop(store);
    harness
        .actor
        .materialize_replay_pending(harness.root.clone(), WORKSPACE_ID.into(), 3)
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(harness.root.join(NOTE)).unwrap(),
        OUTSIDE
    );
    let observer = rusqlite::Connection::open(&harness.db).unwrap();
    let status: String = observer
        .query_row(
            "SELECT status FROM materialization_jobs WHERE job_id='deferred-preimage-placement'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(status, "conflict");
    let conflicts: Vec<_> = std::fs::read_dir(harness.root.join("notes"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.to_string_lossy().ends_with(".conflict"))
        .collect();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(std::fs::read_to_string(&conflicts[0]).unwrap(), rewritten);
    drop(observer);
    drop(lease);
    files.close().await;
    harness.close();
}
