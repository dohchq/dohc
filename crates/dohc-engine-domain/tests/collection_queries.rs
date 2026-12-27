use std::collections::{BTreeMap, BTreeSet};

use dohc_engine_domain::{
    CollectionFilter, CollectionIndexedValueValidation, CollectionQuery,
    CollectionSchemaReasonCode, CollectionSchemaStatus, CollectionSort, DeleteTextFile,
    DomainError, FieldDefinition, MAX_COLLECTION_QUERY_LIMIT, NoFaults, TxnOutcome,
    VersionedTextStore, WriteText, get_collection, get_collection_record,
    index_collection_frontmatter_apply_in_tx, list_collections, query_collection_records,
    reconcile_collections_in_tx, set_collection_adoption_state_in_tx,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, open_main_store};
use rusqlite::params;
use serde::Deserialize;
use serde_json::json;

const WORKSPACE_ID: &str = "collection-query-workspace";
const VERSION_ID: &str = "main";
const FIRST_TASK_ID: &str = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SECOND_TASK_ID: &str = "rec_cccccccccccccccccccccccccc";
const DEGRADED_RECORD_ID: &str = "rec_dddddddddddddddddddddddddd";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldPipelineFixture {
    schema_yaml: String,
    record_markdown: String,
    support_files: Vec<FieldPipelineSupportFile>,
    vectors: Vec<FieldPipelineVector>,
}

#[derive(Deserialize)]
struct FieldPipelineSupportFile {
    path: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldPipelineVector {
    name: String,
    class: String,
    field_name: String,
    field: FieldDefinition,
    value_yaml: String,
    expected_index_json: String,
    expected_validation: serde_json::Value,
}

fn write_text(
    store: &mut EngineStore,
    path: &str,
    text: &str,
    sequence: i64,
) -> Result<(), DomainError> {
    write_text_for_object(
        store,
        path,
        text,
        &format!("object-{sequence}"),
        &format!("moment-{sequence}"),
        sequence,
    )
}

fn write_text_for_object(
    store: &mut EngineStore,
    path: &str,
    text: &str,
    object_id: &str,
    moment_id: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    VersionedTextStore::new(store).write_text(
        &WriteText {
            metadata_origin: "test".to_owned(),
            ..super::versioning::write(
                WORKSPACE_ID,
                VERSION_ID,
                path,
                text,
                moment_id,
                object_id,
                now_ms,
            )
        },
        &NoFaults,
    )?;
    Ok(())
}

fn seeded_store() -> (ScratchDir, EngineStore) {
    let (scratch, _, mut store) = open_main_store(WORKSPACE_ID, 1);

    write_text(
        &mut store,
        "tasks/collection.yaml",
        "fields:\n  Title:\n    type: text\n  Status:\n    type: select\n    options: [Todo, Done]\n  Rank:\n    type: number\n",
        5,
    )
    .expect("task schema");
    write_text(
        &mut store,
        "tasks/alpha.md",
        &format!("---\nid: {FIRST_TASK_ID}\nTitle: Alpha\nStatus: Broken\nRank: 1\n---\n"),
        6,
    )
    .expect("first task");
    write_text(
        &mut store,
        "tasks/beta.md",
        &format!("---\nid: {SECOND_TASK_ID}\nTitle: Beta\nStatus: Todo\nRank: 1\n---\n"),
        7,
    )
    .expect("second task");
    write_text(&mut store, "broken/collection.yaml", "fields: [", 8).expect("broken schema");
    write_text(
        &mut store,
        "broken/record.md",
        &format!("---\nid: {DEGRADED_RECORD_ID}\nRaw: survives\n---\n"),
        9,
    )
    .expect("degraded record");

    let reconciled = store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, VERSION_ID)
        })
        .expect("reconcile collections");
    assert!(matches!(reconciled, TxnOutcome::Committed(_)));
    (scratch, store)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViewCasesFixture {
    collection_path: String,
    schema_yaml: String,
    records: Vec<ViewCaseRecord>,
    sorts: Vec<ViewSortCase>,
    searches: Vec<ViewSearchCase>,
    filters: Vec<ViewFilterCase>,
}

