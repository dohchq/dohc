use crate::rpc::test_common as common;

use super::*;
use dohc_engine_domain::{
    DomainError, RenameTextFile, VersionedTextStore, WriteText, write_text_in_tx,
};
use dohc_engine_protocol::{
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::Request,
};
use dohc_engine_runtime::actor::LinkDrainHold;
use dohc_engine_storage::{EngineStore, NoFaults};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::time::Duration;

const WS: &str = "rewrite-rpc";
const OP: &str = "dohc-operation:rpc-rename";
const BODY: &str = "[[old#part|label]] [[./old.md]] [old](old.md)\n";

fn write(object: &str, path: &str, text: &str, moment: &str) -> WriteText {
    WriteText {
        workspace_id: WS.into(),
        version_id: "main".into(),
        object_id: object.into(),
        path: path.into(),
        text: text.into(),
        moment_id: moment.into(),
        request_id: None,
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 1,
    }
}

fn workspace() -> (ScratchDir, EngineStore) {
    let root = ScratchDir::new().unwrap();
    let binding = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    crate::root_binding::write_root_binding(&root, binding).unwrap();
    let db = engine_db_path(&root).unwrap();
    let mut store = EngineStore::open(&db, 1).unwrap();
    store.bind_root_token(binding, &NoFaults).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    (root, store)
}

fn seed_target(root: &ScratchDir, mut store: EngineStore) {
    VersionedTextStore::new(&mut store)
        .write_text(
            &write("target", "old.md", "target body", "seed-target"),
            &NoFaults,
        )
        .unwrap();
    std::fs::write(root.join("old.md"), "target body").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) \
                 SELECT workspace_id,version_id,object_id,1 FROM snapshots WHERE workspace_id=?1 \
                 ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1",
                [WS],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();
}

struct RewriteFixture {
    service: Arc<EngineService>,
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    open: Arc<OpenWorkspace>,
    probe: capture_driver::CaptureApplyProbe,
    root: ScratchDir,
}

