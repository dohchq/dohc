use super::*;

#[test]
fn excessive_quote_depth_is_held_in_both_collection_capture_routes() {
    for batched in [false, true] {
        let scratch = ScratchDir::new().unwrap();
        let supervisor = WorkspaceSupervisor::new();
        let (db, mut sink) = sink_for(&scratch, &supervisor);
        let path = "tasks/empty.md";
        write_file(
            scratch.path(),
            "tasks/collection.yaml",
            b"fields:\n  Title:\n    type: text\n",
        );
        write_file(scratch.path(), path, b"");
        ingest(&mut sink, "tasks/collection.yaml").unwrap();
        ingest(&mut sink, path).unwrap();
        sink.reconcile_collections_observed(None).unwrap();
        seed_captured_richdoc_lineage(&sink, path);
        let conn = Connection::open(&db).unwrap();
        let completed = format!(
            "---\nTitle: Completed\n---\n{} too deep\n",
            "> ".repeat(121)
        );
        let completed = completed.as_bytes();
        write_file(scratch.path(), path, completed);
        if batched {
            write_file(scratch.path(), "tasks/sibling.md", b"Sibling\n");
            let ops = [path, "tasks/sibling.md"].map(|path| CaptureOp::Ingest {
                path: path.into(),
                size: 0,
                sha256: "advisory-sha".into(),
                media_type: "text/markdown",
                mtime_ms: 0,
                reason: IngestReason::Added,
            });
            let BatchIngestResult::Committed(results) = sink.ingest_batch(&ops).unwrap() else {
                panic!("batch must return per-file outcomes");
            };
            assert!(matches!(results[0], Ok(IngestOutcome::Held { .. })));
            assert!(matches!(results[1], Ok(IngestOutcome::Captured { .. })));
        } else {
            assert!(matches!(
                ingest(&mut sink, path),
                Ok(IngestOutcome::Held { .. })
            ));
        }
        let hold: (String, String) = conn
            .query_row(
                "SELECT path, observed_sha256 FROM capture_file_holds WHERE workspace_id=?1",
                [WORKSPACE_ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(hold, (path.to_owned(), hex_sha256(completed)));
        assert_eq!(snapshot(&db, path).unwrap().text, "");
        assert_eq!(std::fs::read(scratch.path().join(path)).unwrap(), completed);
        drop(conn);
        drop(sink);
        supervisor.close(&db).unwrap();
    }
}

fn enable_sync_for_collection_test(db: &Path) {
    let connection = Connection::open(db).expect("open collection test database");
    connection
        .execute(
            "INSERT INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'local-origin', 'epoch', 'stream', 1)",
            [WORKSPACE_ID],
        )
        .expect("seed collection test sync identity");
    connection
        .execute(
            "INSERT INTO sync_relay_push_state (workspace_id, origin_id, pushed_seq) \
                 VALUES (?1, 'local-origin', 0)",
            [WORKSPACE_ID],
        )
        .expect("enable collection test sync");
}

fn adopted_record_id(db: &Path, path: &str) -> String {
    let (record_id, state) = collection_record(db, path).expect("record binding");
    assert_eq!(state, "adopted");
    let record_id = record_id.expect("adopted record id");
    assert!(is_record_id(&record_id), "WP1 record id format");
    record_id
}

fn query_collection(db: &Path, path: &str, resolve_relations: bool) -> CollectionQueryResult {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            query_collection_records(
                conn,
                WORKSPACE_ID,
                path,
                &CollectionQuery {
                    resolve_relations,
                    ..CollectionQuery::default()
                },
            )
        })
        .expect("query collection")
        .expect("collection exists")
}

fn get_record(db: &Path, collection_path: &str, record_id: &str) -> CollectionRecordDetails {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            get_collection_record(conn, WORKSPACE_ID, collection_path, record_id, 100, None)
        })
        .expect("get collection record")
        .expect("record exists")
}

fn collection_status(db: &Path, path: &str) -> Option<(String, String)> {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT schema_status, degradation_reasons_json FROM collections \
                     WHERE workspace_id = ?1 AND version_id = ?2 AND collection_path = ?3",
                [WORKSPACE_ID, VERSION_ID, path],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
        })
        .expect("collection status")
}