#[derive(Deserialize)]
struct ViewCaseRecord {
    path: String,
    markdown: String,
    values: serde_json::Map<String, serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViewSortCase {
    name: String,
    sort: Vec<CollectionSort>,
    expected_paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViewSearchCase {
    name: String,
    search: String,
    expected_paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViewFilterCase {
    name: String,
    filter: CollectionFilter,
    expected_paths: Vec<String>,
}

fn view_cases_store() -> (ScratchDir, EngineStore, ViewCasesFixture) {
    let fixture: ViewCasesFixture =
        serde_json::from_str(include_str!("fixtures/collection-view-cases.json"))
            .expect("view cases fixture parses");
    let (scratch, _, mut store) = open_main_store(WORKSPACE_ID, 1);
    write_text(
        &mut store,
        &format!("{}/collection.yaml", fixture.collection_path),
        &fixture.schema_yaml,
        2,
    )
    .expect("view cases schema");
    for (index, record) in fixture.records.iter().enumerate() {
        let letter = char::from(b'a' + u8::try_from(index).expect("few records"));
        let id = format!("rec_{}", letter.to_string().repeat(26));
        let markdown = record
            .markdown
            .replacen("---\n", &format!("---\nid: {id}\n"), 1);
        write_text(&mut store, &record.path, &markdown, 3 + index as i64)
            .expect("view case record");
    }
    store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, VERSION_ID)
        })
        .expect("reconcile view cases");
    (scratch, store, fixture)
}

/// Every page of `query`, two records at a time, so each case crosses cursors.
fn view_case_paths(
    store: &EngineStore,
    collection_path: &str,
    query: CollectionQuery,
) -> Vec<String> {
    let mut paths = Vec::new();
    let mut cursor = None;
    loop {
        let page = store
            .read_with(|conn| {
                query_collection_records(
                    conn,
                    WORKSPACE_ID,
                    collection_path,
                    &CollectionQuery {
                        limit: 2,
                        cursor: cursor.clone(),
                        ..query.clone()
                    },
                )
            })
            .expect("query view cases")
            .expect("view cases collection");
        paths.extend(page.records.iter().map(|record| record.path.clone()));
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => return paths,
        }
    }
}

#[test]
fn shared_view_cases_index_their_values() {
    let (_scratch, store, fixture) = view_cases_store();
    let all = store
        .read_with(|conn| {
            query_collection_records(
                conn,
                WORKSPACE_ID,
                &fixture.collection_path,
                &CollectionQuery::default(),
            )
        })
        .expect("query view cases")
        .expect("view cases collection");
    let indexed = all
        .records
        .iter()
        .map(|record| {
            let values = record
                .values
                .iter()
                .map(|value| (value.field.clone(), value.value.clone()))
                .collect::<serde_json::Map<_, _>>();
            (record.path.clone(), values)
        })
        .collect::<BTreeMap<_, _>>();
    for record in &fixture.records {
        assert_eq!(
            indexed.get(&record.path),
            Some(&record.values),
            "{}",
            record.path
        );
    }
}

#[test]
fn shared_view_cases_sort_and_filter_as_written() {
    let (_scratch, store, fixture) = view_cases_store();
    for case in &fixture.sorts {
        let query = CollectionQuery {
            sort: case.sort.clone(),
            ..CollectionQuery::default()
        };
        assert_eq!(
            view_case_paths(&store, &fixture.collection_path, query),
            case.expected_paths,
            "sort {}",
            case.name
        );
    }
    for case in &fixture.filters {
        let query = CollectionQuery {
            filter: Some(case.filter.clone()),
            ..CollectionQuery::default()
        };
        assert_eq!(
            view_case_paths(&store, &fixture.collection_path, query),
            case.expected_paths,
            "filter {}",
            case.name
        );
    }
}

