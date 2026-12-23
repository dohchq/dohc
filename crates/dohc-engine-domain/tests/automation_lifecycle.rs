use dohc_engine_domain::{
    AutomationChangeKind, AutomationClaim, AutomationSubscription, DeleteTextFile, NoFaults,
    TxnOutcome, VersionedTextStore, WriteText, claim_record_lifecycle_in_tx,
    collections::add_created_record_in_tx, reconcile_collections_in_tx, subscribe_automation,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use serde_json::json;

const WS: &str = "ws-automation-lifecycle";
const MAIN: &str = "main";
const LIFECYCLE: &str = "collection:tasks#lifecycle";
const ALPHA: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const BETA: &str = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
fn open_store(scratch: &ScratchDir) -> EngineStore {
    let db = engine_db_path(scratch).expect("engine db path");
    let mut store = dohc_engine_testkit::open_empty_store(&db, 1);
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, MAIN, 1, &NoFaults)
        .expect("main version");
    store
}

fn subscribe(store: &mut EngineStore, automation_id: &str, now_ms: i64) {
    subscribe_automation(
        store,
        WS,
        &AutomationSubscription {
            automation_id: automation_id.to_owned(),
            prefix: "tasks".to_owned(),
            kinds: vec![AutomationChangeKind::Added, AutomationChangeKind::Removed],
            fields: None,
        },
        now_ms,
        &NoFaults,
    )
    .expect("subscribe");
}

fn write(store: &mut EngineStore, path: &str, text: &str, moment_id: &str, now_ms: i64) {
    write_as(store, path, text, moment_id, now_ms, None);
}

fn write_as(
    store: &mut EngineStore,
    path: &str,
    text: &str,
    moment_id: &str,
    now_ms: i64,
    author_json: Option<String>,
) {
    write_object(
        store,
        (MAIN, &format!("object:{path}")),
        path,
        text,
        moment_id,
        now_ms,
        author_json,
    );
}

fn write_object(
    store: &mut EngineStore,
    (version, object): (&str, &str),
    path: &str,
    text: &str,
    moment_id: &str,
    now_ms: i64,
    author_json: Option<String>,
) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: version.to_owned(),
                object_id: object.to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment_id.to_owned(),
                metadata_origin: "test".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json,
                now_ms,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("write text");
}

fn record(id: &str, status: &str) -> String {
    format!("---\nid: {id}\nstatus: {status}\n---\n\nBody")
}

fn reconcile(store: &mut EngineStore, now_ms: i64) -> Vec<AutomationClaim> {
    reconcile_version(store, MAIN, now_ms)
}

fn reconcile_version(store: &mut EngineStore, version: &str, now_ms: i64) -> Vec<AutomationClaim> {
    match store
        .write_with(&NoFaults, |tx| {
            let reconciliation = reconcile_collections_in_tx(tx, WS, version)?;
            claim_record_lifecycle_in_tx(tx, WS, version, &reconciliation.lifecycle, now_ms)
        })
        .expect("reconcile")
    {
        TxnOutcome::Committed(claims) => claims,
        TxnOutcome::Crashed { .. } => unreachable!("no faults injected"),
    }
}

fn seed_collection(store: &mut EngineStore) {
    write(
        store,
        "tasks/collection.yaml",
        "fields:\n  status:\n    type: text\n",
        "schema",
        10,
    );
}

#[test]
fn an_automation_authored_creation_keeps_the_self_skip_and_the_depth_cap() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);
    subscribe(&mut store, LIFECYCLE, 5);
    subscribe(&mut store, "collection:tasks#other", 5);
    seed_collection(&mut store);
    let author = |depth: u32| {
        json!([{
            "kind": "automation",
            "automationId": LIFECYCLE,
            "onBehalfOf": "user:ice",
            "depth": depth,
        }])
        .to_string()
    };
    write_as(
        &mut store,
        "tasks/alpha.md",
        &record(ALPHA, "open"),
        "alpha-created",
        11,
        Some(author(1)),
    );
    let claims = reconcile(&mut store, 20);
    assert_eq!(
        claims
            .iter()
            .map(|claim| claim.automation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["collection:tasks#other"],
        "the automation that created the record does not claim it"
    );
    assert_eq!(claims[0].depth, 1);
    assert_eq!(
        claims[0].change.author_origin_id.as_deref(),
        Some(LIFECYCLE)
    );
    assert_eq!(
        claims[0].change.actor_kind,
        Some(dohc_engine_domain::ChangeActorKind::Automation)
    );

    write_as(
        &mut store,
        "tasks/beta.md",
        &record(BETA, "open"),
        "beta-created",
        30,
        Some(author(dohc_engine_domain::AUTOMATION_CHAIN_DEPTH_CAP)),
    );
    let stopped = reconcile(&mut store, 40);
    assert_eq!(stopped.len(), 1, "{stopped:?}");
    assert!(
        stopped[0].chain_stopped(),
        "a creation at the cap stops the chain"
    );
}

