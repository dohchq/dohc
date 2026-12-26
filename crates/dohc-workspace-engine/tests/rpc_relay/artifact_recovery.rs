use super::*;
use dohc_engine_collab::{CollabError, ContentKind, DocKey, reader_resolver::ReaderResolver};

const WORKSPACE: &str = "rpc-note-recovery";

const RECOVERY_FAILURE: &str = "dohc could not write this document's changes to its file. Open the document and try saving again.";

const HELD: &str = "markdown-write-held";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReaderState {
    Ready,
    Unresponsive,
}

pub(super) fn witness_reader(scratch: &ScratchDir, mode: &str) -> dohc_engine_reader::Config {
    static NEXT_READER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let reader_id = NEXT_READER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let node = std::env::var_os("DOHC_READER_TEST_NODE").unwrap_or_else(|| "node".into());
    let output = std::process::Command::new(node).args(["-p", "JSON.stringify({path:process.execPath,version:process.versions.node,platform:process.platform,arch:process.arch,unicode:process.versions.unicode,icu:process.versions.icu})"]).output().unwrap();
    assert!(output.status.success());
    let mut runtime: Value = serde_json::from_slice(&output.stdout).unwrap();
    let node = std::path::PathBuf::from(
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
    let bundle = scratch.path().join(format!("reader-{reader_id}.cjs"));
    std::fs::write(&bundle, &script).unwrap();
    manifest["bundleSha256"] = hex_sha256(script.as_bytes()).into();
    manifest["sources"] = json!([]);
    let manifest_path = scratch
        .path()
        .join(format!("reader-manifest-{reader_id}.json"));
    std::fs::write(&manifest_path, manifest.to_string()).unwrap();
    dohc_engine_reader::Config {
        node,
        bundle,
        manifest: manifest_path,
    }
}

fn cold_reader(
    reader_root: &ScratchDir,
    notes: &[(String, DocKey, Ydoc)],
    reader_state: ReaderState,
) -> (
    Arc<ReaderResolver>,
    Arc<dohc_engine_reader::Reader>,
    dohc_engine_reader::Config,
) {
    let config = witness_reader(
        reader_root,
        if reader_state == ReaderState::Unresponsive {
            "startup-hang"
        } else {
            "witness-safe"
        },
    );
    let reader = Arc::new(dohc_engine_reader::Reader::new(Some(config.clone())));
    let resolver = Arc::new(ReaderResolver::new(Arc::clone(&reader)));
    for (path, key, doc) in notes {
        assert!(doc.has_markdown_witness(), "every note keeps its witness");
        assert!(
            matches!(
                resolver.check_witness(doc, key, path),
                Err(CollabError::MarkdownWitnessCheckPending { .. })
            ),
            "the note's check must still be pending before recovery"
        );
    }
    (resolver, reader, config)
}

/// Give the running workspace a cold reader whose checks of `notes` are
/// still to run, as configuring a reader at launch does.
async fn install_cold_reader(
    scratch: &ScratchDir,
    reader_root: &ScratchDir,
    notes: &[(String, DocKey, Ydoc)],
    reader_state: ReaderState,
) -> (Arc<ReaderResolver>, Arc<dohc_engine_reader::Reader>) {
    let (resolver, reader, _) = cold_reader(reader_root, notes, reader_state);
    let opened = WorkspaceSupervisor::global()
        .open(&engine_db_path(scratch).unwrap(), 100)
        .unwrap();
    opened
        .actor
        .configure_reader_resolver(Arc::clone(&resolver))
        .await
        .unwrap();
    (resolver, reader)
}

/// Open a note on B and give it text with a Markdown witness.
async fn create_note(
    transport: &InProcessTransport<EngineService>,
    workspace: &WorkspaceHandle,
    id: &mut u64,
    scratch: &ScratchDir,
    index: usize,
    saved: bool,
) -> ((String, DocKey, Ydoc), (String, Value, String)) {
    let path = format!("notes/shared-{index}.md");
    let opened = call(
        transport,
        workspace,
        id,
        "ydoc.open",
        json!({"versionId":"main","path":path,"contentKind":"richdoc"}),
    )
    .await;
    let session = opened["sessionId"].as_str().unwrap().to_owned();
    let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    let source = format!("Before {index}");
    doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, &source)
        .unwrap();
    if !saved {
        doc.richdoc_append_paragraph("Not saved yet");
    }
    let update = doc.encode_full_state();
    let claim = call(transport, workspace, id, "ydoc.recordUpdate", json!({"expectedLineageClaimId":opened["lineageClaimId"],"sessionId":session,"updateBase64":base64::engine::general_purpose::STANDARD.encode(update)})).await["lineageClaimId"].clone();
    if saved {
        call(
            transport,
            workspace,
            id,
            "ydoc.settle",
            json!({"sessionId":session}),
        )
        .await;
    }
    let db = Connection::open(engine_db_path(scratch).unwrap()).unwrap();
    let object: String = db
        .query_row(
            "SELECT object_id FROM ydoc_docs WHERE path=?1",
            [&path],
            |r| r.get(0),
        )
        .unwrap();
    let key = DocKey::new(WORKSPACE, "main", object).unwrap();
    ((path, key, doc), (session, claim, source))
}