#[test]
fn shared_view_cases_search_as_written() {
    let (_scratch, store, fixture) = view_cases_store();
    for case in &fixture.searches {
        let query = CollectionQuery {
            search: Some(case.search.clone()),
            ..CollectionQuery::default()
        };
        assert_eq!(
            view_case_paths(&store, &fixture.collection_path, query),
            case.expected_paths,
            "search {}",
            case.name
        );
    }
    let too_long = CollectionQuery {
        search: Some("a".repeat(201)),
        ..CollectionQuery::default()
    };
    let refused = store.read_with(|conn| {
        query_collection_records(conn, WORKSPACE_ID, &fixture.collection_path, &too_long)
    });
    assert!(
        matches!(
            refused,
            Err(DomainError::InvalidInput {
                reason: "collection query search is longer than 200 characters"
            })
        ),
        "a search over 200 characters is refused with its limit: {:?}",
        refused.as_ref().err()
    );
}

#[test]
fn shared_collection_field_pipeline_vectors_index_and_query_exactly() {
    let fixture: FieldPipelineFixture =
        serde_json::from_str(include_str!("fixtures/collection-field-pipeline.json"))
            .expect("field pipeline fixture parses");

    let mut types_by_class = BTreeMap::<String, BTreeSet<String>>::new();
    for vector in &fixture.vectors {
        let field_json = serde_json::to_value(&vector.field).expect("serialize field definition");
        let field_type = field_json["type"].as_str().expect("field type");
        types_by_class
            .entry(field_type.to_owned())
            .or_default()
            .insert(vector.class.clone());
        assert_eq!(vector.field.name(), vector.field_name, "{}", vector.name);
    }
    assert_eq!(
        types_by_class
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "checkbox",
            "date",
            "multi-select",
            "number",
            "person",
            "relation",
            "select",
            "text",
            "url",
        ]
    );
    for (field_type, classes) in &types_by_class {
        assert_eq!(
            classes,
            &BTreeSet::from([
                "edge".to_owned(),
                "flagged".to_owned(),
                "typical".to_owned()
            ]),
            "{field_type} coverage"
        );
    }

    let (_scratch, _, mut store) = open_main_store(WORKSPACE_ID, 1);
    write_text(
        &mut store,
        "pipeline/collection.yaml",
        &fixture.schema_yaml,
        2,
    )
    .expect("pipeline schema");
    let mut sequence = 3;
    for support in &fixture.support_files {
        write_text(&mut store, &support.path, &support.text, sequence)
            .expect("pipeline support file");
        sequence += 1;
    }
    let record =
        fixture
            .record_markdown
            .replacen("---\n", &format!("---\nid: {FIRST_TASK_ID}\n"), 1);
    write_text(&mut store, "pipeline/imported.md", &record, sequence).expect("pipeline record");
    store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, VERSION_ID)
        })
        .expect("reconcile field pipeline");

    let stored = VersionedTextStore::new(&mut store)
        .read_text(WORKSPACE_ID, VERSION_ID, "pipeline/imported.md")
        .expect("read pipeline source")
        .expect("pipeline source exists");
    let indexed = store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT field_name,value_json,validation_status,validation_reason_json \
                 FROM collection_record_fields \
                 WHERE workspace_id=?1 AND version_id=?2 AND record_id=?3",
            )?;
            let rows =
                statement.query_map(params![WORKSPACE_ID, VERSION_ID, FIRST_TASK_ID], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, Option<String>>(3)?,
                        ),
                    ))
                })?;
            rows.collect::<Result<BTreeMap<_, _>, _>>()
        })
        .expect("read exact indexed pipeline bytes");
    assert_eq!(indexed.len(), fixture.vectors.len());
    for vector in &fixture.vectors {
        assert!(
            stored
                .text
                .contains(&format!("\n{}: {}\n", vector.field_name, vector.value_yaml)),
            "{} source bytes",
            vector.name
        );
        let (value_json, status, reason_json) = indexed
            .get(&vector.field_name)
            .unwrap_or_else(|| panic!("missing indexed vector {}", vector.name));
        assert_eq!(value_json, &vector.expected_index_json, "{}", vector.name);
        assert_eq!(
            status,
            vector.expected_validation["status"]
                .as_str()
                .expect("validation status"),
            "{}",
            vector.name
        );
        let expected_reason = vector
            .expected_validation
            .get("reason")
            .map(serde_json::Value::to_string);
        assert_eq!(reason_json, &expected_reason, "{}", vector.name);
    }

    let result = store
        .read_with(|conn| {
            query_collection_records(conn, WORKSPACE_ID, "pipeline", &CollectionQuery::default())
        })
        .expect("query field pipeline")
        .expect("pipeline collection");
    let record = result.records.first().expect("pipeline record");
    let queried = record
        .values
        .iter()
        .map(|field| (field.field.clone(), field))
        .collect::<BTreeMap<_, _>>();
    for vector in &fixture.vectors {
        let field = queried
            .get(&vector.field_name)
            .unwrap_or_else(|| panic!("missing queried vector {}", vector.name));
        assert_eq!(
            field.value,
            serde_json::from_str::<serde_json::Value>(&vector.expected_index_json)
                .expect("expected indexed JSON"),
            "{}",
            vector.name
        );
        assert_eq!(
            serde_json::to_value(&field.validation).expect("serialize query validation"),
            vector.expected_validation,
            "{}",
            vector.name
        );
    }
    let relation_edges = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM collection_relation_edges \
                 WHERE workspace_id=?1 AND version_id=?2 AND source_record_id=?3",
                params![WORKSPACE_ID, VERSION_ID, FIRST_TASK_ID],
                |row| row.get::<_, i64>(0),
            )
        })
        .expect("count pipeline relation edges");
    assert_eq!(relation_edges, 3);
}