const NEW: &str = "rec_cccccccccccccccccccccccccc";
const DELETED: &str = "rec_dddddddddddddddddddddddddd";

/// Everything a reconcile leaves for the Collections. An id it minted is
/// random, so an id no test file names reads "minted".
fn collections_state(store: &EngineStore) -> Vec<String> {
    let mut rows = Vec::new();
    for query in [
        "SELECT json_array('record',file_path,collection_path,object_id,record_id, \
           adoption_state,index_initialized) FROM collection_records ORDER BY file_path",
        "SELECT json_array('field',r.file_path,f.field_name,f.value_json,f.validation_status, \
           f.validation_reason_json) FROM collection_record_fields f JOIN collection_records r \
           ON r.record_id=f.record_id ORDER BY 1",
        "SELECT json_array('link',r.file_path,e.field_name,e.target_record_id, \
           e.target_collection_path,e.many) FROM collection_relation_edges e \
           JOIN collection_records r ON r.record_id=e.source_record_id ORDER BY 1",
    ] {
        rows.extend(
            store
                .read_with(|conn| {
                    conn.prepare(query)?
                        .query_map([], |row| row.get::<_, String>(0))?
                        .collect::<Result<Vec<_>, rusqlite::Error>>()
                })
                .expect("collections state"),
        );
    }
    for row in &mut rows {
        if let Some(at) = row.find("\"rec_").map(|at| at + 1) {
            let id = row[at..at + 30].to_owned();
            if ![ALPHA, BETA, NEW, DELETED].contains(&id.as_str()) {
                *row = row.replace(&id, "minted");
            }
        }
    }
    rows
}

