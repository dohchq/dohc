use super::*;
use dohc_engine_collab::{ContentKind, Lease, LocalAppend, Regime, Ydoc};

impl Fixture {
    pub(super) async fn open_document(&self, object: &str) -> (Lease, Ydoc) {
        self.open_document_with_elements(object, true).await
    }
    async fn open_document_with_elements(&self, object: &str, elements: bool) -> (Lease, Ydoc) {
        let key = DocKey::new(&self.ws, "main", object).unwrap();
        let lease = self.leases.acquire(&key).unwrap();
        let object = object.to_owned();
        let ws = self.ws.clone();
        let bytes = self
            .actor
            .run(move |store, cache| {
                let head = VersionedTextStore::new(store)
                    .read_text(&ws, "main", &format!("{object}.md"))?
                    .unwrap();
                let doc = Ydoc::wire();
                let seed = if elements {
                    doc.richdoc_wikilinks_for_test(&head.text)?
                } else {
                    doc.rewrite_content_to_markdown_preserving_source(
                        ContentKind::Richdoc,
                        &head.text,
                    )?
                };
                dohc_engine_collab::ensure_marker(
                    store,
                    &key,
                    ContentKind::Richdoc,
                    Regime::LocalOnly,
                    &NoFaults,
                    3,
                )?;
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &key,
                    &seed,
                    LocalAppend {
                        is_seed: true,
                        seed_source_sha256: Some(&head.blob_sha256),
                        ..Default::default()
                    },
                    &NoFaults,
                    3,
                    |_, _, _| Ok(()),
                )?;
                Ok(doc.encode_full_state())
            })
            .await
            .unwrap();
        let doc = Ydoc::wire();
        doc.apply(&bytes).unwrap();
        (lease, doc)
    }
    async fn document(&self, object: &str) -> Ydoc {
        let key = DocKey::new(&self.ws, "main", object).unwrap();
        let bytes = self
            .actor
            .run(move |store, _| {
                Ok(store
                    .read_with(|c| dohc_engine_collab::load_doc_in(c, &key))?
                    .encode_full_state())
            })
            .await
            .unwrap();
        let doc = Ydoc::wire();
        doc.apply(&bytes).unwrap();
        doc
    }
    async fn type_document(&self, object: &str, text: &str) {
        let update = self.document(object).await.richdoc_wikilinks_for_test(text);
        self.append_local(object, update.unwrap()).await;
    }
    /// Type letters the editor keeps as plain text, as it does a `[[link]]`.
    async fn type_letters(&self, object: &str, text: &str) {
        let update = self
            .document(object)
            .await
            .richdoc_plain_text_for_test(text);
        self.append_local(object, update.unwrap()).await;
    }
    async fn append_local(&self, object: &str, update: Vec<u8>) {
        let key = DocKey::new(&self.ws, "main", object).unwrap();
        self.actor
            .run(move |store, cache| {
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &key,
                    &update,
                    LocalAppend::default(),
                    &NoFaults,
                    8,
                    |_, _, _| Ok(()),
                )?;
                Ok(())
            })
            .await
            .unwrap();
    }
    async fn settle_document(&self, object: &str) {
        let config = super::super::super::reader_tests::fake_reader(&self.root, "witness-safe");
        self.actor
            .configure_reader_resolver(Arc::new(
                dohc_engine_collab::reader_resolver::ReaderResolver::new(Arc::new(
                    dohc_engine_reader::Reader::new(Some(config)),
                )),
            ))
            .await
            .unwrap();
        let key = DocKey::new(&self.ws, "main", object).unwrap();
        let path = format!("{object}.md");
        let root = self.root.to_path_buf();
        self.actor
            .run_with_reader_retry(move |store, cache| {
                assert!(super::super::super::link_documents::baseline(
                    store,
                    cache,
                    &root,
                    &key,
                    &path,
                    &CancellationToken::new(),
                    &(),
                    |_| true
                )?);
                Ok(())
            })
            .await
            .unwrap();
    }
    async fn undo_open(
        &self,
    ) -> Result<super::super::super::history_operations::HistoryUndoResult, RuntimeError> {
        let leases = self.leases.clone();
        self.actor
            .history_undo_in_turns(
                self.ws.clone(),
                OP.into(),
                format!("{}-undo", self.ws),
                None,
                self.root.to_path_buf(),
                Arc::new(NoFaults),
                10,
                [Arc::default(), self.serial.clone()],
                Arc::new(()),
                Some((Arc::new(move |key| leases.is_held(key)), Arc::new(|_| {}))),
                CancellationToken::new(),
            )
            .await
    }
    async fn undo_open_with_busy_retry(
        &self,
    ) -> Result<super::super::super::history_operations::HistoryUndoResult, RuntimeError> {
        retry_undo(&self.ws, || self.undo_open()).await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_open_rewrite_and_inverse_preserve_typing_labels_and_new_links() {
    let f = Fixture::new(3, 3).await;
    let (lease, _) = f.open_document("source-0000").await;
    let start = Instant::now();
    assert_eq!(
        f.pass("open-forward", Arc::new(NoFaults)).await.unwrap()["documents"],
        3
    );
    let forward_ns = start.elapsed().as_nanos();
    let projected = f
        .document("source-0000")
        .await
        .project(ContentKind::Richdoc)
        .unwrap()
        .content;
    assert!(projected.contains("[[new#part|label]] [[./new.md]] [old](new.md)"));
    assert!(
        f.leases
            .is_held(&DocKey::new(&f.ws, "main", "source-0000").unwrap())
    );
    let body = "typing [[new#part|edited label]] [[./new.md]] [old](new.md) [[new]]";
    f.type_document("source-0000", body).await;
    f.settle_document("source-0000").await;
    let start = Instant::now();
    let result = f.undo_open_with_busy_retry().await.unwrap();
    let undo_ns = start.elapsed().as_nanos();
    assert!(result.not_restored.is_empty());
    let expected = "typing [[old#part|edited label]] [[./old.md]] [old](old.md) [[new]]\n";
    assert_eq!(f.text("source-0000.md").await, expected);
    assert!(
        f.document("source-0000")
            .await
            .project(ContentKind::Richdoc)
            .unwrap()
            .content
            .contains(expected)
    );
    assert!(
        f.leases
            .is_held(&DocKey::new(&f.ws, "main", "source-0000").unwrap())
    );
    if let Ok(dir) = std::env::var("DOHC_LINK_REWRITE_EVIDENCE_DIR") {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            std::path::Path::new(&dir).join("open-turns.json"),
            json!({"forwardNs":forward_ns,"undoNs":undo_ns}).to_string(),
        )
        .unwrap();
    }
    drop(lease);
    f.close().await;
}

