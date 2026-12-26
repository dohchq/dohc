use super::*;
use crate::EngineService;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use dohc_engine_collab::{ContentKind, DocKey, Ydoc, reader_resolver};
use dohc_engine_domain::{VersionedTextStore, WriteText};
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_storage::{EngineStore, StorageError, hex_sha256};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use serde_json::{Value, json};
use std::path::PathBuf;
use tokio::sync::mpsc::UnboundedReceiver;
use yrs::{Map, ReadTxn, Transact, updates::decoder::Decode};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_preparation_exhaustion_survives_workspace_restart_without_a_session() {
    for queued in [false, true] {
        preparation_exhaustion_without_session(queued, true).await;
    }
}

// These tests exercise a foreground save followed by a reader retry. An edit
// already present at workspace open would instead start a background save.
async fn record_reader_edit(
    open: &OpenWorkspace,
    key: &DocKey,
    lineage: Option<String>,
    update: Vec<u8>,
) -> i64 {
    open.actor
        .ydoc_record_update(
            key.clone(),
            format!("{}.md", key.object_id),
            ContentKind::Richdoc,
            dohc_engine_collab::Regime::Replicated,
            update,
            None,
            None,
            lineage,
            false,
            None,
            None,
            4,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .unwrap()
        .outcome
        .seq
}

fn connected_store(scratch: &ScratchDir) -> EngineStore {
    let token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    crate::root_binding::write_root_binding(scratch.path(), token).unwrap();
    let db = engine_db_path(scratch).unwrap();
    let mut store = EngineStore::open(&db, 1).unwrap();
    store.bind_root_token(token, &NoFaults).unwrap();
    store.write_with(&NoFaults, |tx| tx.execute_batch(
        "INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES('w','origin','epoch','stream',1);
         INSERT INTO sync_relay_push_state(workspace_id,origin_id,pushed_seq) VALUES('w','origin',0);"
    ).map_err(StorageError::persist_public)).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("w", "main", 1, &NoFaults)
        .unwrap();
    store
}

async fn preparation_exhaustion_without_session(queued: bool, restart: bool) {
    let scratch = ScratchDir::new().unwrap();
    let mut store = connected_store(&scratch);
    let db = engine_db_path(&scratch).unwrap();
    let data: Value = serde_json::from_str(include_str!(
        "../../../dohc-engine-collab/tests/reader-resolver.json"
    ))
    .unwrap();
    let source = data["source"].as_str().unwrap().to_owned();
    let key = DocKey::new("w", "main", "note").unwrap();
    let wire = yrs::Doc::new();
    wire.transact_mut()
        .apply_update(
            yrs::Update::decode_v1(
                &STANDARD
                    .decode(data["checkpoint"].as_str().unwrap())
                    .unwrap(),
            )
            .unwrap(),
        )
        .unwrap();
    wire.get_or_insert_map("meta")
        .remove(&mut wire.transact_mut(), "dohcLineageEpoch");
    VersionedTextStore::new(&mut store)
        .write_text(
            &WriteText {
                workspace_id: "w".into(),
                version_id: "main".into(),
                object_id: "note".into(),
                path: "note.md".into(),
                text: source.clone(),
                moment_id: "source".into(),
                metadata_origin: "test".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    dohc_engine_collab::claim_base(
        &mut store,
        &key,
        ContentKind::Richdoc,
        &wire
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default()),
        &NoFaults,
        3,
    )
    .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE ydoc_docs SET path='note.md'", [])
                .map_err(StorageError::persist_public)
        })
        .unwrap();
    let original = dohc_engine_collab::load_persisted(&store, &key)
        .unwrap()
        .unwrap()
        .doc;
    let resolver =
        reader_resolver::ReaderResolver::new(Arc::new(dohc_engine_reader::Reader::new(None)));
    let proof = match store.read_with(|conn| {
        reader_resolver::resolve(
            conn,
            &key,
            &original,
            &original.project(ContentKind::Richdoc)?.content,
            Some(&resolver),
        )
    }) {
        Err(dohc_engine_collab::CollabError::MarkdownReaderPending(proof)) => proof,
        _ => panic!("expected a preparation proof"),
    };
    let before = wire.transact().state_vector();
    wire.get_or_insert_map("meta")
        .remove(&mut wire.transact_mut(), "dohcMarkdownSourceReader");
    let doc = Ydoc::wire();
    doc.apply(&original.encode_full_state()).unwrap();
    doc.apply(&wire.transact().encode_state_as_update_v1(&before))
        .unwrap();
    doc.richdoc_append_paragraph("Accepted edit awaiting preparation");
    let marker = dohc_engine_collab::read_marker(&store, &key)
        .unwrap()
        .unwrap();
    drop(store);
    std::fs::write(scratch.path().join("note.md"), &source).unwrap();
    let modified = std::fs::metadata(scratch.path().join("note.md"))
        .unwrap()
        .modified()
        .unwrap();
    let service = EngineService::new();
    let opened = service
        .workspace_open(
            &RequestContext::unbounded(),
            json!({
                "rootDir":scratch.path(),"workspaceId":"w","captureMode":"none",
            }),
        )
        .await
        .unwrap();
    let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
    let open = service.open(Some(&handle)).unwrap();
    let gate = open.session_ops.lock().await;
    let edit_seq = record_reader_edit(
        &open,
        &key,
        marker.lineage_claim_id.clone(),
        doc.encode_full_state(),
    )
    .await;
    let reader = Arc::new(dohc_engine_reader::Reader::new(Some(witness_reader(
        &scratch,
        "witness-safe",
    ))));
    open.actor
        .configure_reader_resolver(Arc::new(reader_resolver::ReaderResolver::new(
            reader.clone(),
        )))
        .await
        .unwrap();
    let changed_key = key.clone();
    open.actor
        .markdown_settlement_fault_for_harness(
            move |_| Err(dohc_engine_collab::CollabError::MarkdownReaderPending(proof).into()),
            move |store| {
                let doc = dohc_engine_collab::load_persisted(store, &changed_key)?
                    .unwrap()
                    .doc;
                let wire = yrs::Doc::new();
                wire.transact_mut()
                    .apply_update(yrs::Update::decode_v1(&doc.encode_full_state()).unwrap())
                    .unwrap();
                let before = wire.transact().state_vector();
                wire.get_or_insert_map("meta").insert(
                    &mut wire.transact_mut(),
                    "dohcMarkdownSourceProjectionSha256",
                    "f".repeat(64),
                );
                store.write_with(&NoFaults, |tx| {
                    dohc_engine_collab::record_update_in_tx(
                        tx,
                        &changed_key,
                        &wire.transact().encode_state_as_update_v1(&before),
                        None,
                        None,
                        11,
                    )
                })?;
                Ok(())
            },
        )
        .await
        .unwrap();
    let result = if queued {
        open.actor
            .ydoc_settle_queued(
                scratch.path().to_owned(),
                key.clone(),
                "note.md".into(),
                ContentKind::Richdoc,
                marker.lineage_claim_id.clone(),
                Some(hex_sha256(source.as_bytes())),
                "closed-owner".into(),
                Arc::new(()),
                10,
                Arc::new(NoFaults),
                CancellationToken::new(),
                None,
                None,
            )
            .await
    } else {
        open.actor
            .ydoc_settle(
                scratch.path().to_owned(),
                key.clone(),
                "note.md".into(),
                ContentKind::Richdoc,
                marker.lineage_claim_id.clone(),
                Some(hex_sha256(source.as_bytes())),
                "closed-owner".into(),
                Arc::new(()),
                10,
                Arc::new(NoFaults),
                CancellationToken::new(),
                None,
                None,
            )
            .await
    };
    assert!(matches!(
        result,
        Err(RuntimeError::Collab(
            dohc_engine_collab::CollabError::MarkdownWitnessCheckPending { .. }
        ))
    ));
    assert!(service.sessions.lock_for_test().is_empty());
    {
        let store = EngineStore::open_read_only(&db).unwrap();
        let owed = store
            .read_with(|conn| dohc_engine_collab::markdown_write_obligations::pending_in(conn, "w"))
            .unwrap();
        assert_eq!(owed.len(), 1);
        assert_eq!(owed[0].kind, Kind::Session);
        assert!(owed[0].held_checkpoint_sha256.is_none());
        assert!(
            dohc_engine_sync::list_refusal_notices(&store, "w")
                .unwrap()
                .is_empty()
        );
        assert_eq!(store.table_row_count("moments").unwrap(), 1);
        assert_eq!(store.table_row_count("materialization_jobs").unwrap(), 0);
        assert_eq!(store.table_row_count("live_device_settlements").unwrap(), 0);
    }
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("note.md")).unwrap(),
        source
    );
    assert_eq!(
        std::fs::metadata(scratch.path().join("note.md"))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
    let (open, handle, reader) = if restart {
        open.shutdown_capture().await;
        drop(gate);
        service.workspace_close(Some(handle)).await.unwrap();
        drop(open);
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({
                    "rootDir":scratch.path(),"workspaceId":"w","captureMode":"none",
                }),
            )
            .await
            .unwrap();
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let open = service.open(Some(&handle)).unwrap();
        let reader = Arc::new(dohc_engine_reader::Reader::new(Some(witness_reader(
            &scratch,
            "witness-safe",
        ))));
        open.actor
            .configure_reader_resolver(Arc::new(reader_resolver::ReaderResolver::new(
                reader.clone(),
            )))
            .await
            .unwrap();
        assert!(service.sessions.lock_for_test().is_empty());
        (open, handle, reader)
    } else {
        drop(gate);
        (open, handle, reader)
    };
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        loop {
            if open
                .actor
                .markdown_recovery_candidates("w".into())
                .await
                .unwrap()
                .is_empty()
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the workspace worker completes the save without a session or explicit retry");
    let saved = std::fs::read_to_string(scratch.path().join("note.md")).unwrap();
    assert_eq!(
        saved.matches("Accepted edit awaiting preparation").count(),
        1
    );
    assert_eq!(reader.dispatch_count(), if restart { 1 } else { 2 });
    {
        let store = EngineStore::open_read_only(&db).unwrap();
        assert_eq!(store.table_row_count("moments").unwrap(), 2);
        assert_eq!(store.table_row_count("materialization_jobs").unwrap(), 1);
        assert_eq!(store.table_row_count("live_device_settlements").unwrap(), 0);
        assert_eq!(
            dohc_engine_collab::read_marker(&store, &key)
                .unwrap()
                .unwrap()
                .head_update_seq,
            edit_seq + 1
        );
    }
    service.workspace_close(Some(handle)).await.unwrap();
}