fn indexed_collection_field(
    db: &Path,
    path: &str,
    field: &str,
) -> Option<(String, String, Option<String>)> {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT f.value_json,f.validation_status,f.validation_reason_json \
                     FROM collection_record_fields f \
                     JOIN collection_records r ON r.workspace_id=f.workspace_id \
                       AND r.version_id=f.version_id AND r.record_id=f.record_id \
                     WHERE r.workspace_id=?1 AND r.version_id=?2 AND r.file_path=?3 \
                       AND f.field_name=?4",
                rusqlite::params![WORKSPACE_ID, VERSION_ID, path, field],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
        })
        .expect("indexed collection field")
}

fn relation_edge_count(db: &Path, source_path: &str, field: &str, target: &str) -> i64 {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM collection_relation_edges e \
                     JOIN collection_records r ON r.workspace_id=e.workspace_id \
                       AND r.version_id=e.version_id AND r.record_id=e.source_record_id \
                     WHERE r.workspace_id=?1 AND r.version_id=?2 AND r.file_path=?3 \
                       AND e.field_name=?4 AND e.target_record_id=?5",
                rusqlite::params![WORKSPACE_ID, VERSION_ID, source_path, field, target],
                |row| row.get(0),
            )
        })
        .expect("relation edge count")
}

fn ydoc_update_count(db: &Path, path: &str) -> i64 {
    let store = EngineStore::open(db, 100).expect("reopen store");
    ydoc_update_count_from_store(&store, path)
}

fn ydoc_update_count_from_store(store: &EngineStore, path: &str) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM ydoc_updates u \
                     JOIN collection_records r ON r.workspace_id = u.workspace_id \
                       AND r.version_id = u.version_id AND r.object_id = u.object_id \
                     WHERE r.workspace_id = ?1 AND r.version_id = ?2 AND r.file_path = ?3",
                [WORKSPACE_ID, VERSION_ID, path],
                |row| row.get(0),
            )
        })
        .expect("Y.Doc update count")
}

#[derive(Clone, Copy, Debug)]
enum GeneratedFrontmatter {
    None,
    Valid,
    Malformed,
}

#[derive(Clone, Debug)]
struct GeneratedAdoptionCase {
    markdown: String,
    frontmatter: GeneratedFrontmatter,
    first_line_len: Option<usize>,
    line_ending: &'static str,
    replicated: bool,
    id_collision_copy: bool,
}

impl GeneratedAdoptionCase {
    fn expected_adoption(&self, record_id: &str) -> Option<String> {
        match self.frontmatter {
            GeneratedFrontmatter::Malformed => None,
            GeneratedFrontmatter::Valid => {
                let first_line_len = self.first_line_len.expect("frontmatter opener");
                let mut adopted = String::with_capacity(
                    self.markdown.len() + RECORD_ID_FRONTMATTER_KEY.len() + record_id.len() + 3,
                );
                adopted.push_str(&self.markdown[..first_line_len]);
                adopted.push_str(RECORD_ID_FRONTMATTER_KEY);
                adopted.push_str(": ");
                adopted.push_str(record_id);
                adopted.push_str(self.line_ending);
                adopted.push_str(&self.markdown[first_line_len..]);
                Some(adopted)
            }
            GeneratedFrontmatter::None => {
                let mut adopted = String::new();
                adopted.push_str("---");
                adopted.push_str(self.line_ending);
                adopted.push_str(RECORD_ID_FRONTMATTER_KEY);
                adopted.push_str(": ");
                adopted.push_str(record_id);
                adopted.push_str(self.line_ending);
                adopted.push_str("---");
                if !self.markdown.is_empty() {
                    adopted.push_str(self.line_ending);
                    adopted.push_str(self.line_ending);
                    adopted.push_str(&self.markdown);
                }
                Some(adopted)
            }
        }
    }
}