// A link typed into an open page just before the rename is in neither the
// page's saved text nor the link index yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rewrites_links_typed_into_an_open_page_before_they_are_saved() {
    let f = Fixture::new(0, 2).await;
    let (lease, _) = f.open_document("source-0000").await;
    let (other, _) = f.open_document("source-0001").await;
    f.type_letters("source-0000", "typed [[old]] and [it](old.md)")
        .await;
    f.type_letters("source-0001", "typed [[elsewhere]]").await;
    assert_eq!(f.text("source-0000.md").await, "no links");
    let result = f.pass("open-typed", Arc::new(NoFaults)).await.unwrap();
    assert_eq!(result["documents"], 1, "{result}");
    assert_eq!(result["complete"], true, "{result}");
    // An open page without a link to the renamed page is left unsaved.
    assert_eq!(f.text("source-0001.md").await, "no links");
    let projected = f
        .document("source-0000")
        .await
        .project(ContentKind::Richdoc)
        .unwrap()
        .content;
    assert!(
        projected.contains("typed [[new]] and [it](new.md)"),
        "{projected}"
    );
    drop((lease, other));
    f.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_update_and_history_moment_commit_or_roll_back_together() {
    for crash in 0..3 {
        let point = if crash == 1 {
            FaultPoint::StorageBeforePersist
        } else {
            FaultPoint::StorageAfterCommitBeforeAck
        };
        let mut f = Fixture::new(1, 1).await;
        let (lease, _) = f.open_document("source-0000").await;
        let ws = f.ws.clone();
        let root = f.root.to_path_buf();
        let before = f.document("source-0000").await.encode_state_vector();
        let committed = crash == 2;
        f.actor
            .run(move |store, cache| {
                let key = DocKey::new(&ws, "main", "source-0000")?;
                let after = BODY
                    .replace("old#part", "new#part")
                    .replace("./old.md", "./new.md");
                let edit = store
                    .read_with(|c| {
                        super::super::super::link_documents::prepare(c, &key, BODY, &after)
                    })?
                    .unwrap();
                let mut input = write(&ws, "source-0000", "source-0000.md", &after, "atomic-open");
                input.metadata_correlation_id = Some(OP.into());
                let fault = dohc_engine_testkit::ScriptedFaults::crash_at(point);
                if crash == 0 {
                    super::super::super::link_documents::CRASH_AFTER_APPEND.set(true);
                }
                let outcome = super::super::super::versioned::with_local_file_mutation_cache_reset(
                    cache,
                    || {
                        super::super::super::link_documents::write(
                            store,
                            &input,
                            &root,
                            &key,
                            &edit,
                            &hex_sha256(BODY.as_bytes()),
                            &|_| Ok(()),
                            fault.as_ref(),
                        )
                    },
                );
                assert!(matches!(outcome, Err(RuntimeError::OperationCrashed)));
                assert_eq!(fault.fired(), crash != 0);
                Ok(())
            })
            .await
            .unwrap();
        f.restart().await;
        let members = f
            .actor
            .history_operation(f.ws.clone(), OP.into())
            .await
            .unwrap()
            .moments;
        assert_eq!(members.len(), if committed { 2 } else { 1 });
        let doc = f.document("source-0000").await;
        assert_eq!(doc.encode_state_vector() != before, committed);
        assert_eq!(
            doc.project(ContentKind::Richdoc)
                .unwrap()
                .content
                .contains("[[new#part"),
            committed
        );
        drop(lease);
        f.close().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unmappable_open_inverse_is_not_restored_and_other_members_continue() {
    let f = Fixture::new(2, 2).await;
    f.pass("unmapped-inverse", Arc::new(NoFaults))
        .await
        .unwrap();
    f.publish().await;
    let (lease, _) = f.open_document_with_elements("source-0000", false).await;
    // An edit whose earlier part has not arrived leaves the page unmappable.
    let doc = f.document("source-0000").await;
    doc.apply(&doc.richdoc_plain_text_for_test("lost").unwrap())
        .unwrap();
    let later = doc.richdoc_plain_text_for_test("later").unwrap();
    f.append_local("source-0000", later).await;
    let result = f.undo_open().await;
    let request = format!("{}-undo", f.ws);
    let reasons = f
        .actor
        .run(move |store, _| {
            let reasons: String = store
                .read_with(|c| {
                    c.query_row(
                        "SELECT errors_json FROM history_undo_plans WHERE request_id=?1",
                        [request],
                        |r| r.get(0),
                    )
                    .optional()
                })
                .unwrap()
                .unwrap_or_default();
            Ok(reasons)
        })
        .await
        .unwrap();
    let restored = f.text("source-0001.md").await;
    let untouched = f.text("source-0000.md").await;
    drop(lease);
    f.close().await;
    let result = result.unwrap();
    assert_eq!(result.not_restored, ["source-0000.md"]);
    assert!(
        reasons.contains("document projection unavailable"),
        "{reasons}"
    );
    assert_eq!(restored, BODY);
    assert!(untouched.contains("[[new#part"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_inverse_restores_links_the_page_holds_as_letters() {
    let f = Fixture::new(2, 2).await;
    f.pass("letters-inverse", Arc::new(NoFaults)).await.unwrap();
    f.publish().await;
    let (lease, _) = f.open_document_with_elements("source-0000", false).await;
    let result = f.undo_open().await.unwrap();
    let projected = f
        .document("source-0000")
        .await
        .project(ContentKind::Richdoc)
        .unwrap()
        .content;
    let (open, other) = (
        f.text("source-0000.md").await,
        f.text("source-0001.md").await,
    );
    drop(lease);
    f.close().await;
    assert!(result.not_restored.is_empty());
    assert_eq!((open.as_str(), other.as_str()), (BODY, BODY));
    assert!(projected.contains("[[old#part"), "{projected}");
}

impl Fixture {
    async fn outside_head(&self, object: &str, text: &str, moment: &str) {
        let path = format!("{object}.md");
        let input = write(&self.ws, object, &path, text, moment);
        self.actor
            .run(move |store, _| {
                VersionedTextStore::new(store).write_text(&input, &NoFaults)?;
                Ok(())
            })
            .await
            .unwrap();
        std::fs::write(self.root.join(path), text).unwrap();
    }

    async fn rewrite_receipt(&self, request: &str) -> (bool, Value) {
        let receipt = Receipt {
            key: request.into(),
            binding: hex_sha256(json!([self.ws, OP, None::<String>]).to_string().as_bytes()),
        };
        self.actor
            .run(move |store, _| store.read_with(|conn| receipt.read(conn)))
            .await
            .unwrap()
            .unwrap()
    }

    async fn captured(&self, path: &str) {
        self.actor
            .offer_captured_link_rewrites(&self.ws, &[path.into()]);
        self.actor.retry_pending_link_rewrites(&self.ws).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn outside_retry_failure_keeps_pending_work_and_durable_progress() {
    for (point, nth) in [
        (FaultPoint::StorageBeforePersist, 4),
        (FaultPoint::StorageAfterCommitBeforeAck, 4),
        (FaultPoint::StorageAfterCommitBeforeAck, 5),
    ] {
        let f = Fixture::new(1, 1).await;
        let (lease, _) = f.open_document("source-0000").await;
        let outside = "agent prose [[old]]\n";
        std::fs::write(f.root.join("source-0000.md"), outside).unwrap();
        let faults = Arc::new(CrashNth {
            point,
            // Initial reserve/reply, retry reserve, then write and completion.
            nth,
            seen: AtomicUsize::new(0),
        });
        f.pass("outside-retry-fault", faults).await.unwrap();
        drop(lease);
        f.outside_head("source-0000", outside, "outside-before-fault")
            .await;
        f.captured("source-0000.md").await;
        assert_eq!(
            f.rewrite_receipt("outside-retry-fault").await.0,
            nth == 5 && point == FaultPoint::StorageAfterCommitBeforeAck
        );
        assert!(
            f.actor.link_rewrites.deferred.lock().unwrap()["outside-retry-fault"]
                .sources
                .contains_key("source-0000")
        );
        f.captured("source-0000.md").await;
        let (done, result) = f.rewrite_receipt("outside-retry-fault").await;
        assert!(done);
        assert_eq!(result["documents"], 1);
        assert_eq!(result["complete"], true);
        assert!(f.actor.link_rewrites.deferred.lock().unwrap().is_empty());
        assert_eq!(f.text("source-0000.md").await, "agent prose [[new]]\n");
        f.publish().await;
        f.undo().await.unwrap();
        assert_eq!(f.text("source-0000.md").await, outside);
        f.close().await;
    }
}
