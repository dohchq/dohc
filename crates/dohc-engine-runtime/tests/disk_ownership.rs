//! Which heads History treats as holding its bytes on disk.
//!
//! Capture's startup list, a file found missing and a first look at a file all
//! ask whether a head's exact bytes reached its path. The table test pins
//! today's answer for each writer and job state. Each `should_panic` test is a
//! known bug; the fix removes the attribute.

use dohc_engine_collab::LeaseRegistry;
use dohc_engine_domain::{
    CaptureIngest, CaptureIngestBinary, CaptureRetire, CreateNamedVersion, DiskNotTakenIn,
    DomainError, DuplicateFile, MergeTextFileFromVersion, RenameTextFile, ResolveConflictKind,
    ResolveTextConflict, RollbackTextFileMutation, WriteBinary, WriteText,
};
use dohc_engine_runtime::{
    ActiveVersionSwitch, ActorHandle, CancellationToken, HistoryUndoResult, MergeTextFileResult,
    NoFaults, PostCommitMaterializeOutcome as Outcome, RuntimeError, WorkspaceSupervisor,
    WriteConditions,
};
use dohc_engine_storage::{EngineStore, StorageError, hex_sha256};
use dohc_engine_sync::MomentMaterializationChange;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::Arc,
};

const WS: &str = "ownership";
const BYTES: &[u8] = &[0, 255, 13, 10];

fn write(version: &str, path: &str, body: &str, moment: &str, origin: &str) -> WriteText {
    WriteText {
        workspace_id: WS.into(),
        version_id: version.into(),
        object_id: format!("object-{moment}"),
        path: path.into(),
        text: body.into(),
        moment_id: moment.into(),
        metadata_origin: origin.into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 10,
        request_id: Some(moment.into()),
    }
}

fn token() -> CancellationToken {
    CancellationToken::new()
}

/// One way a head reaches a path, with its bytes on disk afterwards.
#[derive(Clone, Copy, Debug)]
enum Writer {
    Capture,
    CaptureBinary,
    Authored,
    AuthoredBinary,
    LocalFile,
    Ydoc,
    Merge,
    Resolve,
    Rollback,
    Rename,
    Duplicate,
    Sync,
    /// Switching the active version projects that version's heads. It needs a
    /// store of its own, since a switch moves every file in the workspace.
    Switch,
}

impl Writer {
    const ALL: [Writer; 13] = [
        Writer::Capture,
        Writer::CaptureBinary,
        Writer::Authored,
        Writer::AuthoredBinary,
        Writer::LocalFile,
        Writer::Ydoc,
        Writer::Merge,
        Writer::Resolve,
        Writer::Rollback,
        Writer::Rename,
        Writer::Duplicate,
        Writer::Sync,
        Writer::Switch,
    ];

    fn name(self) -> &'static str {
        match self {
            Writer::Capture => "capture",
            Writer::CaptureBinary => "capture-binary",
            Writer::Authored => "authored",
            Writer::AuthoredBinary => "authored-binary",
            Writer::LocalFile => "local-file",
            Writer::Ydoc => "ydoc",
            Writer::Merge => "merge",
            Writer::Resolve => "resolve",
            Writer::Rollback => "rollback",
            Writer::Rename => "rename",
            Writer::Duplicate => "duplicate",
            Writer::Sync => "sync",
            Writer::Switch => "switch",
        }
    }

    fn binary(self) -> bool {
        matches!(self, Writer::CaptureBinary | Writer::AuthoredBinary)
    }
}

struct Fixture {
    scratch: ScratchDir,
    db: PathBuf,
    supervisor: WorkspaceSupervisor,
    actor: ActorHandle,
    forks: usize,
}

/// Close the store before the scratch folder goes, also when a test panics.
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.supervisor.close(&self.db);
    }
}

impl Fixture {
    async fn new() -> Self {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        actor
            .ensure_main_version(WS.into(), 1, Arc::new(NoFaults), token())
            .await
            .unwrap();
        Fixture {
            scratch,
            db,
            supervisor,
            actor,
            forks: 0,
        }
    }

    fn root(&self) -> &Path {
        self.scratch.path()
    }

    fn disk(&self, path: &str) -> PathBuf {
        self.root().join(path)
    }

    fn put(&self, path: &str, bytes: &[u8]) {
        let file = self.disk(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, bytes).unwrap();
    }

