use super::*;
use dohc_engine_collab::ydoc::{reading_body_sequence_here, writing_new_notes_in_format_two_here};
use dohc_engine_collab::{LeaseRegistry, LocalAppend, MarkerCreation, record_local_update};
use dohc_engine_domain::WriteText;
use dohc_engine_testkit::ScratchDir;

fn settled_local_note(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    (object_id, path): (&str, &str),
    text: &str,
) -> DocKey {
    let mut versions = VersionedTextStore::new(store);
    versions
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    versions
        .write_text(
            &WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: object_id.to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: format!("moment-{object_id}"),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    let key = DocKey::new("ws", "main", object_id).unwrap();
    let base = Ydoc::wire();
    base.rewrite_content_to_markdown(ContentKind::Richdoc, text)
        .unwrap();
    record_local_update(
        store,
        cache,
        &key,
        &base.encode_full_state(),
        LocalAppend {
            marker: Some(MarkerCreation {
                path: Some(path),
                content_kind: ContentKind::Richdoc,
                regime: Regime::LocalOnly,
            }),
            ..Default::default()
        },
        &NoFaults,
        12,
        |_, _, _| Ok(()),
    )
    .unwrap();
    let projected = base.project(ContentKind::Richdoc).unwrap().content;
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE ydoc_docs SET last_settled_sha=?1, pending_authors_json='[]' \
                 WHERE object_id=?2",
                params![hex_sha256(projected.as_bytes()), object_id],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    key
}

fn with_sync_identity(store: &mut EngineStore) {
    with_sync_identity_claimed(store, None);
}

fn with_sync_identity_claimed(store: &mut EngineStore, claim_state: Option<&str>) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR REPLACE INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms,claim_state) VALUES('ws','local','epoch','stream',1,?1)",
                [claim_state],
            )
            .map_err(StorageError::corrupt_public)
        })
        .unwrap();
}

#[test]
fn converting_a_note_forgets_only_its_writer_cache_entry() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut cache = WriterDocCache::new();
    let converted = settled_local_note(&mut store, &mut cache, ("object-a", "a.md"), "A note.\n");
    let open = settled_local_note(
        &mut store,
        &mut cache,
        ("object-b", "b.md"),
        "Another note.\n",
    );
    assert!(cache.contains_for_test(&converted));
    assert!(cache.contains_for_test(&open));
    cache.relay_vouches_format_two = true;
    let here = LeaseRegistry::new().scoped(scratch.path());
    let _editor = here.acquire(&open).unwrap();
    let pass = writing_new_notes_in_format_two_here(|| {
        reading_body_sequence_here(|| {
            convert_notes_on_store(
                &mut store,
                &mut cache,
                "ws",
                None,
                None,
                10,
                &here,
                Some(&HashSet::new()),
                scratch.path(),
                21,
            )
        })
    })
    .unwrap();
    assert_eq!(pass.converted, vec![converted.clone()]);
    assert_eq!(
        pass.skipped,
        vec![(open.clone(), "b.md".to_owned(), "open-here")]
    );
    assert!(!cache.contains_for_test(&converted));
    assert!(cache.contains_for_test(&open));
}

#[test]
fn a_workspace_no_relay_has_taken_converts_its_notes_without_a_relay() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut cache = WriterDocCache::new();
    let key = settled_local_note(&mut store, &mut cache, ("object-a", "a.md"), "A note.\n");
    with_sync_identity_claimed(&mut store, Some("pending"));
    let here = LeaseRegistry::new().scoped(scratch.path());
    let pass = writing_new_notes_in_format_two_here(|| {
        reading_body_sequence_here(|| {
            convert_notes_on_store(
                &mut store,
                &mut cache,
                "ws",
                None,
                None,
                10,
                &here,
                None,
                scratch.path(),
                21,
            )
        })
    })
    .unwrap();
    assert_eq!(pass.converted, vec![key]);
    assert_eq!(pass.skipped, Vec::new());
    let reopened = writing_new_notes_in_format_two_here(|| {
        reading_body_sequence_here(|| {
            ydoc_open_state_on_store(
                &mut store,
                &mut cache,
                "ws",
                30,
                true,
                None,
                "main",
                "a.md",
                Some(ContentKind::Richdoc),
                true,
                &crate::CancellationToken::new(),
            )
            .unwrap()
        })
    });
    assert_eq!(reopened.seed_schema_version, 2);
    assert_eq!(reopened.seed_content.as_deref(), Some("A note.\n"));
}