fn collection_adoption_cases() -> impl Strategy<Value = GeneratedAdoptionCase> {
    (
        0u8..3,
        prop::bool::ANY,
        0u8..3,
        0u8..3,
        any::<bool>(),
        any::<i32>(),
        prop::collection::vec(
            any::<char>().prop_filter("body line content", |character| {
                !matches!(character, '\r' | '\n')
            }),
            0..96,
        ),
        prop::collection::vec(
            any::<char>().prop_filter("table cell line content", |character| {
                !matches!(character, '\r' | '\n')
            }),
            0..32,
        ),
        prop::bool::ANY,
        prop::bool::ANY,
        prop::bool::ANY,
    )
        .prop_map(
            |(
                frontmatter_kind,
                crlf,
                opener_whitespace,
                closer_whitespace,
                done,
                estimate,
                paragraph_chars,
                cell_chars,
                trailing_newline,
                replicated,
                id_collision_copy,
            )| {
                let line_ending = if crlf { "\r\n" } else { "\n" };
                let whitespace = |kind| match kind {
                    0 => "",
                    1 => " ",
                    _ => "\t",
                };
                let paragraph: String = paragraph_chars.into_iter().collect();
                let cell: String = cell_chars.into_iter().collect();
                let mut body = format!(
                    "Paragraph: {paragraph}{line_ending}{line_ending}| Key | Value |{line_ending}| --- | --- |{line_ending}| generated | {cell} |{line_ending}{line_ending}**bold** _italic_ `code` [link](https://example.com)"
                );
                if trailing_newline {
                    body.push_str(line_ending);
                }

                let frontmatter = match frontmatter_kind {
                    0 => GeneratedFrontmatter::None,
                    1 => GeneratedFrontmatter::Valid,
                    _ => GeneratedFrontmatter::Malformed,
                };
                if matches!(frontmatter, GeneratedFrontmatter::None) {
                    return GeneratedAdoptionCase {
                        markdown: body,
                        frontmatter,
                        first_line_len: None,
                        line_ending,
                        replicated,
                        id_collision_copy,
                    };
                }

                let opener = format!("---{}{line_ending}", whitespace(opener_whitespace));
                let yaml = if matches!(frontmatter, GeneratedFrontmatter::Valid) {
                    format!(
                        "done: {done}{line_ending}estimate: {estimate}{line_ending}tags: [alpha, beta]{line_ending}nested:{line_ending}  enabled: true{line_ending}"
                    )
                } else {
                    format!("broken: [{line_ending}")
                };
                let closer = format!("---{}", whitespace(closer_whitespace));
                let eof_shape = (opener_whitespace + closer_whitespace) % 3;
                let markdown = match eof_shape {
                    0 => format!("{opener}{yaml}{closer}"),
                    1 => format!("{opener}{yaml}{closer}{line_ending}"),
                    _ => format!(
                        "{opener}{yaml}{closer}{line_ending}{line_ending}{body}"
                    ),
                };
                GeneratedAdoptionCase {
                    first_line_len: Some(opener.len()),
                    markdown,
                    frontmatter,
                    line_ending,
                    replicated,
                    id_collision_copy,
                }
            },
        )
}

fn copied_collection_adoption_sink(
    scratch: &ScratchDir,
    supervisor: &WorkspaceSupervisor,
) -> (PathBuf, StoreCaptureSink) {
    // These cases vary record adoption, not schema creation. Copy only the
    // closed empty schema; each case still opens its own actor and root guard.
    static IMAGE: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    let bytes = IMAGE.get_or_init(|| {
        let scratch = ScratchDir::new().expect("schema scratch");
        let db = dohc_engine_testkit::engine_db_path(&scratch).expect("schema db path");
        let store = EngineStore::open(&db, 1).expect("create empty schema");
        assert!(store.was_freshly_created());
        drop(store);
        assert!(!db.with_file_name("engine.db-wal").exists());
        assert!(!db.with_file_name("engine.db-shm").exists());
        std::fs::read(db).expect("read closed empty schema")
    });
    let db = dohc_engine_testkit::engine_db_path(scratch).expect("case db path");
    assert!(!db.exists(), "a copied case requires a new database");
    std::fs::write(db, bytes).expect("copy empty schema");
    sink_for(scratch, supervisor)
}