async fn next_pass(passes: &mut UnboundedReceiver<Vec<DocKey>>) -> Vec<DocKey> {
    tokio::time::timeout(std::time::Duration::from_secs(60), passes.recv())
        .await
        .expect("recovery asks the reader again after a backoff")
        .unwrap()
}

/// A workspace holding `count` notes sync set aside: each has an edit the
/// Markdown reader must check before it goes to the note's file. The second
/// note has two. The note `unsaved` also has an editor's save that came before
/// its edit. The checks go to one reader, which `reader` starts.
struct SetAsideNotes {
    scratch: ScratchDir,
    service: EngineService,
    handle: WorkspaceHandle,
    open: Arc<OpenWorkspace>,
    resolver: Arc<reader_resolver::ReaderResolver>,
    keys: Vec<DocKey>,
}

/// A note with an edit the reader must check, and its text without the edit.
fn edited_note(index: usize) -> (Ydoc, String) {
    let source = format!("Source {index}\n");
    let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, &source)
        .unwrap();
    doc.richdoc_append_paragraph("Edit sync set aside");
    (doc, source)
}

impl SetAsideNotes {
    async fn new(
        count: usize,
        unsaved: Option<usize>,
        reader: dohc_engine_reader::Config,
        scratch: ScratchDir,
    ) -> Self {
        let mut store = connected_store(&scratch);
        let mut keys = Vec::new();
        for index in 0..count {
            let key = DocKey::new("w", "main", format!("set-aside-{index}")).unwrap();
            let path = format!("{}.md", key.object_id);
            let (doc, source) = edited_note(index);
            VersionedTextStore::new(&mut store)
                .write_text(
                    &WriteText {
                        workspace_id: "w".into(),
                        version_id: "main".into(),
                        object_id: key.object_id.clone(),
                        path: path.clone(),
                        text: source.clone(),
                        moment_id: format!("source-{index}"),
                        metadata_origin: "test".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
            std::fs::write(scratch.path().join(&path), &source).unwrap();
            dohc_engine_collab::claim_base(
                &mut store,
                &key,
                ContentKind::Richdoc,
                &doc.encode_full_state(),
                &NoFaults,
                3,
            )
            .unwrap();
            let claim = dohc_engine_collab::read_marker(&store, &key)
                .unwrap()
                .unwrap()
                .lineage_claim_id
                .unwrap();
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE ydoc_docs SET path=?1 WHERE object_id=?2",
                        [path.as_str(), key.object_id.as_str()],
                    )
                    .map_err(StorageError::persist_public)?;
                    let owed = |operation_id: String, kind, path: &str, retry_inputs| Obligation {
                        order: 0,
                        key: key.clone(),
                        lineage_claim_id: claim.clone(),
                        operation_id,
                        kind,
                        path: path.into(),
                        retry_inputs,
                        held_checkpoint_sha256: (kind == Kind::SyncProjection)
                            .then(|| "0".repeat(64)),
                        held_head_sha256: Some(hex_sha256(source.as_bytes())),
                        source_sha256: None,
                        settled_head_sha256: None,
                    };
                    let mut writes = Vec::new();
                    if unsaved == Some(index) {
                        writes.push(owed("editor".into(), Kind::Session, &path, json!({})));
                    }
                    let edits = if index == 1 {
                        vec![1, 101]
                    } else {
                        vec![index]
                    };
                    writes.extend(edits.into_iter().map(|seq| {
                        // The note has moved since sync set the write aside.
                        owed(
                            format!("peer:{seq}"),
                            Kind::SyncProjection,
                            "old-name.md",
                            json!({"originId":"peer","originSeq":seq,
                                "provisionalAuthor":false,"actorOriginId":null,"attribution":null}),
                        )
                    }));
                    for write in writes {
                        dohc_engine_collab::markdown_write_obligations::record_in(tx, &write, 4)
                            .map_err(|error| {
                                StorageError::persist_public(
                                    rusqlite::Error::ToSqlConversionFailure(Box::new(error)),
                                )
                            })?;
                    }
                    Ok::<_, StorageError>(())
                })
                .unwrap();
            keys.push(key);
        }
        drop(store);
        let service = EngineService::new();
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({"rootDir":scratch.path(),"workspaceId":"w","captureMode":"none"}),
            )
            .await
            .unwrap();
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let open = service.open(Some(&handle)).unwrap();
        // The tests run recovery themselves.
        open.shutdown_capture().await;
        let resolver = Arc::new(reader_resolver::ReaderResolver::new(Arc::new(
            dohc_engine_reader::Reader::new(Some(reader)),
        )));
        open.actor
            .configure_reader_resolver(resolver.clone())
            .await
            .unwrap();
        Self {
            scratch,
            service,
            handle,
            open,
            resolver,
            keys,
        }
    }

    fn recover(
        &self,
    ) -> (
        CancellationToken,
        UnboundedReceiver<Vec<DocKey>>,
        tokio::task::JoinHandle<()>,
    ) {
        let cancel = CancellationToken::new();
        let (send, passes) = tokio::sync::mpsc::unbounded_channel();
        let task = tokio::spawn(run(
            Arc::downgrade(&self.open),
            self.handle.clone(),
            self.service.sessions.clone(),
            self.service.leases.scoped(&self.open.root),
            self.service.self_writes.scoped(&self.open.root),
            self.service.events.clone(),
            cancel.clone(),
            Some(send),
        ));
        self.open.actor.markdown_recovery_wake().notify_one();
        (cancel, passes, task)
    }

    async fn waiting(&self) -> Vec<DocKey> {
        self.open
            .actor
            .markdown_recovery_candidates("w".into())
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.obligation.key)
            .collect()
    }

    /// Wait until recovery, woken by nothing here, leaves only `keys` waiting.
    async fn wait_until_waiting(&self, keys: &[DocKey]) {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while self.waiting().await != keys {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("recovery tries a set-aside note again by itself");
    }

    fn head(&self, key: &DocKey) -> String {
        let db = engine_db_path(&self.scratch).unwrap();
        EngineStore::open_read_only(&db)
            .unwrap()
            .read_with(|conn| {
                conn.query_row(
                    "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.object_id=?1",
                    [&key.object_id],
                    |row| row.get(0),
                )
            })
            .unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn set_aside_notes_leave_room_for_other_note_checks() {
    let scratch = ScratchDir::new().unwrap();
    let reader = witness_reader(&scratch, "startup-hang");
    // One more than the checks every open home shares.
    let notes = SetAsideNotes::new(17, None, reader, scratch).await;
    let (cancel, mut passes, task) = notes.recover();
    assert_eq!(next_pass(&mut passes).await, notes.keys[..1]);
    let notices = notes
        .service
        .sync_refusal_notices(
            &RequestContext::unbounded(),
            Some(notes.handle.clone()),
            json!({"workspaceId":"w"}),
        )
        .await
        .unwrap();
    let named: Vec<_> = notices["notices"].as_array().unwrap().iter().collect();
    assert_eq!(named.len(), notes.keys.len());
    for notice in named {
        let (path, id) = (&notice["document"]["path"], &notice["document"]["objectId"]);
        assert_eq!(*path, format!("{}.md", id.as_str().unwrap()));
    }
    let (doc, _) = edited_note(99);
    let open_note = DocKey::new("w", "main", "open-note").unwrap();
    assert!(matches!(
        notes
            .resolver
            .check_witness(&doc, &open_note, "open-note.md"),
        Err(dohc_engine_collab::CollabError::MarkdownWitnessCheckPending { .. })
    ));
    cancel.cancel();
    task.await.unwrap();
    notes
        .service
        .workspace_close(Some(notes.handle.clone()))
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn set_aside_notes_are_written_once_the_reader_works_and_they_are_closed() {
    let scratch = ScratchDir::new().unwrap();
    // The reader crashes on every check at first, so each of them ends without
    // an answer and only a later try by recovery itself can write the note.
    let works_at = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    let works_at_ms = works_at
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let reader = witness_reader(&scratch, &format!("witness-crash-until-{works_at_ms}"));
    let notes = SetAsideNotes::new(3, Some(2), reader, scratch).await;
    let open_note = notes.keys[0].clone();
    let lease = notes.service.leases.scoped(&notes.open.root);
    let lease = lease.acquire(&open_note).unwrap();
    let (cancel, _passes, task) = notes.recover();
    notes
        .wait_until_waiting(std::slice::from_ref(&open_note))
        .await;
    assert!(std::time::SystemTime::now() >= works_at);
    assert_eq!(notes.head(&open_note), edited_note(0).1);
    drop(lease);
    notes.wait_until_waiting(&[]).await;
    for (index, key) in notes.keys.iter().enumerate() {
        let edited = edited_note(index).0.project(ContentKind::Richdoc).unwrap();
        assert_eq!(notes.head(key), edited.content);
    }
    cancel.cancel();
    task.await.unwrap();
    notes
        .service
        .workspace_close(Some(notes.handle.clone()))
        .await
        .unwrap();
}

pub(crate) fn witness_reader(scratch: &ScratchDir, mode: &str) -> dohc_engine_reader::Config {
    let node = std::env::var_os("DOHC_READER_TEST_NODE").unwrap_or_else(|| "node".into());
    let output = std::process::Command::new(node).args(["-p", "JSON.stringify({path:process.execPath,version:process.versions.node,platform:process.platform,arch:process.arch,unicode:process.versions.unicode,icu:process.versions.icu})"]).output().unwrap();
    assert!(output.status.success());
    let mut runtime: Value = serde_json::from_slice(&output.stdout).unwrap();
    let node = PathBuf::from(
        runtime
            .as_object_mut()
            .unwrap()
            .remove("path")
            .unwrap()
            .as_str()
            .unwrap(),
    );
    runtime["sha256"] = hex_sha256(&std::fs::read(&node).unwrap()).into();
    let mut manifest = json!({"version":1,"runtime":runtime,"buildSha256":"test","parentCwd":std::env::current_dir().unwrap()});
    let script = include_str!("../../../dohc-engine-reader/src/fake.cjs")
        .replace("MANIFEST", &manifest.to_string())
        .replace("MODE", &serde_json::to_string(mode).unwrap());
    static NEXT_READER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let id = NEXT_READER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let bundle = scratch.path().join(format!("reader-{id}.cjs"));
    std::fs::write(&bundle, &script).unwrap();
    manifest["bundleSha256"] = hex_sha256(script.as_bytes()).into();
    manifest["sources"] = json!([]);
    let manifest_path = scratch.path().join(format!("reader-{id}-manifest.json"));
    std::fs::write(&manifest_path, manifest.to_string()).unwrap();
    dohc_engine_reader::Config {
        node,
        bundle,
        manifest: manifest_path,
    }
}

struct Restart {
    service: EngineService,
    handle: WorkspaceHandle,
}

impl Restart {
    async fn open(scratch: &ScratchDir, capture: bool) -> Self {
        let service = EngineService::new();
        let mut params = json!({"rootDir":scratch.path(),"workspaceId":"w"});
        if !capture {
            params["captureMode"] = json!("none");
        }
        let result = service
            .workspace_open(&RequestContext::unbounded(), params)
            .await
            .unwrap();
        let handle = serde_json::from_value(result["workspace"].clone()).unwrap();
        Self { service, handle }
    }

    async fn close(self) {
        self.service
            .workspace_close(Some(self.handle))
            .await
            .unwrap();
    }

    async fn notices(&self) -> Vec<Value> {
        self.service
            .sync_refusal_notices(
                &RequestContext::unbounded(),
                Some(self.handle.clone()),
                json!({"workspaceId":"w"}),
            )
            .await
            .unwrap()["notices"]
            .as_array()
            .unwrap()
            .clone()
    }

    async fn wait_for_recovery(&self) -> Option<Value> {
        let open = self.service.open(Some(&self.handle)).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let pending = open
                    .actor
                    .markdown_recovery_candidates("w".into())
                    .await
                    .unwrap();
                if pending.is_empty()
                    || pending
                        .iter()
                        .any(|row| row.obligation.notice_checkpoint().is_some())
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("background save did not finish");
        assert!(self.service.sessions.lock_for_test().is_empty());
        let mut notices = self.notices().await;
        assert!(notices.len() <= 1, "{notices:?}");
        notices.pop()
    }
}

async fn edit_note(home: &Restart, edit: bool) -> Value {
    let ctx = RequestContext::unbounded();
    let handle = Some(home.handle.clone());
    let (session, egress) = home
        .service
        .ydoc_open(
            &ctx,
            handle.clone(),
            json!({"versionId":"main","path":"note.md","contentKind":"plaintext"}),
            1,
        )
        .await
        .unwrap();
    let doc = Ydoc::wire();
    doc.apply(&egress.bytes).unwrap();
    drop(egress);
    let mut claim = session["lineageClaimId"].clone();
    let base = session["seedContent"].as_str().unwrap_or_default();
    for (seed, text) in [(true, base), (false, "typed ")] {
        if (seed && base.is_empty()) || (!seed && !edit) {
            continue;
        }
        let recorded = home
            .service
            .ydoc_record_update(
                &ctx,
                handle.clone(),
                None,
                json!({
                    "sessionId":session["sessionId"], "seed":seed,
                    "expectedLineageClaimId":claim,
                    "updateBase64":STANDARD.encode(doc.plaintext_insert(0,text))
                }),
            )
            .await
            .unwrap();
        claim = recorded["lineageClaimId"].clone();
    }
    json!({"sessionId":session["sessionId"]})
}

async fn edit_then_evict(home: &Restart, edit: bool) {
    let session = edit_note(home, edit).await;
    home.service
        .ydoc_evict(
            &RequestContext::unbounded(),
            Some(home.handle.clone()),
            session,
        )
        .await
        .unwrap();
}

// The desktop evicts a session when quitting cannot settle it. Use the same
// RPCs, leaving durable local updates but no live session or pending file job.
async fn interrupted_note(base: &str, edit: bool) -> ScratchDir {
    let scratch = ScratchDir::new().unwrap();
    let file = scratch.path().join("note.md");
    std::fs::write(&file, base).unwrap();
    let first = Restart::open(&scratch, false).await;
    let open = first.service.open(Some(&first.handle)).unwrap();
    open.actor
        .ensure_main_version("w".into(), 1, Arc::new(NoFaults), CancellationToken::new())
        .await
        .unwrap();
    if !base.is_empty() {
        open.actor
            .capture_ingest(
                dohc_engine_runtime::CaptureIngest {
                    workspace_id: "w".into(),
                    version_id: "main".into(),
                    path: "note.md".into(),
                    text: base.into(),
                    metadata_origin: "capture".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 1,
                    request_id: None,
                    claim_foreign_head: true,
                },
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }
    edit_then_evict(&first, edit).await;
    assert!(
        open.actor
            .markdown_recovery_candidates("w".into())
            .await
            .unwrap()
            .is_empty()
    );
    drop(open);
    first.close().await;
    // A fresh desktop home uses main without ever selecting a version.
    let store = EngineStore::open_read_only(&engine_db_path(&scratch).unwrap()).unwrap();
    let explicit = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM active_versions WHERE workspace_id='w')",
                [],
                |row| row.get::<_, bool>(0),
            )
        })
        .unwrap();
    assert!(!explicit);
    assert_eq!(std::fs::read_to_string(file).unwrap(), base);
    scratch
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_writes_closed_edits_once_on_workspace_open() {
    for (base, edit, capture) in [
        ("before", true, true),
        ("", true, true),
        ("", true, false),
        ("seed only", false, false),
    ] {
        let scratch = interrupted_note(base, edit).await;
        let path = scratch.path().join("note.md");
        let modified = || std::fs::metadata(&path).unwrap().modified().unwrap();
        let mut prior = (!edit).then(modified);
        for _ in 0..2 {
            let reopened = Restart::open(&scratch, capture).await;
            assert_eq!(reopened.wait_for_recovery().await, None);
            reopened.close().await;
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                if edit {
                    format!("typed {base}")
                } else {
                    base.to_owned()
                }
            );
            if let Some(time) = prior {
                assert_eq!(modified(), time);
            }
            prior = Some(modified());
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_keeps_outside_replacements_and_truncations() {
    for (base, outside) in [("", "written elsewhere"), ("before", "")] {
        let scratch = interrupted_note(base, true).await;
        let path = scratch.path().join("note.md");
        std::fs::write(&path, outside).unwrap();
        let home = Restart::open(&scratch, true).await;
        assert_eq!(home.wait_for_recovery().await, None);
        home.close().await;
        assert_eq!(std::fs::read_to_string(path).unwrap(), outside);
        let store = EngineStore::open_read_only(&engine_db_path(&scratch).unwrap()).unwrap();
        let kept = store
            .read_with(|conn| dohc_engine_domain::capture_recoveries_in(conn, "w"))
            .unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].path, "note.md");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_preserves_first_typing_in_a_connected_home() {
    let scratch = ScratchDir::new().unwrap();
    drop(connected_store(&scratch));
    let file = scratch.path().join("note.md");
    std::fs::write(&file, "").unwrap();
    let home = Restart::open(&scratch, false).await;
    edit_then_evict(&home, true).await;
    home.close().await;
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "");
    {
        let store = EngineStore::open_read_only(&engine_db_path(&scratch).unwrap()).unwrap();
        let claimed = store.read_with(|conn| conn.query_row(
            "SELECT regime='replicated' AND lineage_claim_id IS NOT NULL FROM ydoc_docs WHERE path='note.md'",
            [], |row| row.get::<_, bool>(0),
        )).unwrap();
        assert!(claimed);
        assert_eq!(store.table_row_count("moments").unwrap(), 0);
    }
    let reopened = Restart::open(&scratch, true).await;
    assert_eq!(reopened.wait_for_recovery().await, None);
    reopened.close().await;
    assert_eq!(std::fs::read_to_string(file).unwrap(), "typed ");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_saves_edits_after_a_clean_close_and_reseed() {
    for base in ["typed ", "from another tool"] {
        let scratch = ScratchDir::new().unwrap();
        let file = scratch.path().join("note.md");
        std::fs::write(&file, "").unwrap();
        let home = Restart::open(&scratch, false).await;
        let session = edit_note(&home, true).await;
        home.service
            .ydoc_close(
                &RequestContext::unbounded(),
                Some(home.handle.clone()),
                session,
            )
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "typed ");
        let home = if base == "typed " {
            home
        } else {
            home.close().await;
            std::fs::write(&file, base).unwrap();
            Restart::open(&scratch, true).await
        };
        edit_then_evict(&home, true).await;
        home.close().await;
        assert_eq!(std::fs::read_to_string(&file).unwrap(), base);

        let reopened = Restart::open(&scratch, true).await;
        assert_eq!(reopened.wait_for_recovery().await, None);
        reopened.close().await;
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            format!("typed {base}")
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_protects_deleted_and_externally_changed_files() {
    for (base, outside) in [("before", Some("outside")), ("before", None), ("", None)] {
        let scratch = interrupted_note(base, true).await;
        let path = scratch.path().join("note.md");
        if let Some(text) = outside {
            std::fs::write(&path, text).unwrap();
        } else {
            std::fs::remove_file(&path).unwrap();
        }
        // Disable capture to isolate a conflict that hasn't yet been folded
        // into a recovered copy. A pending save must remain discoverable.
        let mut prior = None;
        for _ in 0..2 {
            let reopened = Restart::open(&scratch, false).await;
            let notice = reopened.wait_for_recovery().await.unwrap();
            assert_eq!(notice["reason"], "markdown-save-pending");
            assert_eq!(notice["document"]["path"], "note.md");
            assert!(notice["originId"].is_null());
            if let Some(previous) = prior {
                assert_eq!(notice, previous);
            }
            prior = Some(notice);
            reopened.close().await;
            assert_eq!(std::fs::read_to_string(&path).ok().as_deref(), outside);
        }
        std::fs::write(&path, base).unwrap();
        let reopened = Restart::open(&scratch, false).await;
        assert_eq!(reopened.wait_for_recovery().await, None);
        reopened.close().await;
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            format!("typed {base}")
        );
    }
}

fn sketch_with(element: &str) -> String {
    json!({
        "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
        "elements": [{ "id": element, "type": "rectangle", "version": 1, "versionNonce": 1,
            "isDeleted": false, "x": 0, "y": 0, "width": 10, "height": 10, "index": "a0" }],
        "appState": {}, "files": {}
    })
    .to_string()
}

// The app stops before it saves what was drawn: the engine holds the stroke,
// the file does not.
async fn interrupted_sketch(base: &str, draw: bool) -> ScratchDir {
    let scratch = ScratchDir::new().unwrap();
    let file = scratch.path().join("board.excalidraw");
    std::fs::write(&file, base).unwrap();
    // New File can open the empty sketch before its first capture.
    let home = Restart::open(&scratch, !base.is_empty()).await;
    let ctx = RequestContext::unbounded();
    let handle = Some(home.handle.clone());
    let (session, egress) = home
        .service
        .ydoc_open(
            &ctx,
            handle.clone(),
            json!({"versionId":"main","path":"board.excalidraw","contentKind":"scene",
                "seedFromArtifact":true}),
            1,
        )
        .await
        .unwrap();
    drop(egress);
    if base.is_empty() {
        assert_eq!(session["head"], "absent");
    }
    if draw {
        let stroke = dohc_engine_collab::import_portable_scene(&sketch_with("stroke")).unwrap();
        home.service
            .ydoc_record_update(
                &ctx,
                handle.clone(),
                None,
                json!({
                    "sessionId":session["sessionId"],
                    "expectedLineageClaimId":session["lineageClaimId"],
                    "updateBase64":STANDARD.encode(stroke.initial_update)
                }),
            )
            .await
            .unwrap();
    }
    home.service
        .ydoc_evict(&ctx, handle, json!({"sessionId":session["sessionId"]}))
        .await
        .unwrap();
    home.close().await;
    assert_eq!(std::fs::read_to_string(file).unwrap(), base);
    scratch
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_keeps_the_first_stroke_before_a_sketch_is_captured() {
    let scratch = interrupted_sketch("", true).await;
    let home = Restart::open(&scratch, true).await;
    assert_eq!(home.wait_for_recovery().await, None);
    home.close().await;
    let saved = std::fs::read_to_string(scratch.path().join("board.excalidraw")).unwrap();
    assert!(saved.contains("stroke"), "{saved:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_saves_an_interrupted_sketch_once_on_workspace_open() {
    for draw in [true, false] {
        let scratch = interrupted_sketch(&sketch_with("kept"), draw).await;
        let path = scratch.path().join("board.excalidraw");
        let modified = || std::fs::metadata(&path).unwrap().modified().unwrap();
        let mut prior = (!draw).then(modified);
        for _ in 0..2 {
            let reopened = Restart::open(&scratch, true).await;
            assert_eq!(reopened.wait_for_recovery().await, None);
            reopened.close().await;
            let saved = std::fs::read_to_string(&path).unwrap();
            assert!(saved.contains("kept"), "{saved}");
            assert_eq!(saved.contains("stroke"), draw, "{saved}");
            if let Some(time) = prior {
                assert_eq!(modified(), time);
            }
            prior = Some(modified());
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_keeps_captured_sketch_replacements_and_truncations() {
    for (base, outside) in [
        (String::new(), sketch_with("elsewhere")),
        (sketch_with("kept"), String::new()),
    ] {
        let scratch = interrupted_sketch(&base, true).await;
        let path = scratch.path().join("board.excalidraw");
        std::fs::write(&path, &outside).unwrap();
        let home = Restart::open(&scratch, true).await;
        assert_eq!(home.wait_for_recovery().await, None);
        home.close().await;
        assert_eq!(std::fs::read_to_string(path).unwrap(), outside);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_recovery_keeps_a_sketch_changed_or_deleted_elsewhere() {
    for outside in [Some(sketch_with("elsewhere")), None] {
        let scratch = interrupted_sketch(&sketch_with("kept"), true).await;
        let path = scratch.path().join("board.excalidraw");
        match &outside {
            Some(text) => std::fs::write(&path, text).unwrap(),
            None => std::fs::remove_file(&path).unwrap(),
        }
        // Without capture, nothing has taken the outside change yet.
        let home = Restart::open(&scratch, false).await;
        let notice = home.wait_for_recovery().await.unwrap();
        assert_eq!(notice["document"]["path"], "board.excalidraw");
        home.close().await;
        assert_eq!(std::fs::read_to_string(&path).ok(), outside);
    }
}