    async fn publish(&self, input: WriteText, conditions: WriteConditions) -> Outcome {
        self.actor
            .versioned_text_publish(
                input,
                self.root().into(),
                conditions,
                None,
                Arc::new(()),
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap()
            .materialize_outcome
    }

    async fn capture(&self, path: &str, body: &str) {
        self.put(path, body.as_bytes());
        self.actor
            .capture_ingest(
                CaptureIngest {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    path: path.into(),
                    text: body.into(),
                    metadata_origin: "capture".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                    claim_foreign_head: false,
                },
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap();
    }

    async fn fork(&mut self) -> String {
        self.forks += 1;
        let id = format!("fork-{}", self.forks);
        self.actor
            .create_named_version(
                CreateNamedVersion {
                    workspace_id: WS.into(),
                    new_version_id: id.clone(),
                    name: id.clone(),
                    from_version_id: "main".into(),
                    now_ms: 20,
                    request_id: None,
                },
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap();
        id
    }

    async fn merge(&self, from: &str, path: &str, key: &str) -> MergeTextFileResult {
        let execution = self
            .actor
            .versioned_text_merge(
                MergeTextFileFromVersion {
                    workspace_id: WS.into(),
                    target_version_id: "main".into(),
                    source_version_id: from.into(),
                    path: path.into(),
                    object_id: format!("object-{key}"),
                    moment_id: key.into(),
                    request_id: Some(key.into()),
                    conflict_id: format!("conflict-{key}"),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 30,
                },
                self.root().into(),
                Arc::new(()),
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap();
        if !matches!(execution.merge, MergeTextFileResult::Conflict { .. }) {
            assert_eq!(execution.materialize_outcome, Outcome::Applied);
        }
        execution.merge
    }

    /// Put a head at `path` the way `writer` does, leaving its bytes on disk.
    async fn produce(&mut self, writer: Writer, path: &str) {
        let key = path.replace(['/', '.'], "-");
        let body = format!("{} body", writer.name());
        match writer {
            Writer::Capture => self.capture(path, &body).await,
            Writer::CaptureBinary => {
                self.put(path, BYTES);
                self.actor
                    .capture_ingest_binary(
                        CaptureIngestBinary {
                            workspace_id: WS.into(),
                            version_id: "main".into(),
                            path: path.into(),
                            bytes: BYTES.to_vec(),
                            metadata_origin: "capture".into(),
                            metadata_summary: None,
                            metadata_correlation_id: None,
                            author_json: None,
                            now_ms: 10,
                            request_id: None,
                            claim_foreign_head: false,
                            track_large: false,
                        },
                        LeaseRegistry::new(),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap();
            }
            Writer::Authored => {
                let input = write("main", path, &body, &key, "api");
                let outcome = self.publish(input, create()).await;
                assert_eq!(outcome, Outcome::Applied);
            }
            Writer::AuthoredBinary => {
                let text = write("main", path, "", &key, "api");
                let input = WriteBinary {
                    workspace_id: text.workspace_id,
                    version_id: text.version_id,
                    object_id: text.object_id,
                    path: text.path,
                    bytes: BYTES.to_vec(),
                    moment_id: text.moment_id,
                    metadata_origin: text.metadata_origin,
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: text.request_id,
                };
                let outcome = self
                    .actor
                    .versioned_binary_write_with_conditions(
                        input,
                        self.root().into(),
                        create(),
                        None,
                        Arc::new(()),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap()
                    .materialize_outcome;
                assert_eq!(outcome, Outcome::Applied);
            }
            // The window saved the file, then recorded what it wrote. For a
            // Y.Doc head, `answers` adds the job settlement leaves.
            Writer::LocalFile | Writer::Ydoc => {
                self.put(path, body.as_bytes());
                let origin = writer.name();
                self.actor
                    .versioned_text_write(
                        write("main", path, &body, &key, origin),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap();
            }
            Writer::Merge => {
                let base = write("main", path, "base", &format!("{key}-base"), "api");
                assert_eq!(self.publish(base, create()).await, Outcome::Applied);
                let feature = self.fork().await;
                let incoming = write(&feature, path, &body, &format!("{key}-in"), "api");
                self.actor
                    .versioned_text_write(incoming, Arc::new(NoFaults), token())
                    .await
                    .unwrap();
                let merged = self.merge(&feature, path, &key).await;
                assert!(matches!(merged, MergeTextFileResult::Write { .. }));
            }
            Writer::Resolve => {
                let base = write("main", path, "a\nb", &format!("{key}-base"), "api");
                assert_eq!(self.publish(base, create()).await, Outcome::Applied);
                let feature = self.fork().await;
                let ours = write("main", path, "a\nours", &format!("{key}-ours"), "api");
                let outcome = self.publish(ours, WriteConditions::default()).await;
                assert_eq!(outcome, Outcome::Applied);
                let theirs = write(&feature, path, "a\ntheirs", &format!("{key}-in"), "api");
                self.actor
                    .versioned_text_write(theirs, Arc::new(NoFaults), token())
                    .await
                    .unwrap();
                let MergeTextFileResult::Conflict { conflict, .. } =
                    self.merge(&feature, path, &format!("{key}-merge")).await
                else {
                    panic!("diverged sides must conflict");
                };
                let (_, placed) = self
                    .actor
                    .conflict_resolve_indexed(
                        ResolveTextConflict {
                            workspace_id: WS.into(),
                            conflict_id: conflict.conflict_id,
                            resolution: ResolveConflictKind::ApplyMerged { text: body.clone() },
                            object_id: format!("object-{key}"),
                            write_moment_id: key.clone(),
                            delete_moment_id: format!("{key}-delete"),
                            metadata_origin: "api".into(),
                            metadata_summary: None,
                            metadata_correlation_id: None,
                            author_json: None,
                            now_ms: 40,
                            request_id: Some(key.clone()),
                            conflict_answer_budget_bytes: usize::MAX,
                        },
                        None,
                        LeaseRegistry::new(),
                        self.root().into(),
                        Arc::new(()),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap();
                assert!(placed, "the resolution reaches disk");
            }
            Writer::Rollback => {
                let first = write("main", path, &body, &format!("{key}-first"), "api");
                assert_eq!(self.publish(first, create()).await, Outcome::Applied);
                let undone = format!("{key}-undone");
                let second = write("main", path, "undone", &undone, "api");
                let outcome = self.publish(second, WriteConditions::default()).await;
                assert_eq!(outcome, Outcome::Applied);
                self.actor
                    .versioned_text_rollback(
                        RollbackTextFileMutation {
                            workspace_id: WS.into(),
                            version_id: "main".into(),
                            path: path.into(),
                            mutation_moment_id: undone,
                            request_id: Some(key.clone()),
                            metadata_origin: "api".into(),
                            author_json: None,
                        },
                        self.root().into(),
                        Arc::new(()),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap();
            }
            // The desktop moves the file under a capture hold, then records
            // the rename as a local-file change.
            Writer::Rename => {
                let from = path.replace(".md", ".before.md");
                self.capture(&from, &body).await;
                std::fs::rename(self.disk(&from), self.disk(path)).unwrap();
                self.actor
                    .versioned_text_rename(
                        RenameTextFile {
                            workspace_id: WS.into(),
                            version_id: "main".into(),
                            from_path: from,
                            to_path: path.into(),
                            moment_id: key.clone(),
                            request_id: Some(key.clone()),
                            metadata_origin: "local-file".into(),
                            metadata_summary: None,
                            metadata_correlation_id: None,
                            author_json: None,
                            now_ms: 30,
                        },
                        self.root().into(),
                        Arc::new(()),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap();
            }
            Writer::Duplicate => {
                let from = path.replace(".md", ".source.md");
                self.capture(&from, &body).await;
                let operation = self
                    .actor
                    .duplicate_file(
                        DuplicateFile {
                            workspace_id: WS.into(),
                            version_id: "main".into(),
                            from_path: from,
                            to_path: path.into(),
                            operation_id: format!("dohc-operation:{key}"),
                            author_json: None,
                            now_ms: 30,
                        },
                        self.root().into(),
                        Arc::new(NoFaults),
                    )
                    .await
                    .unwrap();
                let placed = self
                    .actor
                    .history_undo_place(
                        WS.into(),
                        HistoryUndoResult {
                            operation_id: operation.operation_id.clone(),
                            version_id: operation.version_id,
                            moments: operation.moments,
                            compensation_operation_id: operation.operation_id,
                            deduped: false,
                            materialized: false,
                            not_restored: vec![],
                        },
                        self.root().into(),
                        Arc::new(()),
                        40,
                        |_| {},
                    )
                    .await;
                assert!(placed.materialized, "the duplicate reaches disk");
            }
            Writer::Switch => unreachable!("see Fixture::switched"),
            // Sync stores a received head with origin `sync`, then projects it
            // as the relay page projection does.
            Writer::Sync => {
                self.actor
                    .versioned_text_write(
                        write("main", path, &body, &key, "sync"),
                        Arc::new(NoFaults),
                        token(),
                    )
                    .await
                    .unwrap();
                self.actor
                    .materialize_relay_page(
                        WS.into(),
                        self.root().into(),
                        vec![MomentMaterializationChange {
                            version_id: "main".into(),
                            path: path.into(),
                            operation: "write",
                            content_kind: "text",
                        }],
                        Arc::new(()),
                        30,
                        token(),
                    )
                    .await
                    .unwrap();
            }
        }
        let expected = if writer.binary() {
            BYTES.to_vec()
        } else {
            body.into_bytes()
        };
        assert_eq!(
            std::fs::read(self.disk(path)).unwrap(),
            expected,
            "{writer:?} leaves its bytes at {path}"
        );
    }

    /// Put a head at each path in a new version, then switch to it so the
    /// switch places those heads. Returns the version.
    async fn switched(&mut self, paths: &[String]) -> String {
        for path in paths {
            let key = path.replace(['/', '.'], "-");
            let base = write("main", path, "main body", &format!("{key}-base"), "api");
            assert_eq!(self.publish(base, create()).await, Outcome::Applied);
        }
        let version = self.fork().await;
        for path in paths {
            let key = path.replace(['/', '.'], "-");
            // A switch job's generation is this timestamp. Keep it far from
            // any moment order, as a real clock is.
            let mut input = write(&version, path, "switch body", &key, "api");
            input.now_ms = 1_000_000;
            self.actor
                .versioned_text_write(input, Arc::new(NoFaults), token())
                .await
                .unwrap();
        }
        self.actor
            .set_active_version(
                ActiveVersionSwitch {
                    workspace_id: WS.into(),
                    version_id: version.clone(),
                    root_dir: self.root().into(),
                    self_writes: Arc::new(()),
                    now_ms: 50,
                },
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap()
            .complete()
            .expect("every file switched");
        for path in paths {
            assert_eq!(std::fs::read(self.disk(path)).unwrap(), b"switch body");
        }
        version
    }

    /// Write `bytes` at `path` as moment "first" of "object-first", as text or
    /// binary, and put them on disk.
    async fn publish_bytes(&self, path: &str, bytes: &[u8], binary: bool) -> Outcome {
        let body = std::str::from_utf8(bytes).unwrap_or("");
        let text = write("main", path, body, "first", "api");
        if !binary {
            return self.publish(text, create()).await;
        }
        let input = WriteBinary {
            workspace_id: text.workspace_id,
            version_id: text.version_id,
            object_id: text.object_id,
            path: text.path,
            bytes: bytes.to_vec(),
            moment_id: text.moment_id,
            metadata_origin: text.metadata_origin,
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 10,
            request_id: text.request_id,
        };
        self.actor
            .versioned_binary_write_with_conditions(
                input,
                self.root().into(),
                create(),
                None,
                Arc::new(()),
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap()
            .materialize_outcome
    }

    /// Restore "object-first" at `path` to `old`, the bytes it held before
    /// `moment`, over `current` on disk, as History's restore does.
    async fn restore_before(
        &self,
        path: &str,
        moment: &str,
        old: &[u8],
        current: &[u8],
        binary: bool,
    ) -> Outcome {
        let body = std::str::from_utf8(old).unwrap_or("");
        let text = WriteText {
            object_id: "object-first".into(),
            ..write("main", path, body, "restore", "restore")
        };
        let conditions = WriteConditions {
            expected_sha256: Some(sha(current)),
            ..WriteConditions::default()
        };
        let (root, before) = (self.root().to_path_buf(), Some(moment.to_owned()));
        if !binary {
            let restored = self.actor.versioned_text_publish(
                text,
                root,
                conditions,
                before,
                Arc::new(()),
                Arc::new(NoFaults),
                token(),
            );
            return restored.await.unwrap().materialize_outcome;
        }
        let input = WriteBinary {
            workspace_id: text.workspace_id,
            version_id: text.version_id,
            object_id: text.object_id,
            path: text.path,
            bytes: old.to_vec(),
            moment_id: text.moment_id,
            metadata_origin: text.metadata_origin,
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 10,
            request_id: text.request_id,
        };
        let restored = self.actor.versioned_binary_write_with_conditions(
            input,
            root,
            conditions,
            before,
            Arc::new(()),
            Arc::new(NoFaults),
            token(),
        );
        restored.await.unwrap().materialize_outcome
    }

    /// "first" of "object-first" at `path`, edited outside dohc, and a synced
    /// version that found the edit and went beside the file.
    async fn conflicted_sync(&self, path: &str) {
        let placed = write("main", path, "first", "first", "api");
        assert_eq!(self.publish(placed, create()).await, Outcome::Applied);
        self.put(path, b"edited outside");
        let synced = WriteText {
            object_id: "object-first".into(),
            ..write("main", path, "synced", "synced", "sync")
        };
        self.actor
            .versioned_text_write(synced, Arc::new(NoFaults), token())
            .await
            .unwrap();
        let placed = self
            .actor
            .materialize_relay_page(
                WS.into(),
                self.root().into(),
                vec![MomentMaterializationChange {
                    version_id: "main".into(),
                    path: path.into(),
                    operation: "write",
                    content_kind: "text",
                }],
                Arc::new(()),
                30,
                token(),
            )
            .await;
        assert!(
            matches!(
                placed,
                Err(RuntimeError::ActiveVersionMaterializationIncomplete { failed_jobs: 1 })
            ),
            "{placed:?}"
        );
        assert_eq!(std::fs::read(self.disk(path)).unwrap(), b"edited outside");
    }

    /// Record that `path` is gone, as capture does for a file it found deleted
    /// after it last saw `seen` there, on a thread of its own, as capture's
    /// blocking API needs.
    fn record_deletion(&self, path: &str, seen: &str) {
        let (actor, root, input, seen) = (
            self.actor.clone(),
            self.root().to_path_buf(),
            retire("main", path, true),
            sha(seen),
        );
        std::thread::spawn(move || {
            actor.capture_retire_materialized_blocking_guarded(
                input,
                root,
                true,
                Some(seen),
                Arc::new(()),
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                Arc::new(dohc_engine_testkit::capture::ExistingRootGuard),
            )
        })
        .join()
        .unwrap()
        .unwrap();
    }

    /// Hold `path` as capture does for a file it cannot take in, or release it,
    /// with the workspace closed meanwhile.
    fn hold(&mut self, path: &str, observed: &str, held: bool) {
        use dohc_engine_storage::capture_file_holds::{self, CaptureFileHold};
        self.supervisor.close(&self.db).unwrap();
        let mut store = EngineStore::open(&self.db, 40).unwrap();
        let hold = CaptureFileHold {
            workspace_id: WS.into(),
            source_version_id: "main".into(),
            object_id: format!("object-{path}"),
            path: path.into(),
            observed_sha256: sha(observed),
            observed_size: observed.len() as u64,
            reason: capture_file_holds::NOT_REPRESENTABLE.into(),
            observed_at_ms: 40,
            attempt_count: 1,
            retry_requested: false,
        };
        store
            .write_with(&NoFaults, |tx| match held {
                true => capture_file_holds::record_in(tx, &hold),
                false => capture_file_holds::clear_in(tx, WS, path),
            })
            .unwrap();
        drop(store);
        self.actor = self.supervisor.open(&self.db, 40).unwrap().actor;
    }

    async fn seeded(&self) -> Vec<(String, String)> {
        self.actor
            .capture_manifest_seed(WS.into(), "main".into())
            .await
            .unwrap()
            .into_iter()
            .map(|entry| (entry.path, entry.sha256))
            .collect()
    }

    async fn moments(&self) -> usize {
        self.actor
            .list_moments(dohc_engine_domain::ListMomentsQuery {
                workspace_id: WS.into(),
                version_id: None,
                object_id: None,
                limit: 1000,
                before_moment_order: None,
            })
            .await
            .unwrap()
            .moments
            .len()
    }
}

fn create() -> WriteConditions {
    WriteConditions {
        create_only: true,
        expected_sha256: None,
        path_clear_since: None,
    }
}

fn sha(bytes: impl AsRef<[u8]>) -> String {
    hex_sha256(bytes.as_ref())
}

fn seeded_with(seed: &[(String, String)], path: &str, body: &str) -> bool {
    seed.iter().any(|(p, s)| p == path && *s == sha(body))
}

/// A renamed file stays in capture's startup list, so an edit or delete made
/// while dohc is closed reaches History.
#[tokio::test]
async fn renamed_file_stays_in_capture_startup_list() {
    let mut fixture = Fixture::new().await;
    fixture.produce(Writer::Rename, "notes/b.md").await;
    let seed = fixture.seeded().await;
    assert!(
        seeded_with(&seed, "notes/b.md", "rename body"),
        "renamed file is missing from capture's startup list: {seed:?}"
    );
}

/// A rename recorded before the file moves, or while the disk still spells the
/// path another way, claims nothing: capture lists the file only once dohc has
/// seen its bytes at exactly that path.
#[tokio::test]
async fn rename_lists_only_a_file_already_at_its_new_path() {
    let fixture = Fixture::new().await;
    fixture.capture("first.md", "first body").await;
    fixture.capture("Second.md", "second body").await;
    for (from, to) in [("first.md", "moved.md"), ("Second.md", "second.md")] {
        fixture
            .actor
            .versioned_text_rename(
                RenameTextFile {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    from_path: from.into(),
                    to_path: to.into(),
                    moment_id: format!("rename-{to}"),
                    request_id: Some(format!("rename-{to}")),
                    metadata_origin: "local-file".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 30,
                },
                fixture.root().into(),
                Arc::new(()),
                Arc::new(NoFaults),
                token(),
            )
            .await
            .unwrap();
    }
    let seed = fixture.seeded().await;
    assert!(
        !seed
            .iter()
            .any(|(path, _)| path == "moved.md" || path == "second.md"),
        "a rename the disk has not made is listed: {seed:?}"
    );
}

/// A text merge or conflict resolution dohc wrote to disk stays in capture's
/// startup list.
#[tokio::test]
async fn merged_and_resolved_files_stay_in_capture_startup_list() {
    let mut fixture = Fixture::new().await;
    fixture.produce(Writer::Merge, "merged.md").await;
    fixture.produce(Writer::Resolve, "resolved.md").await;
    let seed = fixture.seeded().await;
    assert!(
        seeded_with(&seed, "merged.md", "merge body"),
        "merged file is missing from capture's startup list: {seed:?}"
    );
    assert!(
        seeded_with(&seed, "resolved.md", "resolve body"),
        "resolved file is missing from capture's startup list: {seed:?}"
    );
}

/// A synced page whose file waits behind a capture hold is not listed with the
/// synced bytes: dohc records only bytes it finds at the path, and a hold means
/// they may still move.
#[tokio::test]
async fn synced_file_behind_a_hold_stays_off_the_startup_list() {
    let mut fixture = Fixture::new().await;
    let page = || {
        vec![MomentMaterializationChange {
            version_id: "main".into(),
            path: "held.md".into(),
            operation: "write",
            content_kind: "text",
        }]
    };
    for (body, moment, held) in [
        ("first body", "first", false),
        ("sync body", "second", true),
    ] {
        if held {
            fixture.put("held.md", b"local body");
            fixture.hold("held.md", "local body", true);
        }
        let input = WriteText {
            object_id: "object-held.md".into(),
            ..write("main", "held.md", body, moment, "sync")
        };
        let actor = &fixture.actor;
        actor
            .versioned_text_write(input, Arc::new(NoFaults), token())
            .await
            .unwrap();
        let root = fixture.root().into();
        actor
            .materialize_relay_page(WS.into(), root, page(), Arc::new(()), 30, token())
            .await
            .unwrap();
    }
    fixture.hold("held.md", "local body", false);
    let seed = fixture.seeded().await;
    assert!(
        !seeded_with(&seed, "held.md", "sync body"),
        "a synced file behind a hold is listed: {seed:?}"
    );
}

/// A synced page for a version not on disk records nothing at its paths, even
/// where the version on disk holds a head there.
#[tokio::test]
async fn synced_page_for_another_version_records_nothing() {
    let fixture = Fixture::new().await;
    let input = write("main", "other.md", "sync body", "main-sync", "sync");
    let actor = &fixture.actor;
    actor
        .versioned_text_write(input, Arc::new(NoFaults), token())
        .await
        .unwrap();
    fixture.put("other.md", b"sync body");
    let page = vec![MomentMaterializationChange {
        version_id: "draft".into(),
        path: "other.md".into(),
        operation: "write",
        content_kind: "text",
    }];
    let root = fixture.root().into();
    actor
        .materialize_relay_page(WS.into(), root, page, Arc::new(()), 30, token())
        .await
        .unwrap();
    let seed = fixture.seeded().await;
    assert!(
        !seeded_with(&seed, "other.md", "sync body"),
        "a page for another version is recorded: {seed:?}"
    );
}

/// A file received by sync and written to disk is in capture's startup list.
#[tokio::test]
async fn synced_file_stays_in_capture_startup_list() {
    let mut fixture = Fixture::new().await;
    fixture.produce(Writer::Sync, "synced.md").await;
    let seed = fixture.seeded().await;
    assert!(
        seeded_with(&seed, "synced.md", "sync body"),
        "synced file is missing from capture's startup list: {seed:?}"
    );
}

/// A file received by sync but not yet written to disk stays in History: it is
/// missing because dohc hasn't written it, not because someone deleted it.
/// Capture doesn't list it at startup, and records no deletion if it finds the
/// path empty after seeing an earlier file there.
#[tokio::test]
async fn synced_file_not_yet_written_stays_in_history() {
    let fixture = Fixture::new().await;
    let input = write("main", "received.md", "sync body", "received", "sync");
    fixture
        .actor
        .versioned_text_write(input, Arc::new(NoFaults), token())
        .await
        .unwrap();
    assert!(!fixture.disk("received.md").exists());
    let seed = fixture.seeded().await;
    assert!(
        !seed.iter().any(|(path, _)| path == "received.md"),
        "a file dohc has not written is listed as on disk: {seed:?}"
    );

    let history = history_at(&fixture, "received.md").await;
    fixture.record_deletion("received.md", "earlier body");
    assert_eq!(history_at(&fixture, "received.md").await, history);

    // It is still there to write.
    let page = vec![MomentMaterializationChange {
        version_id: "main".into(),
        path: "received.md".into(),
        operation: "write",
        content_kind: "text",
    }];
    let root = fixture.root().into();
    fixture
        .actor
        .materialize_relay_page(WS.into(), root, page, Arc::new(()), 30, token())
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(fixture.disk("received.md")).unwrap(),
        b"sync body"
    );
}

/// Every file of a synced page with more files than it reads at once is in
/// capture's startup list.
#[tokio::test]
async fn every_file_of_a_large_synced_page_stays_in_capture_startup_list() {
    let fixture = Fixture::new().await;
    let files: Vec<(String, String)> = (0..20)
        .map(|index| {
            (
                format!("synced/{index:02}.md"),
                format!("sync body {index}"),
            )
        })
        .collect();
    let mut page = Vec::new();
    for (path, body) in &files {
        let input = write("main", path, body, &path.replace(['/', '.'], "-"), "sync");
        fixture
            .actor
            .versioned_text_write(input, Arc::new(NoFaults), token())
            .await
            .unwrap();
        page.push(MomentMaterializationChange {
            version_id: "main".into(),
            path: path.clone(),
            operation: "write",
            content_kind: "text",
        });
    }
    let root = fixture.root().into();
    fixture
        .actor
        .materialize_relay_page(WS.into(), root, page, Arc::new(()), 30, token())
        .await
        .unwrap();
    let seed = fixture.seeded().await;
    for (path, body) in &files {
        assert!(
            seeded_with(&seed, path, body),
            "{path} is missing from capture's startup list: {seed:?}"
        );
    }
}

/// When History has not taken in the file on disk, an agent write that names
/// the disk's hash either lands, or leaves History unchanged and nothing beside
/// the file.
#[tokio::test]
async fn agent_write_lands_or_leaves_history_unchanged() {
    let fixture = Fixture::new().await;
    let placed = write("main", "plan.md", "first", "first", "api");
    assert_eq!(fixture.publish(placed, create()).await, Outcome::Applied);
    fixture.put("plan.md", b"edited outside");
    let siblings = || {
        std::fs::read_dir(fixture.root())
            .unwrap()
            .filter(|entry| {
                let name = entry.as_ref().unwrap().file_name();
                name.to_string_lossy().starts_with("plan.md")
            })
            .count()
    };
    let (moments, files) = (fixture.moments().await, siblings());

    let agent = WriteText {
        author_json: Some(r#"[{"kind":"agent","agentId":"agent","onBehalfOf":"local"}]"#.into()),
        ..write("main", "plan.md", "agent text", "agent", "api")
    };
    let conditions = WriteConditions {
        expected_sha256: Some(sha("edited outside")),
        ..WriteConditions::default()
    };
    let landed = match fixture
        .actor
        .versioned_text_publish(
            agent,
            fixture.root().into(),
            conditions,
            None,
            Arc::new(()),
            Arc::new(NoFaults),
            token(),
        )
        .await
    {
        Ok(result) => result.materialize_outcome == Outcome::Applied,
        Err(_) => false,
    };
    if landed {
        assert_eq!(
            std::fs::read(fixture.disk("plan.md")).unwrap(),
            b"agent text"
        );
    } else {
        assert_eq!(
            (fixture.moments().await, siblings()),
            (moments, files),
            "refused agent write changed History or left a file beside plan.md"
        );
    }
}

/// A write to a version that is not on disk takes nothing from the disk, even
/// when it names the file's current hash.
#[tokio::test]
async fn agent_write_to_another_version_takes_nothing_from_disk() {
    let mut fixture = Fixture::new().await;
    let placed = write("main", "plan.md", "first", "first", "api");
    assert_eq!(fixture.publish(placed, create()).await, Outcome::Applied);
    let feature = fixture.fork().await;
    fixture.put("plan.md", b"edited outside");
    let moments = fixture.moments().await;
    let conditions = WriteConditions {
        expected_sha256: Some(sha("edited outside")),
        ..WriteConditions::default()
    };
    let refused = fixture
        .actor
        .versioned_text_publish(
            write(&feature, "plan.md", "agent text", "agent", "api"),
            fixture.root().into(),
            conditions,
            None,
            Arc::new(()),
            Arc::new(NoFaults),
            token(),
        )
        .await;
    assert!(
        refused.is_err(),
        "a version not on disk publishes: {refused:?}"
    );
    assert_eq!(fixture.moments().await, moments, "History changed");
}

/// An agent's write of "agent text" over `object` at `path`.
async fn agent_write(
    fixture: &Fixture,
    path: &str,
    object: &str,
    key: &str,
    conditions: WriteConditions,
) -> Result<Outcome, RuntimeError> {
    let agent = WriteText {
        object_id: object.into(),
        author_json: Some(r#"[{"kind":"agent","agentId":"agent","onBehalfOf":"local"}]"#.into()),
        ..write("main", path, "agent text", key, "api")
    };
    fixture
        .actor
        .versioned_text_publish(
            agent,
            fixture.root().into(),
            conditions,
            None,
            Arc::new(()),
            Arc::new(NoFaults),
            token(),
        )
        .await
        .map(|result| result.materialize_outcome)
}

/// The hash a refusal tells the agent to name when it writes again, if the
/// refusal says to write again with the file's current hash.
fn told_to_write_again(result: &Result<Outcome, RuntimeError>) -> Option<Option<String>> {
    match result {
        Err(RuntimeError::Domain(DomainError::HistoryBehindDisk {
            current_sha256,
            reason: DiskNotTakenIn::NameTheHash,
        })) => Some(current_sha256.clone()),
        _ => None,
    }
}

/// Why a refused write says History has not taken in the file.
fn not_taken_in(result: &Result<Outcome, RuntimeError>) -> Option<DiskNotTakenIn> {
    match result {
        Err(RuntimeError::Domain(DomainError::HistoryBehindDisk { reason, .. })) => Some(*reason),
        _ => None,
    }
}

/// An agent does what a refusal says: write again naming the file's current
/// hash. Panics when the refusal cannot be followed or repeats itself.
async fn follow_refusal(
    fixture: &Fixture,
    path: &str,
    object: &str,
) -> Result<Outcome, RuntimeError> {
    let first = agent_write(fixture, path, object, "agent-1", WriteConditions::default()).await;
    let Some(hash) = told_to_write_again(&first) else {
        return first;
    };
    let Some(hash) = hash else {
        panic!("told to write again with the current hash of {path}, which has none: {first:?}");
    };
    let conditions = WriteConditions {
        expected_sha256: Some(hash),
        ..WriteConditions::default()
    };
    let second = agent_write(fixture, path, object, "agent-2", conditions).await;
    assert!(
        told_to_write_again(&second).is_none(),
        "wrote again with the current hash of {path} as told, and was told the same: {second:?}"
    );
    second
}

/// The instruction works for a file History tracks that changed outside dohc.
#[tokio::test]
async fn agent_told_to_write_again_lands_over_an_outside_edit() {
    let fixture = Fixture::new().await;
    let placed = write("main", "plan.md", "first", "first", "api");
    assert_eq!(fixture.publish(placed, create()).await, Outcome::Applied);
    fixture.put("plan.md", b"edited outside");
    let outcome = follow_refusal(&fixture, "plan.md", "object-first").await;
    assert!(matches!(outcome, Ok(Outcome::Applied)), "{outcome:?}");
}

/// A file capture holds because it cannot read its Markdown.
#[tokio::test]
async fn agent_told_to_write_again_over_a_held_file() {
    let mut fixture = Fixture::new().await;
    let placed = WriteText {
        object_id: "object-plan.md".into(),
        ..write("main", "plan.md", "first", "first", "api")
    };
    assert_eq!(fixture.publish(placed, create()).await, Outcome::Applied);
    fixture.put("plan.md", b"edited outside");
    fixture.hold("plan.md", "edited outside", true);
    let outcome = follow_refusal(&fixture, "plan.md", "object-plan.md").await;
    assert_eq!(
        not_taken_in(&outcome),
        Some(DiskNotTakenIn::Held),
        "{outcome:?}"
    );
}

/// A synced version that found an outside edit at its path and went beside it.
#[tokio::test]
async fn agent_told_to_write_again_over_a_conflicted_sync() {
    let fixture = Fixture::new().await;
    fixture.conflicted_sync("plan.md").await;
    let outcome = follow_refusal(&fixture, "plan.md", "object-first").await;
    assert_eq!(
        not_taken_in(&outcome),
        Some(DiskNotTakenIn::Conflict),
        "{outcome:?}"
    );
}

const AGENT: &str = r#"[{"kind":"agent","agentId":"agent","onBehalfOf":"local"}]"#;

/// An agent's write of `bytes` at `path`, as text or binary, as the desktop
/// sends it: a fresh object id and no expected hash.
async fn agent_put(
    fixture: &Fixture,
    path: &str,
    bytes: &[u8],
    key: &str,
    binary: bool,
) -> Outcome {
    let body = std::str::from_utf8(bytes).unwrap_or("");
    let text = WriteText {
        object_id: format!("object-{key}"),
        author_json: Some(AGENT.into()),
        ..write("main", path, body, key, "api")
    };
    let (root, conditions) = (fixture.root().to_path_buf(), WriteConditions::default());
    if !binary {
        let published = fixture.actor.versioned_text_publish(
            text,
            root,
            conditions,
            None,
            Arc::new(()),
            Arc::new(NoFaults),
            token(),
        );
        return published.await.unwrap().materialize_outcome;
    }
    let input = WriteBinary {
        workspace_id: text.workspace_id,
        version_id: text.version_id,
        object_id: text.object_id,
        path: text.path,
        bytes: bytes.to_vec(),
        moment_id: text.moment_id,
        metadata_origin: text.metadata_origin,
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: text.author_json,
        now_ms: 10,
        request_id: text.request_id,
    };
    let published = fixture.actor.versioned_binary_write_with_conditions(
        input,
        root,
        conditions,
        None,
        Arc::new(()),
        Arc::new(NoFaults),
        token(),
    );
    published.await.unwrap().materialize_outcome
}

/// History at `path`, oldest first: moment, object, operation and author.
async fn history_at(
    fixture: &Fixture,
    path: &str,
) -> Vec<(String, String, String, Option<String>)> {
    let mut moments = fixture
        .actor
        .list_moments(dohc_engine_domain::ListMomentsQuery {
            workspace_id: WS.into(),
            version_id: None,
            object_id: None,
            limit: 1000,
            before_moment_order: None,
        })
        .await
        .unwrap()
        .moments;
    moments.retain(|moment| moment.path == path);
    moments.sort_by_key(|moment| moment.moment_order);
    moments
        .into_iter()
        .map(|moment| {
            let operation = format!("{:?}", moment.operation);
            (
                moment.moment_id,
                moment.object_id,
                operation,
                moment.author_json,
            )
        })
        .collect()
}

/// A file History holds, deleted outside dohc before capture recorded that.
/// The agent's write of `body` puts it back as the next version of the same
/// file, and restoring the old version still works.
async fn agent_write_puts_back_a_deleted_file(body: &[u8], binary: bool) {
    let fixture = Fixture::new().await;
    let path = if binary { "asset.bin" } else { "plan.txt" };
    let old: &[u8] = if binary { BYTES } else { b"first" };
    assert_eq!(
        fixture.publish_bytes(path, old, binary).await,
        Outcome::Applied
    );
    std::fs::remove_file(fixture.disk(path)).unwrap();

    let outcome = agent_put(&fixture, path, body, "agent", binary).await;
    assert_eq!(outcome, Outcome::Applied);
    assert_eq!(
        std::fs::read(fixture.disk(path)).ok().as_deref(),
        Some(body)
    );
    let object = || "object-first".to_owned();
    assert_eq!(
        history_at(&fixture, path).await,
        [
            ("first".into(), object(), "Write".into(), None),
            ("agent".into(), object(), "Write".into(), Some(AGENT.into())),
        ],
    );

    // History's restore writes nothing when the bytes already match.
    if body != old {
        let restored = fixture
            .restore_before(path, "agent", old, body, binary)
            .await;
        assert_eq!(restored, Outcome::Applied);
        assert_eq!(std::fs::read(fixture.disk(path)).unwrap(), old);
    }
}

#[tokio::test]
async fn agent_write_puts_back_a_deleted_text_file() {
    agent_write_puts_back_a_deleted_file(b"agent text", false).await;
}

#[tokio::test]
async fn agent_write_puts_back_a_deleted_text_file_as_it_was() {
    agent_write_puts_back_a_deleted_file(b"first", false).await;
}

#[tokio::test]
async fn agent_write_puts_back_a_deleted_binary_file() {
    agent_write_puts_back_a_deleted_file(&[1, 255, 0], true).await;
}

#[tokio::test]
async fn agent_write_puts_back_a_deleted_binary_file_as_it_was() {
    agent_write_puts_back_a_deleted_file(BYTES, true).await;
}

/// A missing file whose last bytes capture held: the write waits for capture
/// to record the deletion, and lands once it has.
#[tokio::test]
async fn agent_write_over_a_missing_held_file_waits_for_the_deletion() {
    let mut fixture = Fixture::new().await;
    let placed = WriteText {
        object_id: "object-plan.md".into(),
        ..write("main", "plan.md", "first", "first", "api")
    };
    assert_eq!(fixture.publish(placed, create()).await, Outcome::Applied);
    fixture.put("plan.md", b"edited outside");
    fixture.hold("plan.md", "edited outside", true);
    std::fs::remove_file(fixture.disk("plan.md")).unwrap();
    let moments = fixture.moments().await;
    let refused = agent_write(
        &fixture,
        "plan.md",
        "object-agent",
        "agent-1",
        Default::default(),
    );
    let refused = refused.await;
    assert_eq!(
        not_taken_in(&refused),
        Some(DiskNotTakenIn::Missing),
        "{refused:?}"
    );
    assert_eq!(fixture.moments().await, moments, "History changed");
    assert!(!fixture.disk("plan.md").exists());

    fixture.record_deletion("plan.md", "edited outside");
    let landed = agent_write(
        &fixture,
        "plan.md",
        "object-agent",
        "agent-2",
        Default::default(),
    );
    assert!(matches!(landed.await, Ok(Outcome::Applied)));
    assert_eq!(
        std::fs::read(fixture.disk("plan.md")).unwrap(),
        b"agent text"
    );
    let history = history_at(&fixture, "plan.md").await;
    let last: Vec<_> = history[history.len() - 2..]
        .iter()
        .map(|(_, object, operation, author)| (object.as_str(), operation.as_str(), author.clone()))
        .collect();
    assert_eq!(
        last,
        [
            ("object-plan.md", "Delete", None),
            ("object-agent", "Write", Some(AGENT.into()))
        ],
        "{history:?}"
    );
}

/// A missing file a sync left in conflict: the synced version never reached
/// disk, so capture records no deletion over it, and writing again does not
/// help.
#[tokio::test]
async fn agent_write_over_a_missing_conflicted_sync_is_refused() {
    let fixture = Fixture::new().await;
    fixture.conflicted_sync("plan.md").await;
    std::fs::remove_file(fixture.disk("plan.md")).unwrap();
    let moments = fixture.moments().await;
    for (key, record_deletion) in [("agent-1", false), ("agent-2", true)] {
        if record_deletion {
            fixture.record_deletion("plan.md", "edited outside");
        }
        let refused = agent_write(&fixture, "plan.md", "object-agent", key, Default::default());
        let refused = refused.await;
        assert_eq!(
            not_taken_in(&refused),
            Some(DiskNotTakenIn::Conflict),
            "{refused:?}"
        );
        assert_eq!(fixture.moments().await, moments, "History changed");
        assert!(!fixture.disk("plan.md").exists());
    }
}

/// A sync conflict a later version moved past no longer stops a put-back:
/// capture took in the outside edit, so History holds the file's last bytes.
#[tokio::test]
async fn agent_write_puts_back_a_file_capture_took_in_after_a_conflicted_sync() {
    let fixture = Fixture::new().await;
    fixture.conflicted_sync("plan.md").await;
    let taken_in = CaptureIngest {
        workspace_id: WS.into(),
        version_id: "main".into(),
        path: "plan.md".into(),
        text: "edited outside".into(),
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 40,
        request_id: None,
        claim_foreign_head: true,
    };
    let taken_in =
        fixture
            .actor
            .capture_ingest(taken_in, LeaseRegistry::new(), Arc::new(NoFaults), token());
    taken_in.await.unwrap();
    std::fs::remove_file(fixture.disk("plan.md")).unwrap();

    let landed = agent_write(
        &fixture,
        "plan.md",
        "object-agent",
        "agent",
        Default::default(),
    );
    let landed = landed.await;
    assert!(matches!(landed, Ok(Outcome::Applied)), "{landed:?}");
    assert_eq!(
        std::fs::read(fixture.disk("plan.md")).unwrap(),
        b"agent text"
    );
}

/// A file edited outside dohc past the size History takes in.
#[tokio::test]
async fn agent_told_to_write_again_over_a_file_too_big_for_history() {
    let fixture = Fixture::new().await;
    let placed = write("main", "plan.md", "first", "first", "api");
    assert_eq!(fixture.publish(placed, create()).await, Outcome::Applied);
    fixture.put(
        "plan.md",
        &vec![b'a'; dohc_engine_domain::MAX_TEXT_BYTES + 1],
    );
    let outcome = follow_refusal(&fixture, "plan.md", "object-first").await;
    assert_eq!(
        not_taken_in(&outcome),
        Some(DiskNotTakenIn::TooBig),
        "{outcome:?}"
    );
}

/// A file History has never taken in.
#[tokio::test]
async fn agent_told_to_write_again_over_a_file_history_never_tracked() {
    let fixture = Fixture::new().await;
    fixture.put("plan.md", b"made outside");
    let outcome = follow_refusal(&fixture, "plan.md", "object-agent").await;
    assert_eq!(
        not_taken_in(&outcome),
        Some(DiskNotTakenIn::Untracked),
        "{outcome:?}"
    );
}

/// The jobs at a head's path when the probes run.
#[derive(Clone, Copy, Debug)]
enum State {
    AsWritten,
    OwnPending,
    OwnConflict,
    OwnCancelled,
    NewerComplete,
    NewerPending,
}

impl State {
    const ALL: [State; 6] = [
        State::AsWritten,
        State::OwnPending,
        State::OwnConflict,
        State::OwnCancelled,
        State::NewerComplete,
        State::NewerPending,
    ];

    fn name(self) -> &'static str {
        match self {
            State::AsWritten => "as-written",
            State::OwnPending => "own-pending",
            State::OwnConflict => "own-conflict",
            State::OwnCancelled => "own-cancelled",
            State::NewerComplete => "newer-complete",
            State::NewerPending => "newer-pending",
        }
    }
}

enum Probe {
    Answer(char),
    Storage(StorageError),
}

impl From<StorageError> for Probe {
    fn from(error: StorageError) -> Self {
        Probe::Storage(error)
    }
}

/// Run `f` in a transaction that always rolls back, so probes never interfere.
/// `Y` means the head counts as capture's, `.` that it does not.
fn probe(
    store: &mut EngineStore,
    f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<char, DomainError>,
) -> char {
    let outcome = store.write_with(&NoFaults, |tx| {
        let answer = match f(tx) {
            Ok(answer) => answer,
            Err(DomainError::CaptureNotOwned) => '.',
            Err(error) => panic!("probe failed: {error:?}"),
        };
        Err::<(), _>(Probe::Answer(answer))
    });
    match outcome {
        Err(Probe::Answer(answer)) => answer,
        Err(Probe::Storage(error)) => panic!("probe failed: {error:?}"),
        Ok(_) => unreachable!("probes always roll back"),
    }
}

fn retire(version: &str, path: &str, allow_ydoc_origin: bool) -> CaptureRetire {
    CaptureRetire {
        workspace_id: WS.into(),
        version_id: version.into(),
        path: path.into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms: 50,
        request_id: None,
        only_if_text_head: false,
        only_if_capture_origin: true,
        allow_ydoc_origin,
    }
}

fn owned(retired: bool) -> char {
    if retired { 'Y' } else { '.' }
}

/// The head at `path`: its content hash and its latest moment's order.
fn head(conn: &rusqlite::Connection, version: &str, path: &str) -> (String, i64) {
    conn.query_row(
        "SELECT CASE COALESCE(s.content_kind, 'text') WHEN 'binary' THEN s.binary_sha256 \
           ELSE s.blob_sha256 END, m.moment_order \
         FROM path_aliases a JOIN snapshots s USING (workspace_id, version_id, object_id) \
         JOIN moments m ON m.workspace_id = s.workspace_id AND m.moment_id = s.latest_moment_id \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
        rusqlite::params![WS, version, path],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap()
}

/// Leave the job a Y.Doc settlement leaves: `ydoc-mat_<moment>`, numbered with
/// the head's moment order, finished.
fn settled(conn: &rusqlite::Connection, version: &str, path: &str) {
    let (content, order) = head(conn, version, path);
    let moment: String = conn
        .query_row(
            "SELECT s.latest_moment_id FROM path_aliases a \
             JOIN snapshots s USING (workspace_id, version_id, object_id) \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
            rusqlite::params![WS, version, path],
            |row| row.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
           preimage_present, preimage_sha256, target_generation, status, created_at_ms, \
           completed_at_ms, operation, workspace_id) \
         VALUES (?1, ?2, ?3, 0, NULL, ?4, 'complete', 10, 10, 'write', ?5)",
        rusqlite::params![format!("ydoc-mat_{moment}"), path, content, order, WS],
    )
    .unwrap();
}

/// Put the jobs at `path` into `state`. False when the writer left no job of
/// its own to change.
fn apply(conn: &rusqlite::Connection, version: &str, path: &str, state: State) -> bool {
    let (content, order) = head(conn, version, path);
    let own = |status: &str| {
        conn.execute(
            "UPDATE materialization_jobs SET status = ?1 \
             WHERE workspace_id = ?2 AND target_path = ?3 AND target_generation = ?4",
            rusqlite::params![status, WS, path, order],
        )
        .unwrap()
            > 0
    };
    let newer = |status: &str| {
        conn.execute(
            "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
               preimage_present, preimage_sha256, target_generation, status, created_at_ms, \
               completed_at_ms, operation, workspace_id) \
             VALUES (?1, ?2, ?3, 1, ?3, ?4, ?5, 60, 60, 'write', ?6)",
            rusqlite::params![
                format!("newer_{path}"),
                path,
                content,
                order + 1000,
                status,
                WS
            ],
        )
        .unwrap();
        true
    };
    match state {
        State::AsWritten => true,
        State::OwnPending => own("pending"),
        State::OwnConflict => own("conflict"),
        State::OwnCancelled => own("cancelled"),
        State::NewerComplete => newer("complete"),
        State::NewerPending => newer("pending"),
    }
}

/// Today's answers, one row per writer and job state. Columns:
///
/// 1. In capture's startup list.
/// 2. Retired when the file is deleted (`allow_ydoc_origin`).
/// 3. Retired when the file stops being trackable (no `allow_ydoc_origin`).
/// 4. Retired when the file is gone and last held the head's bytes.
/// 5. Taken over by capture on first sight of bytes History holds nowhere.
///
/// `n/a` marks a writer that leaves no job numbered with the head's moment
/// order to put in that state. Switch jobs are numbered by time.
const TODAY: &str = "\
capture         as-written     YYYYY
capture         own-pending    n/a
capture         own-conflict   n/a
capture         own-cancelled  n/a
capture         newer-complete YYYYY
capture         newer-pending  YYYYY
capture-binary  as-written     YYYYY
capture-binary  own-pending    YYYYY
capture-binary  own-conflict   YYYYY
capture-binary  own-cancelled  YYYYY
capture-binary  newer-complete YYYYY
capture-binary  newer-pending  YYYYY
authored        as-written     YY.YY
authored        own-pending    .....
authored        own-conflict   ...Y.
authored        own-cancelled  ...Y.
authored        newer-complete ...Y.
authored        newer-pending  .....
authored-binary as-written     YY.YY
authored-binary own-pending    .....
authored-binary own-conflict   ...Y.
authored-binary own-cancelled  ...Y.
authored-binary newer-complete ...Y.
authored-binary newer-pending  .....
local-file      as-written     ...Y.
local-file      own-pending    n/a
local-file      own-conflict   n/a
local-file      own-cancelled  n/a
local-file      newer-complete ...Y.
local-file      newer-pending  .....
ydoc            as-written     YY.YY
ydoc            own-pending    .Y.Y.
ydoc            own-conflict   YY.Y.
ydoc            own-cancelled  YY.Y.
ydoc            newer-complete YY.Y.
ydoc            newer-pending  YY.Y.
merge           as-written     YY.YY
merge           own-pending    .....
merge           own-conflict   ...Y.
merge           own-cancelled  ...Y.
merge           newer-complete ...Y.
merge           newer-pending  .....
resolve         as-written     YY.YY
resolve         own-pending    .....
resolve         own-conflict   ...Y.
resolve         own-cancelled  ...Y.
resolve         newer-complete ...Y.
resolve         newer-pending  .....
rollback        as-written     YY.YY
rollback        own-pending    .....
rollback        own-conflict   ...Y.
rollback        own-cancelled  ...Y.
rollback        newer-complete ...Y.
rollback        newer-pending  .....
rename          as-written     YY.YY
rename          own-pending    .....
rename          own-conflict   ...Y.
rename          own-cancelled  ...Y.
rename          newer-complete ...Y.
rename          newer-pending  .....
duplicate       as-written     YY.YY
duplicate       own-pending    .....
duplicate       own-conflict   ...Y.
duplicate       own-cancelled  ...Y.
duplicate       newer-complete ...Y.
duplicate       newer-pending  .....
sync            as-written     YY.YY
sync            own-pending    .....
sync            own-conflict   ...Y.
sync            own-cancelled  ...Y.
sync            newer-complete ...Y.
sync            newer-pending  .....
switch          as-written     ...Y.
switch          own-pending    n/a
switch          own-conflict   n/a
switch          own-cancelled  n/a
switch          newer-complete ...Y.
switch          newer-pending  .....
";

/// Pins whether History treats each head's bytes as on disk, for every writer
/// and job state. A change here changes when capture records, retires or
/// leaves a file alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disk_ownership_by_writer_and_job_state() {
    let cells = |writer: Writer| {
        State::ALL.map(|state| {
            let extension = if writer.binary() { "bin" } else { "md" };
            let path = format!("{}/{}.{extension}", writer.name(), state.name());
            (writer, state, path)
        })
    };
    let mut fixture = Fixture::new().await;
    let mut produced = Vec::new();
    for writer in Writer::ALL {
        if !matches!(writer, Writer::Switch) {
            for (writer, state, path) in cells(writer) {
                fixture.produce(writer, &path).await;
                produced.push((writer, state, path));
            }
        }
    }
    let mut table = answers(fixture, "main", &produced).await;

    let mut fixture = Fixture::new().await;
    let switched = cells(Writer::Switch);
    let paths: Vec<String> = switched.iter().map(|(_, _, path)| path.clone()).collect();
    let version = fixture.switched(&paths).await;
    table.push_str(&answers(fixture, &version, &switched).await);

    if table != TODAY {
        eprintln!("today's answers:\n{table}");
    }
    assert_eq!(table, TODAY);
}

/// Close the fixture, put each cell's jobs in its state and probe each head.
async fn answers(fixture: Fixture, version: &str, cells: &[(Writer, State, String)]) -> String {
    fixture.supervisor.close(&fixture.db).unwrap();
    let conn = rusqlite::Connection::open(&fixture.db).unwrap();
    for (writer, _, path) in cells {
        if matches!(writer, Writer::Ydoc) {
            settled(&conn, version, path);
        }
    }
    let applied: Vec<bool> = cells
        .iter()
        .map(|(_, state, path)| apply(&conn, version, path, *state))
        .collect();
    let heads: Vec<String> = cells
        .iter()
        .map(|(_, _, path)| head(&conn, version, path).0)
        .collect();
    drop(conn);

    let mut store = EngineStore::open(&fixture.db, 2).unwrap();
    let seed: BTreeSet<String> = dohc_engine_domain::capture_manifest_seed(&store, WS, version)
        .unwrap()
        .into_iter()
        .map(|entry| entry.path)
        .collect();
    let mut table = String::new();
    for (((writer, state, path), applied), sha256) in cells.iter().zip(applied).zip(heads) {
        let answers = if applied {
            let retired = |store: &mut EngineStore, allow_ydoc_origin: bool| {
                probe(store, |tx| {
                    let input = retire(version, path, allow_ydoc_origin);
                    let retired = dohc_engine_domain::capture_retire_in_tx(tx, &input)?;
                    Ok(owned(retired.retired.is_some()))
                })
            };
            [
                owned(seed.contains(path)),
                retired(&mut store, true),
                retired(&mut store, false),
                probe(&mut store, |tx| {
                    let input = retire(version, path, true);
                    let retired =
                        dohc_engine_domain::capture_retire_absent_in_tx(tx, &input, &sha256)?;
                    Ok(owned(retired.retired.is_some()))
                }),
                probe(&mut store, |tx| {
                    let input = CaptureIngest {
                        workspace_id: WS.into(),
                        version_id: version.into(),
                        path: path.clone(),
                        text: "seen on disk".into(),
                        metadata_origin: "capture".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 50,
                        request_id: None,
                        claim_foreign_head: false,
                    };
                    dohc_engine_domain::capture_ingest_in_tx(tx, &input).map(|_| 'Y')
                }),
            ]
            .iter()
            .collect::<String>()
        } else {
            "n/a".into()
        };
        table.push_str(&format!(
            "{:<15} {:<14} {answers}\n",
            writer.name(),
            state.name()
        ));
    }
    table
}

/// Capture can read a file, then commit after dohc has written a newer version
/// there. History already holds the bytes it read, so they are not an edit and
/// do not go back over the newer version.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_late_first_look_at_older_bytes_leaves_the_newer_version() {
    let fixture = Fixture::new().await;
    let first = write("main", "late.md", "first", "first", "api");
    assert_eq!(fixture.publish(first, create()).await, Outcome::Applied);
    let second = write("main", "late.md", "second", "second", "api");
    let outcome = fixture.publish(second, WriteConditions::default()).await;
    assert_eq!(outcome, Outcome::Applied);
    fixture.supervisor.close(&fixture.db).unwrap();

    let mut store = EngineStore::open(&fixture.db, 2).unwrap();
    let mut first_look = |text: &str| {
        probe(&mut store, |tx| {
            let input = CaptureIngest {
                workspace_id: WS.into(),
                version_id: "main".into(),
                path: "late.md".into(),
                text: text.into(),
                metadata_origin: "capture".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 50,
                request_id: None,
                claim_foreign_head: false,
            };
            dohc_engine_domain::capture_ingest_in_tx(tx, &input).map(|_| 'Y')
        })
    };
    assert_eq!(first_look("first"), '.', "older bytes");
    assert_eq!(first_look("an edit"), 'Y', "an edit");
}