#[test]
fn copied_collection_adoption_stores_are_isolated_and_survive_reopen() {
    let first = ScratchDir::new().expect("first scratch");
    let second = ScratchDir::new().expect("second scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (first_db, mut first_sink) = copied_collection_adoption_sink(&first, &supervisor);
    let (second_db, mut second_sink) = copied_collection_adoption_sink(&second, &supervisor);
    assert_eq!(supervisor.actor_count(), 2);
    assert_ne!(
        file_id::get_file_id(&first_db).expect("first physical database"),
        file_id::get_file_id(&second_db).expect("second physical database"),
    );
    for (scratch, db, sink) in [
        (&first, &first_db, &first_sink),
        (&second, &second_db, &second_sink),
    ] {
        assert!(
            sink.captured_root()
                .expect("bound root")
                .still_names(scratch.path())
        );
        let store = EngineStore::open_read_only(db).expect("read empty copied database");
        for table in [
            "shadow_clone",
            "versioned_workspaces",
            "file_objects",
            "ydoc_docs",
            "collection_records",
            "sync_identity",
        ] {
            let count: i64 = store
                .read_with(|conn| {
                    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                        row.get(0)
                    })
                })
                .expect("count empty case rows");
            assert_eq!(count, 0, "copied {table} must start empty");
        }
    }
    assert!(
        !first_sink
            .captured_root()
            .expect("first root")
            .still_names(second.path())
    );
    let mut expected = Vec::new();
    for (scratch, sink, title) in [
        (&first, &mut first_sink, "First"),
        (&second, &mut second_sink, "Second"),
    ] {
        write_file(scratch.path(), "tasks/collection.yaml", b"name: Tasks\n");
        write_file(scratch.path(), "tasks/record.md", title.as_bytes());
        ingest(sink, "tasks/collection.yaml").expect("capture schema");
        ingest(sink, "tasks/record.md").expect("capture record");
        sink.reconcile_collections_observed(None)
            .expect("first adoption pass");
        seed_captured_richdoc_lineage(sink, "tasks/record.md");
        sink.reconcile_collections_observed(None)
            .expect("seeded adoption pass");
        expected.push(
            std::fs::read_to_string(scratch.path().join("tasks/record.md")).expect("adopted bytes"),
        );
    }
    let first_id = adopted_record_id(&first_db, "tasks/record.md");
    let second_id = adopted_record_id(&second_db, "tasks/record.md");
    assert_ne!(first_id, second_id);
    assert_eq!(expected[0], format!("---\nid: {first_id}\n---\n\nFirst"));
    assert_eq!(expected[1], format!("---\nid: {second_id}\n---\n\nSecond"));
    drop(first_sink);
    drop(second_sink);
    supervisor.close(&first_db).expect("close first actor");
    supervisor.close(&second_db).expect("close second actor");
    assert_eq!(supervisor.actor_count(), 0);
    for (db, expected) in [(&first_db, &expected[0]), (&second_db, &expected[1])] {
        let reopened = supervisor.open(db, 100).expect("reopen actor");
        assert!(!reopened.store_freshly_created);
        let mut store = EngineStore::open_read_only(db).expect("read reopened case");
        assert_eq!(
            snapshot_from_store(&mut store, "tasks/record.md")
                .expect("durable record")
                .text,
            *expected
        );
        assert_eq!(ydoc_update_count_from_store(&store, "tasks/record.md"), 2);
        drop(store);
        drop(reopened);
        supervisor.close(db).expect("close reopened actor");
    }
}