#[test]
fn a_local_note_too_large_for_format_two_stays_in_format_one_with_its_text() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut cache = WriterDocCache::new();
    let large = vec!["p"; 50_000].join("\n\n") + "\n";
    let key = settled_local_note(&mut store, &mut cache, ("object-a", "a.md"), &large);
    let here = LeaseRegistry::new().scoped(scratch.path());
    let pass = writing_new_notes_in_format_two_here(|| {
        reading_body_sequence_here(|| {
            convert_notes_on_store(
                &mut store,
                &mut cache,
                "ws",
                None,
                None,
                10,
                &here,
                None,
                scratch.path(),
                21,
            )
        })
    })
    .unwrap();
    assert_eq!(pass.converted, Vec::new());
    let [(unfit, path, Some(over))] = pass.does_not_fit.as_slice() else {
        panic!("{:?}", pass.does_not_fit);
    };
    assert_eq!((unfit, path.as_str()), (&key, "a.md"));
    assert!(over.used > over.max, "{over:?}");
    assert!(cache.contains_for_test(&key));
    let doc = store
        .read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))
        .unwrap();
    assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, large);
}

#[test]
fn a_synced_note_keeps_its_format_until_its_relay_vouches_for_format_two() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut cache = WriterDocCache::new();
    let key = settled_local_note(&mut store, &mut cache, ("object-a", "a.md"), "A note.\n");
    with_sync_identity(&mut store);
    let here = LeaseRegistry::new().scoped(scratch.path());
    let mut convert = |cache: &mut WriterDocCache| {
        writing_new_notes_in_format_two_here(|| {
            reading_body_sequence_here(|| {
                convert_notes_on_store(
                    &mut store,
                    cache,
                    "ws",
                    None,
                    None,
                    10,
                    &here,
                    Some(&HashSet::new()),
                    scratch.path(),
                    21,
                )
            })
        })
        .unwrap()
    };
    let waiting = convert(&mut cache);
    assert_eq!(waiting.converted, Vec::new());
    assert_eq!(
        waiting.skipped,
        vec![(key.clone(), "a.md".to_owned(), "local-new-notes-format-one")]
    );
    assert!(cache.contains_for_test(&key));
    cache.relay_vouches_format_two = true;
    assert_eq!(convert(&mut cache).converted, vec![key]);
}

#[test]
fn a_replicating_workspace_without_a_relay_check_is_refused() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut cache = WriterDocCache::new();
    settled_local_note(&mut store, &mut cache, ("object-a", "a.md"), "A note.\n");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES('ws','local','epoch','stream',1);
                 INSERT INTO sync_relay_push_state(workspace_id,origin_id,pushed_seq) VALUES('ws','local',0);",
            )
            .map_err(StorageError::corrupt_public)
        })
        .unwrap();
    let changes = |store: &EngineStore| {
        store
            .read_with(|conn| Ok::<_, StorageError>(conn.total_changes()))
            .unwrap()
    };
    let before = changes(&store);
    let here = LeaseRegistry::new().scoped(scratch.path());
    let pass = reading_body_sequence_here(|| {
        convert_notes_on_store(
            &mut store,
            &mut cache,
            "ws",
            None,
            None,
            10,
            &here,
            None,
            scratch.path(),
            21,
        )
    });
    assert!(matches!(
        pass,
        Err(RuntimeError::NoteConversionRelayUnchecked)
    ));
    assert_eq!(changes(&store), before);
}