#[test]
fn deeply_nested_properties_remain_readable_and_editable_after_reindexing() {
    use dohc_engine_domain::{FieldValueReasonCode, index_collection_record_text_in_tx};

    let (_scratch, _, mut store) = open_main_store(WORKSPACE_ID, 1);
    let path = "tasks/nested.md";
    let nested = format!("{}1{}", "[".repeat(128), "]".repeat(128));
    let markdown = format!("---\nid: {FIRST_TASK_ID}\nvalue: {nested}\n---\n");
    write_text(&mut store, "tasks/collection.yaml", "name: Tasks\n", 2).unwrap();
    write_text(&mut store, path, &markdown, 3).unwrap();
    let reconcile = |store: &mut EngineStore| {
        store
            .write_with(&NoFaults, |tx| {
                reconcile_collections_in_tx(tx, WORKSPACE_ID, VERSION_ID)
            })
            .unwrap();
    };
    reconcile(&mut store);
    let page = store
        .read_with(|conn| {
            query_collection_records(conn, WORKSPACE_ID, "tasks", &CollectionQuery::default())
        })
        .unwrap()
        .unwrap();
    let field = &page.records[0].values[0];
    assert_eq!(field.value.to_string(), nested);
    assert!(
        matches!(&field.validation, CollectionIndexedValueValidation::Flagged { reason }
        if reason.code == FieldValueReasonCode::ValueDepthExceeded)
    );

    write_text_for_object(
        &mut store,
        "tasks/collection.yaml",
        "fields:\n  value: {type: text}\n",
        "object-2",
        "schema-change",
        4,
    )
    .unwrap();
    reconcile(&mut store);
    let edit = markdown.replace(&nested, "updated");
    store
        .write_with(&NoFaults, |tx| {
            index_collection_record_text_in_tx(
                tx,
                WORKSPACE_ID,
                VERSION_ID,
                "object-3",
                path,
                &edit,
                None,
                None,
                5,
            )
        })
        .unwrap();
    let details = store
        .read_with(|conn| {
            get_collection_record(conn, WORKSPACE_ID, "tasks", FIRST_TASK_ID, 10, None)
        })
        .unwrap()
        .unwrap();
    assert_eq!(details.record.values[0].value, "updated");
    assert_eq!(
        details.history[0]
            .previous
            .value
            .as_ref()
            .unwrap()
            .to_string(),
        nested
    );
}