proptest! {
    // Each case copies a store and runs several capture passes, so this
    // keeps a small fixed case count instead of the repository default.
    #![proptest_config(ProptestConfig::with_cases(24))]

    #[test]
    fn collection_record_adoption_is_lossless_or_side_effect_free(
        case in collection_adoption_cases()
    ) {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor = WorkspaceSupervisor::new();
        let (db, mut sink) = copied_collection_adoption_sink(&scratch, &supervisor);
        write_file(scratch.path(), "tasks/collection.yaml", b"name: Tasks\n");
        write_file(scratch.path(), "tasks/generated.md", case.markdown.as_bytes());
        ingest(&mut sink, "tasks/collection.yaml").expect("capture schema");
        ingest(&mut sink, "tasks/generated.md").expect("capture generated record");
        let (original_moments, original_updates) = {
            let store = EngineStore::open_read_only(&db).expect("read captured record");
            (
                moment_count_from_store(&store, "tasks/generated.md"),
                ydoc_update_count_from_store(&store, "tasks/generated.md"),
            )
        };

        sink.reconcile_collections_observed(None).expect("first adoption pass");
        if case.expected_adoption("placeholder").is_some() {
            if case.replicated {
                enable_sync_for_collection_test(&db);
            }
            seed_captured_richdoc_lineage(&sink, "tasks/generated.md");
            sink.reconcile_collections_observed(None).expect("seeded adoption pass");
        }

        let original_binding = {
            let store = EngineStore::open_read_only(&db).expect("read adopted binding");
            collection_record_from_store(&store, "tasks/generated.md")
        };
        if case.id_collision_copy
            && let Some((Some(original_id), state)) = original_binding.as_ref()
            && state == "adopted"
        {
            let original = std::fs::read_to_string(
                scratch.path().join("tasks/generated.md"),
            )
            .expect("read adopted generated record");
            std::fs::copy(
                scratch.path().join("tasks/generated.md"),
                scratch.path().join("tasks/generated-copy.md"),
            )
            .expect("copy adopted generated record");
            ingest(&mut sink, "tasks/generated-copy.md").expect("capture generated copy");
            seed_captured_richdoc_lineage(&sink, "tasks/generated-copy.md");
            sink.reconcile_collections_observed(None).expect("adopt generated copy");

            let (copy_id, copy_stored) = {
                let mut store = EngineStore::open_read_only(&db).expect("read adopted copy");
                let (copy_id, state) = collection_record_from_store(&store, "tasks/generated-copy.md")
                    .expect("record binding");
                assert_eq!(state, "adopted");
                let copy_id = copy_id.expect("adopted record id");
                assert!(is_record_id(&copy_id), "WP1 record id format");
                let copy_stored = snapshot_from_store(&mut store, "tasks/generated-copy.md")
                    .expect("generated copy snapshot");
                (copy_id, copy_stored)
            };
            prop_assert_ne!(copy_id.as_str(), original_id.as_str());
            let id_line = format!("id: {original_id}{}", case.line_ending);
            let replacement = format!("id: {copy_id}{}", case.line_ending);
            let expected_copy = original.replacen(&id_line, &replacement, 1);
            prop_assert_ne!(expected_copy.as_str(), original.as_str());
            let copy_disk = std::fs::read_to_string(
                scratch.path().join("tasks/generated-copy.md"),
            )
            .expect("read adopted generated copy");
            prop_assert_eq!(copy_disk.as_str(), expected_copy.as_str());
            prop_assert_eq!(copy_stored.text.as_str(), expected_copy.as_str());
            let original_after_copy =
                std::fs::read_to_string(scratch.path().join("tasks/generated.md"))
                    .expect("reread adopted generated record");
            prop_assert_eq!(original_after_copy.as_str(), original.as_str());
        }

        let disk = std::fs::read(scratch.path().join("tasks/generated.md"))
            .expect("read generated record");
        let (stored, binding, final_moments, final_updates) = {
            let mut store = EngineStore::open_read_only(&db).expect("read adopted record");
            (
                snapshot_from_store(&mut store, "tasks/generated.md").expect("generated snapshot"),
                collection_record_from_store(&store, "tasks/generated.md"),
                moment_count_from_store(&store, "tasks/generated.md"),
                ydoc_update_count_from_store(&store, "tasks/generated.md"),
            )
        };
        drop(sink);
        supervisor.close(&db).expect("close actor");

        match binding {
            Some((Some(record_id), state)) if state == "adopted" => {
                let expected = case.expected_adoption(&record_id).unwrap_or_else(|| {
                    panic!("malformed frontmatter must not acquire a binding")
                });
                prop_assert_eq!(disk.as_slice(), expected.as_bytes());
                prop_assert_eq!(stored.text.as_bytes(), expected.as_bytes());
                prop_assert_eq!(final_moments, original_moments + 1);
                prop_assert_eq!(final_updates, original_updates + 2);
            }
            None => {
                prop_assert!(case.expected_adoption("placeholder").is_none());
                prop_assert_eq!(disk.as_slice(), case.markdown.as_bytes());
                prop_assert_eq!(stored.text.as_bytes(), case.markdown.as_bytes());
                prop_assert_eq!(final_moments, original_moments);
                prop_assert_eq!(final_updates, original_updates);
            }
            third => {
                prop_assert!(false, "forbidden adoption outcome: {third:?}");
            }
        }
    }
}