/// Device B writes notes with Markdown witnesses. Device A had the first
/// `waiting` of them open when B's next edit arrived, so their files wait for
/// sync on A. A never opened the rest.
struct Notes {
    relay: FakeRelay,
    reader_root: ScratchDir,
    b_scratch: ScratchDir,
    b_service: Arc<EngineService>,
    b_transport: InProcessTransport<EngineService>,
    b: WorkspaceHandle,
    b_id: u64,
    a_scratch: ScratchDir,
    a_service: Arc<EngineService>,
    a_transport: InProcessTransport<EngineService>,
    a: WorkspaceHandle,
    a_id: u64,
    notes: Vec<(String, DocKey, Ydoc)>,
    sessions_b: Vec<(String, Value, String)>,
    sessions_a: Vec<String>,
}

impl Notes {
    async fn new(waiting: usize, closed: usize) -> Self {
        let relay = FakeRelay::start(RelayState::default());
        let reader_root = ScratchDir::new().unwrap();
        let b_scratch = ScratchDir::new().unwrap();
        let b_service = Arc::new(EngineService::new());
        b_service.configure_reader(witness_reader(&reader_root, "witness-safe"));
        let b_transport = InProcessTransport::new(Arc::clone(&b_service));
        let b = open_uncaptured_workspace(&b_transport, &b_scratch, &relay, WORKSPACE).await;
        let mut b_id = 1;
        seed_main(&b_transport, &b, &mut b_id, WORKSPACE).await;
        seed_sync_identity(&b_transport, &b, &mut b_id, WORKSPACE).await;
        call(
            &b_transport,
            &b,
            &mut b_id,
            "sync.push",
            json!({"workspaceId":WORKSPACE}),
        )
        .await;
        let mut notes = Vec::new();
        let mut sessions_b = Vec::new();
        for index in 0..waiting + closed {
            let (note, session) =
                create_note(&b_transport, &b, &mut b_id, &b_scratch, index, true).await;
            notes.push(note);
            sessions_b.push(session);
        }
        call(
            &b_transport,
            &b,
            &mut b_id,
            "sync.push",
            json!({"workspaceId":WORKSPACE}),
        )
        .await;
        publish_pushed_ops(&relay, WORKSPACE, &b_scratch);
        let a_scratch = ScratchDir::new().unwrap();
        let a_service = Arc::new(EngineService::new());
        let a_transport = InProcessTransport::new(Arc::clone(&a_service));
        let a = open_uncaptured_workspace(&a_transport, &a_scratch, &relay, WORKSPACE).await;
        let mut a_id = 1;
        seed_main(&a_transport, &a, &mut a_id, WORKSPACE).await;
        seed_sync_identity(&a_transport, &a, &mut a_id, WORKSPACE).await;
        call(
            &a_transport,
            &a,
            &mut a_id,
            "sync.claim",
            json!({"workspaceId":WORKSPACE}),
        )
        .await;
        pull_materialize_and_commit(&a_transport, &a, &mut a_id, WORKSPACE).await;
        let mut sessions_a = Vec::new();
        for (path, _, _) in &notes[..waiting] {
            let opened = call(
                &a_transport,
                &a,
                &mut a_id,
                "ydoc.open",
                json!({"versionId":"main","path":path,"contentKind":"richdoc"}),
            )
            .await;
            sessions_a.push(opened["sessionId"].as_str().unwrap().to_owned());
        }
        let mut notes = Self {
            relay,
            reader_root,
            b_scratch,
            b_service,
            b_transport,
            b,
            b_id,
            a_scratch,
            a_service,
            a_transport,
            a,
            a_id,
            notes,
            sessions_b,
            sessions_a,
        };
        notes.edit_on_b(0..waiting).await;
        notes.pull().await;
        for index in 0..waiting {
            assert_eq!(
                notes.file(index),
                notes.sessions_b[index].2,
                "the live session still holds the file"
            );
        }
        assert_eq!(notes.pending_artifacts(), waiting as i64);
        notes
    }