#[test]
fn record_pages_and_details_agree_on_open_conflicts() {
    let (_scratch, mut store) = seeded_store();
    let tasks = |store: &EngineStore| {
        store
            .read_with(|conn| {
                query_collection_records(conn, WORKSPACE_ID, "tasks", &CollectionQuery::default())
            })
            .unwrap()
            .unwrap()
            .records
    };
    let mut expected = tasks(&store);
    assert_eq!(expected.len(), 2);
    expected[0].conflicted = true;
    for (path, current, incoming) in [
        ("renamed.md", Some("object-6"), None),
        ("incoming.md", None, Some("object-6")),
        ("tasks/alpha.md", None, None),
        ("tasks/alpha.md", Some("object-6"), Some("object-6")),
    ] {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO conflicts (workspace_id,conflict_id,path,target_version_id, \
                       source_version_id,created_at_ms,updated_at_ms,status,chosen_from, \
                       metadata_origin,base_exists,base_path,current_exists,current_path, \
                       incoming_exists,incoming_path,current_object_id,incoming_object_id) \
                     VALUES (?1,'conflict',?3,?2,'source',15,15,'open','current','sync',0,?3, \
                             ?4 IS NOT NULL,?3,?5 IS NOT NULL,?3,?4,?5)",
                    params![WORKSPACE_ID, VERSION_ID, path, current, incoming],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();
        assert_eq!(tasks(&store), expected);
        for record in &expected {
            let details = store
                .read_with(|conn| {
                    get_collection_record(conn, WORKSPACE_ID, "tasks", &record.id, 10, None)
                })
                .unwrap()
                .unwrap();
            assert_eq!(&details.record, record);
        }
    }
}