#[test]
fn relation_cleanup_preserves_source_backed_body_bytes() {
    const TARGET_ID: &str = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const BODY: &[u8] = concat!(
        "\r\n",
        "| Metric | Value |\r\n",
        "| ------ | ----- |\r\n",
        "| apples | 10    |\r\n",
        "\r\n",
        "- parent\r\n",
        "  - nested with **bold** and [details](https://example.com)"
    )
    .as_bytes();
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  related:\n    type: relation\n    collection: tasks\n    many: false\n",
    );
    let mut source = format!("--- \r\nrelated:   {TARGET_ID}\r\n---\t\r\n").into_bytes();
    source.extend_from_slice(BODY);
    write_file(scratch.path(), "tasks/source.md", &source);
    write_file(
        scratch.path(),
        "tasks/target.md",
        format!("---\nid: {TARGET_ID}\n---\n\nTarget\n").as_bytes(),
    );
    for path in [
        "tasks/collection.yaml",
        "tasks/source.md",
        "tasks/target.md",
    ] {
        ingest(&mut sink, path).unwrap_or_else(|_| panic!("capture {path}"));
    }
    for path in ["tasks/source.md", "tasks/target.md"] {
        seed_captured_richdoc_lineage(&sink, path);
    }

    sink.reconcile_collections_observed(None)
        .expect("adopt records");
    let adopted = std::fs::read(scratch.path().join("tasks/source.md"))
        .expect("read source-preserved record");
    assert!(
        adopted.ends_with(BODY),
        "adoption must establish the source-preserved body fixture"
    );
    assert_eq!(
        relation_edge_count(&db, "tasks/source.md", "related", TARGET_ID),
        1
    );

    std::fs::remove_file(scratch.path().join("tasks/target.md")).expect("delete target");
    sink.retire("tasks/target.md").expect("retire target");
    assert_eq!(
        sink.reconcile_collections_observed(None)
            .expect("drop inbound relation")
            .changed_paths,
        ["tasks/target.md", "tasks/source.md"]
    );

    let cleaned =
        std::fs::read(scratch.path().join("tasks/source.md")).expect("read settled referrer");
    assert_ne!(cleaned, adopted, "cleanup must remove the relation field");
    assert!(
        !String::from_utf8(cleaned.clone())
            .expect("rich-document artifact remains UTF-8")
            .contains("related:"),
        "the settled frontmatter must drop the relation"
    );
    assert!(
        cleaned.ends_with(BODY),
        "a frontmatter-only cleanup must keep the source-backed body byte-identical"
    );

    drop(sink);
    supervisor.close(&db).expect("close actor");
}

