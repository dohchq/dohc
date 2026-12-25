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