#[test]
fn a_synced_note_is_seeded_in_format_two_only_while_its_relay_vouches_for_it() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut versions = VersionedTextStore::new(&mut store);
    versions
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    versions
        .write_text(
            &WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "object-a".to_owned(),
                path: "a.md".to_owned(),
                text: "A note.\n".to_owned(),
                moment_id: "moment-a".to_owned(),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    let seeded_in = |store: &mut EngineStore, cache: &mut WriterDocCache| {
        writing_new_notes_in_format_two_here(|| {
            reading_body_sequence_here(|| {
                ydoc_open_state_on_store(
                    store,
                    cache,
                    "ws",
                    20,
                    true,
                    None,
                    "main",
                    "a.md",
                    Some(ContentKind::Richdoc),
                    true,
                    &crate::CancellationToken::new(),
                )
                .unwrap()
                .seed_schema_version
            })
        })
    };
    let mut cache = WriterDocCache::new();
    assert_eq!(seeded_in(&mut store, &mut cache), 2);
    with_sync_identity_claimed(&mut store, Some("pending"));
    assert_eq!(seeded_in(&mut store, &mut cache), 2);
    with_sync_identity(&mut store);
    assert_eq!(seeded_in(&mut store, &mut cache), 1);
    cache.relay_vouches_format_two = true;
    assert_eq!(seeded_in(&mut store, &mut cache), 2);
    assert_eq!(seeded_in(&mut store, &mut WriterDocCache::new()), 1);
    cache.relay_vouches_format_two = false;
    assert_eq!(seeded_in(&mut store, &mut cache), 1);
}

#[test]
fn a_note_opened_before_capture_records_its_file_starts_in_the_format_a_recorded_one_seeds_in() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut versions = VersionedTextStore::new(&mut store);
    versions
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    versions
        .write_text(
            &WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "object-recorded".to_owned(),
                path: "recorded.md".to_owned(),
                text: String::new(),
                moment_id: "moment-recorded".to_owned(),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    with_sync_identity(&mut store);
    let mut first_state = |cache: &mut WriterDocCache, path: &str, kind: ContentKind| {
        writing_new_notes_in_format_two_here(|| {
            reading_body_sequence_here(|| {
                ydoc_open_state_on_store(
                    &mut store,
                    cache,
                    "ws",
                    20,
                    false,
                    None,
                    "main",
                    path,
                    Some(kind),
                    false,
                    &crate::CancellationToken::new(),
                )
                .unwrap()
                .first_state_schema_version()
            })
        })
    };
    let mut cache = WriterDocCache::new();
    assert_eq!(
        first_state(&mut cache, "recorded.md", ContentKind::Richdoc),
        None
    );
    assert_eq!(
        first_state(&mut cache, "unrecorded.md", ContentKind::Richdoc),
        None
    );
    cache.relay_vouches_format_two = true;
    assert_eq!(
        first_state(&mut cache, "recorded.md", ContentKind::Richdoc),
        Some(2)
    );
    assert_eq!(
        first_state(&mut cache, "unrecorded.md", ContentKind::Richdoc),
        Some(2)
    );
    assert_eq!(
        first_state(&mut cache, "unrecorded.excalidraw", ContentKind::Scene),
        None
    );
}

#[test]
fn a_note_with_a_lineage_and_no_head_keeps_the_format_of_its_lineage() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&scratch.path().join("engine.db"), 0).unwrap();
    let mut cache = WriterDocCache::new();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    let object_id = derive_capture_object_id("ws", "main", "draft.md");
    let key = DocKey::new("ws", "main", object_id).unwrap();
    let draft = Ydoc::wire();
    draft
        .rewrite_content_to_markdown(ContentKind::Richdoc, "A draft.\n")
        .unwrap();
    record_local_update(
        &mut store,
        &mut cache,
        &key,
        &draft.encode_full_state(),
        LocalAppend {
            marker: Some(MarkerCreation {
                path: Some("draft.md"),
                content_kind: ContentKind::Richdoc,
                regime: Regime::LocalOnly,
            }),
            ensure_parent_row: true,
            ..Default::default()
        },
        &NoFaults,
        12,
        |_, _, _| Ok(()),
    )
    .unwrap();
    cache.relay_vouches_format_two = true;
    let state = writing_new_notes_in_format_two_here(|| {
        reading_body_sequence_here(|| {
            ydoc_open_state_on_store(
                &mut store,
                &mut cache,
                "ws",
                20,
                false,
                None,
                "main",
                "draft.md",
                Some(ContentKind::Richdoc),
                false,
                &crate::CancellationToken::new(),
            )
            .unwrap()
        })
    });
    assert!(state.lineage_existing);
    assert_eq!(state.head_blob_sha256, None);
    assert_eq!(state.first_state_schema_version(), None);
}