impl RewriteFixture {
    // Stop background capture and wait for any in-flight apply. Each test
    // decides when to let the actor drain pending links.
    async fn open(root: ScratchDir) -> (Self, LinkDrainHold) {
        let probe = capture_driver::CaptureApplyProbe::default();
        let service = Arc::new(EngineService::with_capture_apply_probe_for_harness(
            probe.clone(),
        ));
        let transport = InProcessTransport::new(service.clone());
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({"rootDir":root.to_string_lossy(),"workspaceId":WS}),
            )
            .await
            .unwrap();
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let open = service.open(Some(&handle)).unwrap();
        let links_hold = open.actor.hold_link_drain();
        lock(&open.capture).as_ref().unwrap().request_shutdown();
        drop(open.capture_apply_gate.lock().await);
        (
            Self {
                service,
                transport,
                handle,
                open,
                probe,
                root,
            },
            links_hold,
        )
    }

    async fn renamed(bodies: &[&str]) -> (Self, LinkDrainHold) {
        let (root, mut store) = workspace();
        store
            .write_with(&NoFaults, |tx| -> Result<(), DomainError> {
                for (i, &body) in bodies.iter().enumerate() {
                    let object = format!("source-{i:04}");
                    let path = format!("{object}.md");
                    write_text_in_tx(tx, &write(&object, &path, body, &format!("seed-{i}")))?;
                    std::fs::write(root.join(path), body).unwrap();
                }
                write_text_in_tx(tx, &write("target", "old.md", "target body", "seed-target"))?;
                tx.execute(
                    "INSERT INTO link_pending(workspace_id,version_id,object_id,queued_at_ms) \
                     SELECT workspace_id,version_id,object_id,1 FROM snapshots \
                     WHERE workspace_id=?1 AND version_id='main' \
                     ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET revision=revision+1",
                    [WS],
                )
                .unwrap();
                Ok(())
            })
            .unwrap();
        std::fs::write(root.join("old.md"), "target body").unwrap();
        drop(store);
        let (fixture, links_hold) = Self::open(root).await;
        fixture.rename(2).await;
        (fixture, links_hold)
    }

    async fn rename(&self, now_ms: i64) {
        std::fs::rename(self.root.join("old.md"), self.root.join("new.md")).unwrap();
        self.open
            .actor
            .versioned_text_rename(
                RenameTextFile {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    from_path: "old.md".into(),
                    to_path: "new.md".into(),
                    moment_id: "rename".into(),
                    request_id: None,
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: Some(OP.into()),
                    author_json: None,
                    now_ms,
                },
                self.open.root.clone(),
                Arc::new(self.service.self_writes.scoped(&self.open.root)),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    async fn text_at(&self, path: &str) -> String {
        self.open
            .actor
            .versioned_text_read(
                WS.into(),
                "main".into(),
                path.into(),
                CancellationToken::new(),
            )
            .await
            .unwrap()
            .unwrap()
            .text
    }

    async fn rpc(&self, method: &str, key: &str) -> Value {
        let request = Request {
            id: 100,
            method: method.into(),
            workspace: Some(self.handle.clone()),
            deadline_ms: None,
            idempotency_key: Some(key.into()),
            progress: false,
            params: json!({"operationId":OP}),
        };
        common::retry_engine_store_busy(|| {
            self.transport
                .call(RequestContext::unbounded(), request.clone())
        })
        .await
        .unwrap_or_else(|error| panic!("{method}: {error:?}"))
        .result
    }

    // A committed Undo can defer placement after a lock refusal.
    async fn undo_until_placed(&self, key: &str, timeout: Duration) {
        tokio::time::timeout(timeout, async {
            while self.rpc("history.undo", key).await["materialized"] != true {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("committed Undo placement must finish");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn markdown_hold_link_rename_reports_unchecked_and_undo_completes_safe_and_pristine_peers() {
    use dohc_engine_collab::{ContentKind, DocKey, Regime};
    let (root, mut store) = workspace();
    let db = engine_db_path(&root).unwrap();
    let nested = "- parent\n  - child\n\n[[old#part|label]] [[./old.md]]\n".to_owned();
    for (object, source) in [
        ("held", nested.as_str()),
        ("pristine", nested.as_str()),
        ("safe", BODY),
    ] {
        let path = format!("{object}.md");
        VersionedTextStore::new(&mut store)
            .write_text(
                &write(object, &path, source, &format!("seed-{object}")),
                &NoFaults,
            )
            .unwrap();
        std::fs::write(root.join(&path), source).unwrap();
    }
    seed_target(&root, store);
    let modified = std::fs::metadata(root.join("held.md"))
        .unwrap()
        .modified()
        .unwrap();
    let (f, _links_hold) = RewriteFixture::open(root).await;
    f.open
        .actor
        .configure_reader_resolver(Arc::new(
            dohc_engine_collab::reader_resolver::ReaderResolver::new(Arc::new(
                dohc_engine_reader::Reader::new(Some(
                    crate::rpc::markdown_recovery::tests::witness_reader(&f.root, "witness-unsafe"),
                )),
            )),
        ))
        .await
        .unwrap();
    // These are live edits at rename time. Persisting them before workspace
    // open would also ask startup recovery to save the notes.
    for object in ["held", "pristine"] {
        let path = format!("{object}.md");
        let source = nested.as_str();
        let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
        doc.format_two_wikilinks_for_test(source).unwrap();
        let projection = doc.project(ContentKind::Richdoc).unwrap();
        let canonical = projection.content.clone();
        assert_eq!(
            doc.settled_markdown(projection, || Ok::<_, ()>(Some(source.to_owned())), None)
                .unwrap()
                .content,
            source,
            "{canonical:?}"
        );
        if object == "held" {
            doc.richdoc_append_paragraph("Accepted edit awaiting a safe baseline");
        }
        f.open
            .actor
            .ydoc_record_update(
                DocKey::new(WS, "main", object).unwrap(),
                path.clone(),
                ContentKind::Richdoc,
                Regime::LocalOnly,
                doc.encode_full_state(),
                None,
                None,
                None,
                false,
                None,
                None,
                2,
                Arc::new(NoFaults),
                CancellationToken::new(),
                None,
            )
            .await
            .unwrap();
        f.service
            .ydoc_open(
                &RequestContext::unbounded(),
                Some(f.handle.clone()),
                json!({"versionId":"main","path":path,"contentKind":"richdoc"}),
                101,
            )
            .await
            .unwrap();
    }
    f.rename(3).await;
    let forward = f.rpc("history.rewriteLinks", "forward-held").await;
    assert_eq!(forward["uncheckedCount"], 1, "{forward}");
    assert_eq!(forward["complete"], false);
    assert_eq!(forward["documents"], 2);
    assert_eq!(
        std::fs::read_to_string(f.root.join("held.md")).unwrap(),
        nested
    );
    assert_eq!(
        std::fs::metadata(f.root.join("held.md"))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
    let safe = f.text_at("safe.md").await;
    let pristine = f.text_at("pristine.md").await;
    assert!(safe.contains("new.md"));
    assert!(pristine.starts_with("- parent\n  - child\n"));
    assert!(pristine.contains("new.md"));
    {
        let reader = EngineStore::open_read_only(&db).unwrap();
        let held =
            dohc_engine_collab::load_persisted(&reader, &DocKey::new(WS, "main", "held").unwrap())
                .unwrap()
                .unwrap()
                .doc;
        assert!(
            held.project(ContentKind::Richdoc)
                .unwrap()
                .content
                .contains("Accepted edit awaiting a safe baseline")
        );
        let jobs: i64 = reader
            .read_with(|conn| {
                conn.query_row(
                    "SELECT count(*) FROM materialization_jobs WHERE target_path='held.md'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(jobs, 0);
        let owed = reader
            .read_with(|conn| dohc_engine_collab::markdown_write_obligations::pending_in(conn, WS))
            .unwrap();
        assert_eq!(owed.len(), 1);
        assert_eq!(
            owed[0].kind,
            dohc_engine_collab::markdown_write_obligations::Kind::LinkBaseline
        );
    }
    let undone = f.rpc("history.undo", "undo-held").await;
    assert_eq!(undone["notRestored"], json!([]));
    f.undo_until_placed("undo-held", Duration::from_secs(30))
        .await;
    for (path, expected) in [
        ("held.md", nested.as_str()),
        ("pristine.md", nested.as_str()),
        ("safe.md", BODY),
    ] {
        assert_eq!(f.text_at(path).await, expected);
        assert_eq!(
            std::fs::read_to_string(f.root.join(path)).unwrap(),
            expected
        );
    }
    assert_eq!(
        std::fs::metadata(f.root.join("held.md"))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
    f.service.workspace_close(Some(f.handle)).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn link_rename_and_undo_rewrite_an_open_note_whose_file_kept_an_outside_save() {
    use dohc_engine_collab::{
        ContentKind, DocKey, LocalAppend, MarkerCreation, Regime, WriterDocCache,
    };
    let (root, mut store) = workspace();
    // The note cannot hold the link around the code, so it keeps the file
    // as its source; the strict rule refuses that file.
    let links = "See [[old]] here\n";
    let before = format!("Run [`npm install`](https://example.com) first\n\n{links}");
    let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    doc.format_two_wikilinks_for_test(&format!("Run `npm install` first\n\n{links}"))
        .unwrap();
    doc.preserve_folded_markdown_source(&before).unwrap();
    let projection = doc.project(ContentKind::Richdoc).unwrap();
    assert_eq!(doc.preserved_markdown_source(&projection.content), None);
    assert_eq!(
        doc.settled_markdown(projection, || Ok::<_, ()>(Some(before.clone())), None)
            .unwrap()
            .content,
        before
    );
    VersionedTextStore::new(&mut store)
        .write_text(&write("kept", "kept.md", &before, "seed-kept"), &NoFaults)
        .unwrap();
    std::fs::write(root.join("kept.md"), &before).unwrap();
    dohc_engine_collab::record_local_update(
        &mut store,
        &mut WriterDocCache::new(),
        &DocKey::new(WS, "main", "kept").unwrap(),
        &doc.encode_full_state(),
        LocalAppend {
            marker: Some(MarkerCreation {
                path: Some("kept.md"),
                content_kind: ContentKind::Richdoc,
                regime: Regime::LocalOnly,
            }),
            ..Default::default()
        },
        &NoFaults,
        2,
        |_, _, _| Ok(()),
    )
    .unwrap();
    seed_target(&root, store);
    let (f, _links_hold) = RewriteFixture::open(root).await;
    f.service
        .ydoc_open(
            &RequestContext::unbounded(),
            Some(f.handle.clone()),
            json!({"versionId":"main","path":"kept.md","contentKind":"richdoc"}),
            101,
        )
        .await
        .unwrap();
    f.rename(3).await;
    let forward = f.rpc("history.rewriteLinks", "forward-kept").await;
    assert_eq!(forward["uncheckedCount"], 0, "{forward}");
    assert_eq!(forward["documents"], 1, "{forward}");
    assert_eq!(
        f.text_at("kept.md").await,
        "Run [`npm install`](https://example.com) first\n\nSee [[new]] here\n"
    );
    let undone = f.rpc("history.undo", "undo-kept").await;
    assert_eq!(undone["notRestored"], json!([]), "{undone}");
    f.undo_until_placed("undo-kept", Duration::from_secs(30))
        .await;
    assert_eq!(f.text_at("kept.md").await, before);
    assert_eq!(
        std::fs::read_to_string(f.root.join("kept.md")).unwrap(),
        before
    );
    f.service.workspace_close(Some(f.handle)).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_undo_keeps_unpublished_forward_and_later_edit_jobs_out_of_capture() {
    let (f, _links_hold) = RewriteFixture::renamed(&[BODY, "no links"]).await;
    let db = engine_db_path(&f.root).unwrap();
    // Queue Undo ahead of the publisher to exercise the unpublished-debt branch.
    let capture = f.open.capture_apply_gate.clone().lock_owned().await;
    let undo = f.rpc("history.undo", "undo");
    tokio::pin!(undo);
    std::future::poll_fn(|cx| {
        assert!(std::future::Future::poll(undo.as_mut(), cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    let forward = f.rpc("history.rewriteLinks", "forward").await;
    assert_eq!(forward["documents"], 1);
    assert_eq!(forward["complete"], true);
    let text = f.text_at("source-0000.md").await;
    let mut input = write(
        "source-0000",
        "source-0000.md",
        &format!("{} later typing\n", text.trim_end()),
        "later-edit",
    );
    input.now_ms = now_ms().unwrap() + 1;
    let crash = dohc_engine_testkit::ScriptedFaults::crash_at(
        dohc_engine_storage::FaultPoint::StorageAfterCommitBeforeAck,
    );
    let result = f
        .open
        .actor
        .versioned_text_publish(
            input,
            f.open.root.clone(),
            dohc_engine_runtime::WriteConditions::default(),
            None,
            Arc::new(f.service.self_writes.scoped(&f.open.root)),
            crash.clone(),
            CancellationToken::new(),
        )
        .await;
    assert!(crash.fired());
    assert!(matches!(result, Err(RuntimeError::OperationCrashed)));
    let jobs = f
        .open
        .actor
        .history_operation_pending_jobs(WS.into(), OP.into())
        .await
        .unwrap();
    assert_eq!(jobs.len(), 2);
    assert_eq!(
        std::fs::read_to_string(f.root.join("source-0000.md")).unwrap(),
        BODY
    );
    f.probe.pause_next_undo_placement();
    drop(capture);
    let undone = undo.await;
    tokio::time::timeout(
        Duration::from_secs(30),
        f.probe.wait_until_undo_placement_paused(),
    )
    .await
    .unwrap();
    assert_eq!(undone["momentCount"], 2);
    assert_eq!(undone["notRestored"], json!([]));
    let observer = EngineStore::open_read_only(&db).unwrap();
    let statuses: Vec<String> = observer.read_with(|conn| {
        let keys = serde_json::to_string(&jobs).unwrap();
        conn.prepare("SELECT status FROM materialization_jobs WHERE job_id IN (SELECT value FROM json_each(?1))")?
            .query_map([keys],|r|r.get(0))?.collect::<Result<_,_>>()
    }).unwrap();
    assert_eq!(
        statuses,
        vec!["cancelled"; jobs.len()],
        "RPC must cancel the whole unpublished chain without publishing or false conflicts"
    );
    let restored = f.text_at("source-0000.md").await;
    assert_eq!(restored, format!("{} later typing\n", BODY.trim_end()));
    assert_eq!(
        std::fs::read_to_string(f.root.join("source-0000.md")).unwrap(),
        BODY,
        "final placement is paused; RPC never wrote the forward bytes"
    );
    f.probe.release_undo_placement();
    f.undo_until_placed("undo", Duration::from_secs(60)).await;
    assert_eq!(
        std::fs::read_to_string(f.root.join("source-0000.md")).unwrap(),
        restored
    );
    assert_eq!(
        std::fs::read_to_string(f.root.join("source-0001.md")).unwrap(),
        "no links"
    );
    f.service
        .workspace_close(Some(f.handle.clone()))
        .await
        .unwrap();
}

#[path = "link_rewrite_open_rpc_tests.rs"]
mod open_documents;