    async fn edit_on_b(&mut self, indexes: std::ops::Range<usize>) {
        self.type_on_b(indexes.clone()).await;
        self.save_on_b(indexes).await;
    }

    /// Send edits that B has not saved to its own files.
    async fn type_on_b(&mut self, indexes: std::ops::Range<usize>) {
        for index in indexes {
            let session = &self.sessions_b[index].0;
            self.b_id += 1;
            let loaded = service_call_with_busy_retry(
                self.b_service.as_ref(),
                RequestContext::unbounded().with_capability("blobs"),
                request(
                    self.b_id,
                    "ydoc.resync",
                    Some(self.b.clone()),
                    json!({"sessionId":session}),
                ),
            )
            .await
            .unwrap();
            let doc = &self.notes[index].2;
            doc.apply(&loaded.blob_egress.unwrap().bytes).unwrap();
            let claim = &loaded.response.result["lineageClaimId"];
            call(&self.b_transport, &self.b, &mut self.b_id, "ydoc.recordUpdate", json!({"expectedLineageClaimId":claim,"sessionId":session,"updateBase64":base64::engine::general_purpose::STANDARD.encode(doc.richdoc_append_paragraph("Accepted remote edit"))})).await;
        }
        self.push_on_b().await;
    }

    async fn save_on_b(&mut self, indexes: std::ops::Range<usize>) {
        for index in indexes {
            let session = &self.sessions_b[index].0;
            call(
                &self.b_transport,
                &self.b,
                &mut self.b_id,
                "ydoc.settle",
                json!({"sessionId":session}),
            )
            .await;
        }
        self.push_on_b().await;
    }

    async fn push_on_b(&mut self) {
        call(
            &self.b_transport,
            &self.b,
            &mut self.b_id,
            "sync.push",
            json!({"workspaceId":WORKSPACE}),
        )
        .await;
        publish_pushed_ops(&self.relay, WORKSPACE, &self.b_scratch);
    }