/// A record added with the write that creates its file must be the record,
/// and make the claims, that a reconcile of the same files would.
#[test]
fn a_record_added_with_its_write_is_the_one_a_reconcile_would_add() {
    let id_only = |id: &str| format!("---\nid: {id}\n---\n");
    for (case, path, text, added) in [
        ("id only", "tasks/new.md", id_only(NEW), true),
        (
            "fields, a flagged value and a link",
            "tasks/new.md",
            format!("---\nid: {NEW}\nstatus: open\nestimate: x\nparent: {ALPHA}\n---\nBody"),
            false,
        ),
        (
            "id and a body",
            "tasks/new.md",
            format!("{}\nBody", id_only(NEW)),
            true,
        ),
        (
            "a schema that is not text",
            "binary/new.md",
            id_only(NEW),
            false,
        ),
        (
            "a deleted record's id",
            "tasks/new.md",
            id_only(DELETED),
            false,
        ),
        ("a record's id", "tasks/new.md", id_only(ALPHA), false),
        ("an unusable id", "tasks/new.md", id_only("42"), false),
        ("no id", "tasks/new.md", "Body".to_owned(), false),
        (
            "unreadable",
            "tasks/new.md",
            "---\nid: [\n---\n".to_owned(),
            false,
        ),
        ("a subfolder", "tasks/sub/new.md", id_only(NEW), false),
        ("no Collection", "notes/new.md", id_only(NEW), false),
        (
            "a later schema version",
            "later/new.md",
            id_only(NEW),
            false,
        ),
        (
            "a conflicted path",
            "tasks/conflict.md",
            id_only(NEW),
            false,
        ),
        ("a received share", "tasks/new.md", id_only(NEW), false),
    ] {
        let run = |with_write: bool| {
            let scratch = ScratchDir::new().expect("scratch");
            let mut store = open_store(&scratch);
            subscribe(&mut store, LIFECYCLE, 5);
            write(
                &mut store,
                "tasks/collection.yaml",
                "fields:\n  status:\n    type: text\n  estimate:\n    type: number\n  parent:\n    type: relation\n    collection: tasks\n    many: false\n",
                "schema",
                10,
            );
            write(
                &mut store,
                "later/collection.yaml",
                "version: 99\n",
                "later",
                10,
            );
            write(
                &mut store,
                "binary/collection.yaml",
                "fields: {}\n",
                "binary",
                10,
            );
            write(
                &mut store,
                "tasks/alpha.md",
                &record(ALPHA, "open"),
                "alpha",
                11,
            );
            write(
                &mut store,
                "tasks/gone.md",
                &record(DELETED, "open"),
                "gone",
                12,
            );
            reconcile(&mut store, 13);
            VersionedTextStore::new(&mut store)
                .delete_text_file(
                    &DeleteTextFile {
                        workspace_id: WS.to_owned(),
                        version_id: MAIN.to_owned(),
                        path: "tasks/gone.md".to_owned(),
                        moment_id: "gone-deleted".to_owned(),
                        request_id: None,
                        metadata_origin: "test".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 14,
                    },
                    &NoFaults,
                )
                .expect("delete a record");
            reconcile(&mut store, 15);
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO conflicts (workspace_id,conflict_id,path,target_version_id, \
                           source_version_id,created_at_ms,updated_at_ms,status,chosen_from, \
                           metadata_origin,base_exists,base_path,current_exists,current_path, \
                           incoming_exists,incoming_path) \
                         SELECT ?1,'conflict',p,?2,?2,15,15,'open','current','sync',0,p,0,p,0,p \
                         FROM (SELECT 'tasks/conflict.md' AS p)",
                        [WS, MAIN],
                    )
                    .map_err(dohc_engine_storage::StorageError::persist_public)?;
                    tx.execute_batch(
                        "INSERT INTO binary_blobs (sha256,byte_length,bytes) \
                           VALUES (printf('%064d',1),1,x'ff'); \
                         UPDATE snapshots SET content_kind='binary',blob_sha256=NULL, \
                           binary_sha256=printf('%064d',1) WHERE path='binary/collection.yaml'",
                    )
                    .map_err(dohc_engine_storage::StorageError::persist_public)
                })
                .expect("open a conflict and make a schema binary");
            if case == "a received share" {
                store
                    .write_with(&NoFaults, |tx| {
                        tx.execute(
                            "INSERT INTO share_view_cursors (workspace_id,share_id,cursor) \
                             VALUES (?1,'share','0')",
                            [WS],
                        )
                        .map_err(dohc_engine_storage::StorageError::persist_public)
                    })
                    .expect("receive a share");
            }

            write(&mut store, path, &text, "created", 20);
            let mut claims = Vec::new();
            if with_write {
                let file = VersionedTextStore::new(&mut store)
                    .read_text(WS, MAIN, path)
                    .expect("read the created file")
                    .expect("created file");
                let TxnOutcome::Committed(claimed) = store
                    .write_with(&NoFaults, |tx| {
                        let record = add_created_record_in_tx(tx, &file)?;
                        assert_eq!(record.is_some(), added, "{case}");
                        claim_record_lifecycle_in_tx(tx, WS, MAIN, record.as_slice(), 20)
                    })
                    .expect("add with the write")
                else {
                    unreachable!("no faults injected");
                };
                claims.extend(claimed);
                if added {
                    assert_eq!(claims.len(), 1, "{case}");
                }
            }
            let before = collections_state(&store);
            claims.extend(reconcile(&mut store, 21));
            let after = collections_state(&store);
            if with_write && added {
                assert_eq!(before, after, "{case}: the reconcile has nothing to change");
            }
            claims.extend(reconcile(&mut store, 22));
            let claims: Vec<_> = claims
                .into_iter()
                .map(|claim| {
                    (
                        claim.automation_id,
                        claim.trigger,
                        claim.depth,
                        claim.change,
                    )
                })
                .collect();
            (after, claims)
        };
        assert_eq!(run(true), run(false), "{case}");
    }
}
