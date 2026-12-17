use dohc_engine_domain::{
    AutomationChangeKind, AutomationClaim, AutomationSubscription, NoFaults, TxnOutcome,
    VersionedTextStore, WriteText, claim_record_lifecycle_in_tx, reconcile_collections_in_tx,
    subscribe_automation,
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