    async fn restart_a(&mut self, reader_state: ReaderState) -> Duration {
        self.sessions_a.clear();
        let (_, _, config) = cold_reader(&self.reader_root, &self.notes, reader_state);
        let service = std::mem::replace(&mut self.a_service, Arc::new(EngineService::new()));
        let transport = std::mem::replace(
            &mut self.a_transport,
            InProcessTransport::new(Arc::clone(&self.a_service)),
        );
        drop(transport);
        drop(service);
        let db = engine_db_path(&self.a_scratch).unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while WorkspaceSupervisor::global()
                .generation_of(&db)
                .unwrap()
                .is_some()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("dropped engine must release its store actor");
        self.a_service.configure_reader(config);
        write_root_binding(self.a_scratch.path(), TOKEN).unwrap();
        let started = std::time::Instant::now();
        let opened = call_with_busy_retry(
            &self.a_transport,
            RequestContext::unbounded(),
            request(1, "workspace.open", None, json!({
                "rootDir":self.a_scratch.path().to_string_lossy(),
                "workspaceId":WORKSPACE,
                "captureMode":"none",
                "reconcileCollections":false,
                "relay":{"baseUrl":self.relay.base_url,"bearerToken":BEARER,"allowInsecureLoopbackForTests":true}
            })),
        )
        .await;
        let elapsed = started.elapsed();
        self.a =
            serde_json::from_value(opened.expect("open workspace").result["workspace"].clone())
                .unwrap();
        elapsed
    }

    async fn pull(&mut self) -> Duration {
        let started = std::time::Instant::now();
        pull_materialize_and_commit(&self.a_transport, &self.a, &mut self.a_id, WORKSPACE).await;
        started.elapsed()
    }

    fn file(&self, index: usize) -> String {
        std::fs::read_to_string(self.a_scratch.path().join(&self.notes[index].0)).unwrap()
    }

    /// The text of every edit B sent for the note.
    fn projection(&self, index: usize) -> String {
        self.notes[index]
            .2
            .project(ContentKind::Richdoc)
            .unwrap()
            .content
    }

    /// Wait until sync holds exactly these notes. Recovery frees one by itself.
    async fn wait_for_held(&mut self, paths: &[String]) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while self.notice_paths_for(HELD).await != paths {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("recovery frees a held note without another sync");
    }