#[test]
fn deleted_record_id_stays_reserved_and_keeps_its_history() {
    const DELETED_OBJECT_ID: &str = "object-6";
    const SURVIVING_OBJECT_ID: &str = "object-7";
    let (_scratch, mut store) = seeded_store();

    store
        .write_with(&NoFaults, |tx| {
            set_collection_adoption_state_in_tx(
                tx,
                WORKSPACE_ID,
                VERSION_ID,
                "tasks/alpha.md",
                FIRST_TASK_ID,
                "adopted",
            )?;
            set_collection_adoption_state_in_tx(
                tx,
                WORKSPACE_ID,
                VERSION_ID,
                "tasks/beta.md",
                SECOND_TASK_ID,
                "adopted",
            )
        })
        .expect("adopt records before deleting one");

    let before = json!({
        "id": FIRST_TASK_ID,
        "Title": "Alpha",
        "Status": "Broken",
        "Rank": 1,
    });
    let after = json!({
        "id": FIRST_TASK_ID,
        "Title": "Alpha edited",
        "Status": "Broken",
        "Rank": 1,
    });
    store
        .write_with(&NoFaults, |tx| {
            index_collection_frontmatter_apply_in_tx(
                tx,
                WORKSPACE_ID,
                VERSION_ID,
                DELETED_OBJECT_ID,
                &before,
                &after,
                &before,
                &after,
                None,
                Some("alpha-editor"),
                None,
                None,
                10,
            )
        })
        .expect("record history for the record that will be deleted");

    VersionedTextStore::new(&mut store)
        .delete_text_file(
            &DeleteTextFile {
                workspace_id: WORKSPACE_ID.to_owned(),
                version_id: VERSION_ID.to_owned(),
                path: "tasks/alpha.md".to_owned(),
                moment_id: "delete-alpha".to_owned(),
                request_id: None,
                metadata_origin: "test".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 11,
            },
            &NoFaults,
        )
        .expect("delete alpha");
    store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, VERSION_ID)
        })
        .expect("reconcile deleted alpha");

    write_text_for_object(
        &mut store,
        "tasks/beta.md",
        &format!("---\nid: {FIRST_TASK_ID}\nTitle: Beta\nStatus: Todo\nRank: 1\n---\n"),
        SURVIVING_OBJECT_ID,
        "claim-deleted-alpha-id",
        12,
    )
    .expect("edit beta to claim alpha's deleted id");
    let reconciled = store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, VERSION_ID)
        })
        .expect("reconcile deleted id claim");
    let TxnOutcome::Committed(reconciled) = reconciled else {
        panic!("deleted id claim reconciliation crashed");
    };
    let replacement = reconciled
        .adoptions
        .iter()
        .find(|candidate| candidate.object_id == SURVIVING_OBJECT_ID)
        .expect("surviving record receives a replacement id");
    assert_eq!(
        replacement.record_id, SECOND_TASK_ID,
        "the survivor keeps its own engine-owned id instead of a remint"
    );

    let replacement_details = store
        .read_with(|conn| {
            get_collection_record(
                conn,
                WORKSPACE_ID,
                "tasks",
                &replacement.record_id,
                10,
                None,
            )
        })
        .expect("load surviving record under its replacement id")
        .expect("surviving record remains indexed");
    assert_eq!(replacement_details.record.path, "tasks/beta.md");
    assert!(
        replacement_details.history.is_empty(),
        "the survivor must not inherit the deleted record's history"
    );

    let deleted_history = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT field_name,previous_value_json,next_value_json,author_origin_id \
                 FROM collection_field_history \
                 WHERE workspace_id=?1 AND version_id=?2 AND record_id=?3",
                params![WORKSPACE_ID, VERSION_ID, FIRST_TASK_ID],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                },
            )
        })
        .expect("load deleted record history by its reserved id");
    assert_eq!(
        deleted_history,
        (
            "Title".to_owned(),
            Some("\"Alpha\"".to_owned()),
            Some("\"Alpha edited\"".to_owned()),
            Some("alpha-editor".to_owned()),
        )
    );
}

#[test]
fn every_read_answers_for_a_degraded_collection() {
    let (_scratch, store) = seeded_store();
    let listed = store
        .read_with(|conn| list_collections(conn, WORKSPACE_ID, MAX_COLLECTION_QUERY_LIMIT, None))
        .expect("list collections");
    let summary = listed
        .collections
        .iter()
        .find(|collection| collection.path == "broken")
        .expect("degraded collection listed");
    assert_eq!(summary.status, CollectionSchemaStatus::Degraded);
    assert_eq!(
        summary.reasons[0].code,
        CollectionSchemaReasonCode::InvalidYaml
    );

    let collection = store
        .read_with(|conn| get_collection(conn, WORKSPACE_ID, "broken"))
        .expect("get collection")
        .expect("degraded collection exists");
    assert_eq!(collection.status, CollectionSchemaStatus::Degraded);
    assert_eq!(collection.record_count, 1);

    let query = store
        .read_with(|conn| {
            query_collection_records(conn, WORKSPACE_ID, "broken", &CollectionQuery::default())
        })
        .expect("query degraded collection")
        .expect("degraded collection exists");
    assert_eq!(query.collection.status, CollectionSchemaStatus::Degraded);
    assert_eq!(query.records.len(), 1);
    assert!(matches!(
        query.records[0].values[0].validation,
        CollectionIndexedValueValidation::Untyped
    ));

    let record = store
        .read_with(|conn| {
            get_collection_record(conn, WORKSPACE_ID, "broken", DEGRADED_RECORD_ID, 10, None)
        })
        .expect("get degraded record")
        .expect("degraded record exists");
    assert_eq!(record.collection.status, CollectionSchemaStatus::Degraded);
    assert_eq!(record.record.values[0].value, json!("survives"));
}