#[test]
fn re_adopting_the_same_file_without_an_id_preserves_identity_history_and_relations() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let reader = Arc::new(dohc_engine_reader::Reader::new(Some(
        crate::rpc::markdown_recovery::tests::witness_reader(&scratch, "witness-safe"),
    )));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(sink.actor.configure_reader_resolver(Arc::new(
            dohc_engine_collab::reader_resolver::ReaderResolver::new(reader),
        )))
        .unwrap();
    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  title:\n    type: text\n  related:\n    type: relation\n    collection: tasks\n    many: false\n",
    );
    write_file(scratch.path(), "tasks/source.md", b"Source\n");
    write_file(scratch.path(), "tasks/target.md", b"Target\n");
    for path in [
        "tasks/collection.yaml",
        "tasks/source.md",
        "tasks/target.md",
    ] {
        ingest(&mut sink, path).unwrap_or_else(|_| panic!("capture {path}"));
    }
    for path in ["tasks/source.md", "tasks/target.md"] {
        seed_captured_richdoc_lineage(&sink, path);
    }
    sink.reconcile_collections_observed(None)
        .expect("adopt records");
    let source_id = adopted_record_id(&db, "tasks/source.md");
    let target_id = adopted_record_id(&db, "tasks/target.md");

    let adopted_source = std::fs::read_to_string(scratch.path().join("tasks/source.md"))
        .expect("read adopted source");
    let edited_source = adopted_source.replace(
        &format!("id: {source_id}\n---"),
        &format!("id: {source_id}\nrelated: {target_id}\n---"),
    );
    assert_ne!(
        edited_source, adopted_source,
        "the fixture must add the inbound relation"
    );
    write_file(scratch.path(), "tasks/source.md", edited_source.as_bytes());
    let adopted_target = std::fs::read_to_string(scratch.path().join("tasks/target.md"))
        .expect("read adopted target");
    let edited_target = adopted_target.replace(
        &format!("id: {target_id}\n---"),
        &format!("id: {target_id}\ntitle: Edited\n---"),
    );
    assert_ne!(
        edited_target, adopted_target,
        "the fixture must edit the target title"
    );
    write_file(scratch.path(), "tasks/target.md", edited_target.as_bytes());
    ingest(&mut sink, "tasks/source.md").expect("capture inbound relation");
    ingest(&mut sink, "tasks/target.md").expect("capture target edit");
    assert!(
        get_record(&db, "tasks", &target_id)
            .history
            .iter()
            .any(|entry| entry.field == "title"),
        "the fixture must create target history before re-adoption"
    );
    let related_before = query_collection(&db, "tasks", true)
        .records
        .into_iter()
        .find(|record| record.id == source_id)
        .expect("source before re-adoption")
        .values
        .into_iter()
        .find(|value| value.field == "related")
        .expect("inbound relation before re-adoption");
    assert_eq!(
        related_before.resolved_relations[0].record_id, target_id,
        "the fixture must create an inbound relation edge"
    );

    let target_with_id = std::fs::read_to_string(scratch.path().join("tasks/target.md"))
        .expect("read target before stripping id");
    let stripped_target = target_with_id.replace(&format!("id: {target_id}\n"), "");
    assert_ne!(
        stripped_target, target_with_id,
        "the fixture must strip the target id"
    );
    write_file(
        scratch.path(),
        "tasks/target.md",
        stripped_target.as_bytes(),
    );
    ingest(&mut sink, "tasks/target.md").expect("capture stripped record id");
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(sink.actor.reconcile_collections_guarded(
            WORKSPACE_ID.into(),
            VERSION_ID.into(),
            sink.shadow_root.clone(),
            sink.leases.clone(),
            Arc::new(sink.self_writes.clone()),
            sink.now_ms,
            Arc::new(NoFaults),
            CancellationToken::new(),
            sink.root_guard().unwrap(),
        ))
        .expect("re-adopt record after id removal");

    assert_eq!(
        adopted_record_id(&db, "tasks/target.md"),
        target_id,
        "the same file object keeps its bound record id"
    );
    let repaired_target = std::fs::read_to_string(scratch.path().join("tasks/target.md"))
        .expect("read re-adopted target");
    assert!(
        repaired_target.contains(&format!("id: {target_id}\n")),
        "re-adoption must restore the bound id to the artifact"
    );
    assert!(
        get_record(&db, "tasks", &target_id)
            .history
            .iter()
            .any(|entry| entry.field == "title"),
        "the original record history stays addressable"
    );
    let related_after = query_collection(&db, "tasks", true)
        .records
        .into_iter()
        .find(|record| record.id == source_id)
        .expect("source after re-adoption")
        .values
        .into_iter()
        .find(|value| value.field == "related")
        .expect("inbound relation after re-adoption");
    assert_eq!(
        related_after.value,
        serde_json::Value::String(target_id.clone())
    );
    assert_eq!(related_after.resolved_relations[0].record_id, target_id);

    drop(sink);
    supervisor.close(&db).expect("close actor");
}