    /// Wait until A's file has every edit B sent for the note. Recovery drops
    /// the notice before it writes the file.
    async fn wait_for_file(&self, index: usize) {
        let path = self.a_scratch.path().join(&self.notes[index].0);
        let expected = self.projection(index);
        tokio::time::timeout(Duration::from_secs(20), async {
            while std::fs::read_to_string(&path).ok().as_ref() != Some(&expected) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("recovery writes the note it freed");
    }

    fn assert_files(&self, caught_up: bool) {
        for (index, (path, _, doc)) in self.notes.iter().enumerate() {
            let expected = if caught_up {
                let expected = doc.project(ContentKind::Richdoc).unwrap().content;
                assert!(expected.contains("Accepted remote edit"));
                expected
            } else {
                self.sessions_b[index].2.clone()
            };
            assert_eq!(self.file(index), expected, "{path}");
        }
    }

    fn pending_artifacts(&self) -> i64 {
        let db = Connection::open(engine_db_path(&self.a_scratch).unwrap()).unwrap();
        let sql = "SELECT COUNT(*) FROM ydoc_pending_artifacts";
        db.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    async fn notice_paths(&mut self) -> Vec<String> {
        self.notice_paths_for(RECOVERY_FAILURE).await
    }

    async fn notice_paths_for(&mut self, reason: &str) -> Vec<String> {
        let listed = call(
            &self.a_transport,
            &self.a,
            &mut self.a_id,
            "sync.refusalNotices",
            json!({"workspaceId":WORKSPACE}),
        )
        .await;
        let mut paths: Vec<String> = listed["notices"]
            .as_array()
            .unwrap()
            .iter()
            .map(|notice| {
                assert_eq!(notice["reason"], reason, "{notice}");
                notice["document"]["path"].as_str().unwrap().to_owned()
            })
            .collect();
        paths.sort();
        paths
    }

    async fn assert_a_notice_per_note(&mut self) {
        self.assert_a_notice_per_note_for(RECOVERY_FAILURE).await;
    }

    async fn assert_a_notice_per_note_for(&mut self, reason: &str) {
        let mut expected: Vec<String> =
            self.notes.iter().map(|(path, _, _)| path.clone()).collect();
        expected.sort();
        assert_eq!(self.notice_paths_for(reason).await, expected);
    }

    async fn assert_sync_continues(&mut self) {
        call(&self.b_transport,&self.b,&mut self.b_id,"versionedText.write",json!({"versionId":"main","objectId":"other","path":"other.md","text":"Later incoming work","momentId":"other-moment","origin":"api","nowMs":210})).await;
        self.push_on_b().await;
        self.pull().await;
        assert_eq!(
            std::fs::read_to_string(self.a_scratch.path().join("other.md")).unwrap(),
            "Later incoming work"
        );
    }

    async fn close(mut self) {
        call(
            &self.a_transport,
            &self.a,
            &mut self.a_id,
            "workspace.close",
            json!({}),
        )
        .await;
        call(
            &self.b_transport,
            &self.b,
            &mut self.b_id,
            "workspace.close",
            json!({}),
        )
        .await;
    }
}

async fn assert_reader_failure(reader_state: ReaderState) -> Notes {
    let mut notes = Notes::new(2, 0).await;
    let opened = notes.restart_a(reader_state).await;
    assert!(
        opened < Duration::from_secs(5),
        "open waits for no reader start: {opened:?}"
    );
    let pulled = notes.pull().await;
    assert!(
        pulled < Duration::from_secs(20),
        "a failing reader stalls the sync once, not once per note: {pulled:?}"
    );
    notes.assert_files(false);
    notes.assert_a_notice_per_note().await;
    assert_eq!(notes.pending_artifacts(), 2);
    notes.assert_sync_continues().await;
    notes
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_note_check_waits_for_a_new_reader() {
    let mut notes = assert_reader_failure(ReaderState::Unresponsive).await;
    let pulled = notes.pull().await;
    assert!(
        pulled < Duration::from_secs(5),
        "a sync checks no unchanged note again: {pulled:?}"
    );
    notes.assert_a_notice_per_note().await;
    notes.assert_files(false);
    install_cold_reader(
        &notes.a_scratch,
        &notes.reader_root,
        &notes.notes,
        ReaderState::Ready,
    )
    .await;
    notes.pull().await;
    notes.assert_files(true);
    assert!(notes.notice_paths().await.is_empty());
    assert_eq!(notes.pending_artifacts(), 0);
    notes.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_note_whose_check_cannot_finish_holds_only_itself() {
    let mut notes = Notes::new(0, 2).await;
    notes.restart_a(ReaderState::Unresponsive).await;
    notes.type_on_b(0..2).await;
    // A note A has never seen, which B has not saved either.
    let (note, session) = create_note(
        &notes.b_transport,
        &notes.b,
        &mut notes.b_id,
        &notes.b_scratch,
        2,
        false,
    )
    .await;
    let new_note = notes.a_scratch.path().join(&note.0);
    notes.notes.push(note);
    notes.sessions_b.push(session);
    notes.push_on_b().await;

    let pulled = notes.pull().await;
    assert!(
        pulled < Duration::from_secs(20),
        "a failing reader stalls the sync once, not once per note: {pulled:?}"
    );
    notes.assert_a_notice_per_note_for(HELD).await;
    notes.assert_sync_continues().await;
    notes.assert_a_notice_per_note_for(HELD).await;
    assert_eq!(notes.file(0), notes.sessions_b[0].2);
    assert_eq!(notes.file(1), notes.sessions_b[1].2);
    assert!(!new_note.exists());

    // B checked the note before it saved the file, so A takes that file.
    notes.save_on_b(0..1).await;
    notes.pull().await;
    assert_eq!(notes.file(0), notes.projection(0));
    let (second, third) = (notes.notes[1].0.clone(), notes.notes[2].0.clone());
    notes.wait_for_held(&[second, third]).await;
    assert_eq!(notes.file(1), notes.sessions_b[1].2);
    assert!(!new_note.exists());

    install_cold_reader(
        &notes.a_scratch,
        &notes.reader_root,
        &notes.notes[1..],
        ReaderState::Ready,
    )
    .await;
    notes.wait_for_held(&[]).await;
    for index in 0..3 {
        notes.wait_for_file(index).await;
    }
    notes.close().await;
}