#[test]
fn broken_collection_schema_degrades_and_recovers_without_data_loss() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  estimate:\n    type: number\n",
    );
    write_file(
        scratch.path(),
        "tasks/alpha.md",
        b"---\nestimate: nope\n---\n\nAlpha\n",
    );
    ingest(&mut sink, "tasks/collection.yaml").expect("capture valid schema");
    ingest(&mut sink, "tasks/alpha.md").expect("capture record");
    seed_captured_richdoc_lineage(&sink, "tasks/alpha.md");

    assert_eq!(
        sink.reconcile_collections_observed(None)
            .expect("adopt record under valid schema")
            .changed_paths,
        ["tasks/alpha.md"]
    );
    assert_eq!(
        collection_status(&db, "tasks"),
        Some(("valid".to_owned(), "[]".to_owned()))
    );
    let record_id = adopted_record_id(&db, "tasks/alpha.md");
    assert_eq!(moment_count(&db, "tasks/alpha.md"), 2);
    assert_eq!(ydoc_update_count(&db, "tasks/alpha.md"), 2);
    let indexed =
        indexed_collection_field(&db, "tasks/alpha.md", "estimate").expect("estimate indexed");
    assert_eq!(indexed.0, "\"nope\"");
    assert_eq!(indexed.1, "flagged");
    assert!(
        indexed
            .2
            .expect("validation reason before schema degradation")
            .contains("expected-number")
    );
    let valid_record = std::fs::read_to_string(scratch.path().join("tasks/alpha.md"))
        .expect("read adopted record before schema degradation");

    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"fields:\n  title: [\n",
    );
    ingest(&mut sink, "tasks/collection.yaml").expect("capture broken schema");
    assert!(
        sink.reconcile_collections_observed(None)
            .expect("fail-soft collection reconciliation")
            .changed_paths
            .is_empty()
    );
    let (status, reasons) = collection_status(&db, "tasks").expect("collection detected");
    assert_eq!(status, "degraded");
    assert_ne!(reasons, "[]");
    assert_eq!(adopted_record_id(&db, "tasks/alpha.md"), record_id);
    assert_eq!(
        indexed_collection_field(&db, "tasks/alpha.md", "estimate"),
        Some(("\"nope\"".to_owned(), "untyped".to_owned(), None))
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("tasks/alpha.md"))
            .expect("read record while schema is degraded"),
        valid_record
    );

    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  estimate:\n    type: number\n",
    );
    ingest(&mut sink, "tasks/collection.yaml").expect("capture repaired schema");
    assert!(
        sink.reconcile_collections_observed(None)
            .expect("recover collection schema")
            .changed_paths
            .is_empty()
    );
    assert_eq!(
        collection_status(&db, "tasks"),
        Some(("valid".to_owned(), "[]".to_owned()))
    );
    assert_eq!(adopted_record_id(&db, "tasks/alpha.md"), record_id);
    let indexed =
        indexed_collection_field(&db, "tasks/alpha.md", "estimate").expect("estimate indexed");
    assert_eq!(indexed.0, "\"nope\"");
    assert_eq!(indexed.1, "flagged");
    assert!(
        indexed
            .2
            .expect("validation reason after schema recovery")
            .contains("expected-number")
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("tasks/alpha.md"))
            .expect("read record after schema recovery"),
        valid_record,
        "schema recovery must not rewrite or drop record data"
    );

    std::fs::remove_file(scratch.path().join("tasks/collection.yaml")).expect("remove schema");
    sink.retire("tasks/collection.yaml").expect("retire schema");
    assert!(
        sink.reconcile_collections_observed(None)
            .expect("remove disappeared collection")
            .changed_paths
            .is_empty()
    );
    assert_eq!(collection_status(&db, "tasks"), None);
    assert_eq!(collection_record(&db, "tasks/alpha.md"), None);

    drop(sink);
    supervisor.close(&db).expect("close actor");
}
