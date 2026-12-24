use crate::common;

use common::*;
use dohc_engine_domain::{
    AUTOMATION_CHAIN_DEPTH_CAP, AUTOMATION_CHAIN_STOPPED, AUTOMATION_RECLAIM_EXHAUSTED,
    AutomationChangeKind, AutomationSubscription, ChangeActorKind, ChangeAttribution,
    CollectionFieldChangeFact, CollectionRecordApplyFacts, NoFaults, VersionedTextStore, WriteText,
    claim_automation_triggers_in_tx, claim_record_lifecycle_in_tx, reconcile_collections_in_tx,
    subscribe_automation_in_tx,
};
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{
    AUTOMATION_CLAIMED_EVENT, EngineService, root_binding::write_root_binding,
};
use serde_json::{Value, json};
use std::sync::Arc;

const WORKSPACE_ID: &str = "ws-rpc-automations";
const AUTOMATION: &str = "collection:tasks#triage";

#[tokio::test]
async fn received_share_handles_refuse_local_automation_claims_and_execution() {
    let scratch = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID,
            "captureMode": "none", "projectCollections": true }),
        ),
    )
    .await
    .unwrap();
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    let mut id = 1;
    for method in [
        "automations.subscribe",
        "automations.claimNext",
        "automations.press",
        "automations.claimSchedule",
        "automations.runNow",
        "automations.settle",
    ] {
        let error = call_error(&transport, &handle, &mut id, method, json!({})).await;
        assert_eq!(error.code, ErrorCode::Forbidden, "{method}");
        assert_eq!(
            error.message, "received shares do not execute automations",
            "{method}"
        );
    }
    let method = "automations.makeDurable";
    call(&transport, &handle, &mut id, method, json!({})).await;
    let no_claim = json!({ "claimId": "unknown" });
    let error = call_error(&transport, &handle, &mut id, method, no_claim).await;
    assert_eq!(error.code, ErrorCode::InvalidParams);
    call(&transport, &handle, &mut id, "workspace.close", json!({})).await;
}

async fn call(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    method: &str,
    params: Value,
) -> Value {
    *id += 1;
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(*id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} failed: {error:?}"))
    .result
}

async fn call_error(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    method: &str,
    params: Value,
) -> dohc_engine_protocol::error::WireError {
    *id += 1;
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(*id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_err()
}

fn facts(origin_seq: i64) -> CollectionRecordApplyFacts {
    CollectionRecordApplyFacts {
        shared_author: None,
        live_cursor: None,
        collection_path: "tasks".to_owned(),
        record_id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        created: false,
        author_origin_id: Some("alice".to_owned()),
        attribution: Some(ChangeAttribution {
            actor_kind: ChangeActorKind::Human,
            on_behalf_of: None,
            depth: 0,
            run: None,
            agent_run_id: None,
        }),
        source: Some(("origin-a".to_owned(), origin_seq)),
        recorded_at_ms: 40,
        fields: vec![CollectionFieldChangeFact {
            field_name: "status".to_owned(),
            previous_json: Some("\"open\"".to_owned()),
            next_json: Some("\"done\"".to_owned()),
            history_id: origin_seq,
        }],
    }
}

/// Seed engine.db before the workspace opens: one subscription, two pending
/// claims from real apply facts, one chain-stopped claim, and two stale
/// running claims for the open-time reaper — one with attempts left, one
/// exhausted.
fn seed_claims(scratch: &ScratchDir) {
    let db = engine_db_path(scratch).expect("engine db path");
    let mut store = EngineStore::open(&db, 1).expect("open store");
    store.bind_root_token(TOKEN, &NoFaults).expect("bind token");
    store
        .write_with(&NoFaults, |tx| {
            subscribe_automation_in_tx(
                tx,
                WORKSPACE_ID,
                &AutomationSubscription {
                    automation_id: AUTOMATION.to_owned(),
                    prefix: "tasks".to_owned(),
                    kinds: vec![AutomationChangeKind::Added, AutomationChangeKind::Changed],
                    fields: None,
                },
                10,
            )?;
            claim_automation_triggers_in_tx(tx, WORKSPACE_ID, &facts(1), 20)?;
            claim_automation_triggers_in_tx(tx, WORKSPACE_ID, &facts(2), 30)?;
            let mut stopped = facts(3);
            stopped.author_origin_id = Some("collection:tasks#other".to_owned());
            stopped.attribution = Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Automation,
                on_behalf_of: None,
                depth: AUTOMATION_CHAIN_DEPTH_CAP,
                run: None,
                agent_run_id: None,
            });
            claim_automation_triggers_in_tx(tx, WORKSPACE_ID, &stopped, 40)?;
            Ok::<_, dohc_engine_domain::DomainError>(())
        })
        .expect("seed subscription and pending claims");
    store
        .write_with(&NoFaults, |tx| {
            for (claim_id, history_id, attempts, created_at_ms) in [
                ("atc_requeue", 100, 1_i64, 5_i64),
                ("atc_exhaust", 101, 2, 6),
            ] {
                tx.execute(
                    "INSERT INTO automation_claims \
                     (workspace_id, claim_id, automation_id, trigger_history_id, record_id, \
                      collection_path, depth, state, attempts, created_at_ms, updated_at_ms) \
                     VALUES (?1, ?2, ?3, ?4, 'rec_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'tasks', 0, \
                             'running', ?5, ?6, 1)",
                    rusqlite::params![
                        WORKSPACE_ID,
                        claim_id,
                        AUTOMATION,
                        history_id,
                        attempts,
                        created_at_ms
                    ],
                )
                .map_err(StorageError::persist_public)?;
            }
            Ok::<_, StorageError>(())
        })
        .expect("seed stale running claims");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn automation_rpc_surface_is_scoped_validates_and_drains_the_ledger() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_claims(&scratch);
    let service = Arc::new(EngineService::new());
    let mut notices = service.events().subscribe();
    let transport = InProcessTransport::new(service);
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": WORKSPACE_ID,
            }),
        ),
    )
    .await
    .expect("open workspace");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle");
    let mut id = 1;

    for (method, params) in [
        (
            "automations.subscribe",
            json!({ "automationId": "collection:x#y", "path": "tasks", "kinds": ["changed"] }),
        ),
        (
            "automations.unsubscribe",
            json!({ "automationId": "collection:x#y", "path": "tasks" }),
        ),
        (
            "automations.claimNext",
            json!({ "automationIdPrefix": AUTOMATION }),
        ),
        ("automations.failures", json!({})),
        (
            "automations.listClaims",
            json!({ "automationId": "collection:x#y" }),
        ),
        ("automations.getClaim", json!({ "claimId": "atc_x" })),
        ("automations.pruneHistory", json!({ "keep": [] })),
        (
            "automations.settle",
            json!({ "claimId": "atc_x", "state": "done" }),
        ),
        ("automations.retry", json!({ "claimId": "atc_x" })),
        ("automations.release", json!({ "claimId": "atc_x" })),
        (
            "automations.press",
            json!({
                "pressId": "p",
                "automationId": "collection:x#y",
                "recordId": "r",
                "pressedBy": "u",
                "by": { "kind": "human" },
            }),
        ),
        (
            "automations.claimSchedule",
            json!({ "automationId": "collection:x#y", "scheduleHash": "h", "run": [], "throughMs": 1 }),
        ),
        ("automations.scheduleMarks", json!({})),
        (
            "automations.runNow",
            json!({ "automationId": "collection:x#y", "noticeId": "n" }),
        ),
    ] {
        id += 1;
        let error = transport
            .call(
                RequestContext::unbounded(),
                request(id, method, None, params),
            )
            .await
            .unwrap_err();
        assert_eq!(
            error.code,
            ErrorCode::WorkspaceUnavailable,
            "{method} must be workspace-scoped"
        );
    }

    let dup = call(
        &transport,
        &handle,
        &mut id,
        "automations.subscribe",
        json!({ "automationId": AUTOMATION, "path": "tasks", "kinds": ["added", "changed"] }),
    )
    .await;
    assert_eq!(dup, json!({ "subscribed": false }));
    let added = call(
        &transport,
        &handle,
        &mut id,
        "automations.subscribe",
        json!({
            "automationId": "collection:tasks#janitor",
            "path": ".",
            "kinds": ["changed", "removed"],
            "fields": ["status"],
        }),
    )
    .await;
    assert_eq!(added, json!({ "subscribed": true }));
    let replaced = call(
        &transport,
        &handle,
        &mut id,
        "automations.subscribe",
        json!({ "automationId": "collection:tasks#janitor", "path": ".", "kinds": ["changed"] }),
    )
    .await;
    assert_eq!(replaced, json!({ "subscribed": true }));
    let removed = call(
        &transport,
        &handle,
        &mut id,
        "automations.unsubscribe",
        json!({ "automationId": "collection:tasks#janitor", "path": "." }),
    )
    .await;
    assert_eq!(removed, json!({ "unsubscribed": true }));
    let missing = call(
        &transport,
        &handle,
        &mut id,
        "automations.unsubscribe",
        json!({ "automationId": "collection:tasks#janitor", "path": "." }),
    )
    .await;
    assert_eq!(missing, json!({ "unsubscribed": false }));
    for (params, wrong) in [
        (
            json!({ "automationId": "  ", "path": "tasks", "kinds": ["changed"] }),
            "a blank automation id",
        ),
        (
            json!({ "automationId": "hello/triage", "path": "tasks", "kinds": ["changed"] }),
            "an id outside the executor namespaces",
        ),
        (
            json!({ "automationId": AUTOMATION, "path": "tasks" }),
            "no kinds",
        ),
        (
            json!({ "automationId": AUTOMATION, "path": "tasks", "kinds": [] }),
            "an empty kind list",
        ),
        (
            json!({ "automationId": AUTOMATION, "path": "tasks", "kinds": ["moved"] }),
            "an unknown kind",
        ),
        (
            json!({ "automationId": AUTOMATION, "path": "tasks", "kinds": ["changed"], "fields": null }),
            "null fields",
        ),
        (
            json!({ "automationId": AUTOMATION, "path": "tasks", "kinds": ["changed"], "fields": [] }),
            "an empty field list",
        ),
    ] {
        let error = call_error(
            &transport,
            &handle,
            &mut id,
            "automations.subscribe",
            params,
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams, "{wrong}");
    }

    // The open-time reaper already ran: the stale running claim with an
    // attempt left is pending again (and, as the oldest row, drains first);
    // the exhausted one is terminally failed and never re-served. Neither
    // was written through a change, so their facts are empty.
    let requeued = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "nowMs": 1000, "automationIdPrefix": AUTOMATION }),
    )
    .await;
    assert_eq!(requeued["claimId"], json!("atc_requeue"));
    assert_eq!(requeued["state"], json!("running"));
    assert_eq!(requeued["attempts"], json!(2), "the reclaim retry counts");
    assert_eq!(requeued["trigger"], json!({ "historyId": 100 }));
    assert_eq!(
        requeued["change"],
        json!({
            "kind": "changed",
            "authorOriginId": null,
            "actorKind": null,
            "onBehalfOf": null,
            "sharedAuthor": null,
            "liveCursor": null,
            "fields": [],
            "fieldsOmitted": 0,
        })
    );
    let exhausted_settle = call_error(
        &transport,
        &handle,
        &mut id,
        "automations.settle",
        json!({ "claimId": "atc_exhaust", "state": "done", "nowMs": 1001 }),
    )
    .await;
    assert_eq!(
        exhausted_settle.code,
        ErrorCode::InvalidParams,
        "a claim the reaper terminally failed ({AUTOMATION_RECLAIM_EXHAUSTED}) is not running"
    );

    // A claim drains only under its own automation id prefix.
    let other_executor = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "nowMs": 1002, "automationIdPrefix": "collection:notes#" }),
    )
    .await;
    assert_eq!(other_executor, Value::Null);
    for params in [
        json!({ "automationIdPrefix": "" }),
        json!({ "nowMs": 1002 }),
    ] {
        let error = call_error(
            &transport,
            &handle,
            &mut id,
            "automations.claimNext",
            params,
        )
        .await;
        assert_eq!(
            error.code,
            ErrorCode::InvalidParams,
            "claimNext needs a non-empty prefix"
        );
    }

    let first = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "nowMs": 1003, "automationIdPrefix": AUTOMATION }),
    )
    .await;
    assert_eq!(first["automationId"], json!(AUTOMATION));
    assert_eq!(first["state"], json!("running"));
    assert_eq!(first["attempts"], json!(1));
    assert_eq!(first["run"], json!(1));
    assert_eq!(first["collectionPath"], json!("tasks"));
    assert_eq!(
        first["trigger"],
        json!({ "originId": "origin-a", "originSeq": 1 }),
        "the trigger key is the change's replication coordinate"
    );
    assert_eq!(
        first["change"],
        json!({
            "kind": "changed",
            "authorOriginId": "alice",
            "actorKind": "human",
            "onBehalfOf": null,
            "sharedAuthor": null,
            "liveCursor": null,
            "fields": [{
                "field": "status",
                "historyId": 1,
                "previous": { "value": "open" },
                "next": { "value": "done" },
            }],
            "fieldsOmitted": 0,
        })
    );
    let done = call(
        &transport,
        &handle,
        &mut id,
        "automations.settle",
        json!({ "claimId": first["claimId"], "state": "done", "nowMs": 1004 }),
    )
    .await;
    assert_eq!(done["state"], json!("done"));
    assert!(
        done["change"].get("fields").is_none(),
        "a settle answers the claim without its field facts"
    );
    let resettle = call_error(
        &transport,
        &handle,
        &mut id,
        "automations.settle",
        json!({ "claimId": first["claimId"], "state": "done", "nowMs": 1005 }),
    )
    .await;
    assert_eq!(resettle.code, ErrorCode::InvalidParams);

    let second = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "nowMs": 1006, "automationIdPrefix": AUTOMATION }),
    )
    .await;
    assert_eq!(
        second["trigger"],
        json!({ "originId": "origin-a", "originSeq": 2 })
    );
    let failed = call(
        &transport,
        &handle,
        &mut id,
        "automations.settle",
        json!({
            "claimId": second["claimId"],
            "state": "failed",
            "error": "handler threw",
            "nowMs": 1007,
        }),
    )
    .await;
    assert_eq!(failed["state"], json!("failed"));
    assert_eq!(failed["error"], json!("handler threw"));

    let drained = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "automationIdPrefix": AUTOMATION }),
    )
    .await;
    assert_eq!(drained, Value::Null, "nothing pending remains");

    let failures = call(
        &transport,
        &handle,
        &mut id,
        "automations.failures",
        json!({}),
    )
    .await;
    assert_eq!(
        failures["failures"][0]["claimId"],
        json!("atc_exhaust"),
        "a failure row names its newest failed claim: the reaper's, which \
         ran at open with the real clock"
    );
    while notices.try_recv().is_ok() {}
    let retried = call(
        &transport,
        &handle,
        &mut id,
        "automations.retry",
        json!({ "claimId": second["claimId"], "nowMs": 1008 }),
    )
    .await;
    assert_eq!(retried["state"], json!("pending"));
    assert_eq!(retried["run"], json!(2));
    assert!(retried.get("error").is_none());
    let notice = notices.try_recv().expect("the retry announces the claim");
    assert_eq!(notice.name, AUTOMATION_CLAIMED_EVENT);
    assert_eq!(notice.payload["workspaceId"], json!(WORKSPACE_ID));
    assert_eq!(notice.payload["claimId"], second["claimId"]);
    assert_eq!(notice.payload["state"], json!("pending"));
    assert_eq!(notice.payload["run"], json!(2));
    let again = call(
        &transport,
        &handle,
        &mut id,
        "automations.retry",
        json!({ "claimId": second["claimId"], "nowMs": 1009 }),
    )
    .await;
    assert_eq!(again, retried, "a pending claim is returned unchanged");
    assert!(
        notices.try_recv().is_err(),
        "an unchanged retry announces nothing"
    );
    let rerun = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "nowMs": 1010, "automationIdPrefix": AUTOMATION }),
    )
    .await;
    assert_eq!(rerun["claimId"], second["claimId"]);
    assert_eq!(
        (rerun["attempts"].clone(), rerun["run"].clone()),
        (json!(2), json!(2)),
        "attempts keep rising, and this is run 2"
    );
    assert_eq!(rerun["change"], second["change"]);

    while notices.try_recv().is_ok() {}
    let released = call(
        &transport,
        &handle,
        &mut id,
        "automations.release",
        json!({ "claimId": rerun["claimId"], "nowMs": 1010 }),
    )
    .await;
    assert_eq!(
        (
            released["state"].clone(),
            released["attempts"].clone(),
            released["run"].clone()
        ),
        (json!("pending"), json!(1), json!(2))
    );
    assert!(notices.try_recv().is_err(), "a release announces nothing");
    let error = call_error(
        &transport,
        &handle,
        &mut id,
        "automations.release",
        json!({ "claimId": rerun["claimId"] }),
    )
    .await;
    assert_eq!(
        error.code,
        ErrorCode::InvalidParams,
        "a pending claim cannot be released"
    );
    let rerun = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "nowMs": 1010, "automationIdPrefix": AUTOMATION }),
    )
    .await;
    assert_eq!(rerun["claimId"], second["claimId"]);
    assert_eq!(
        (rerun["attempts"].clone(), rerun["run"].clone()),
        (json!(2), json!(2)),
        "the released serve did not count"
    );
    call(
        &transport,
        &handle,
        &mut id,
        "automations.settle",
        json!({ "claimId": rerun["claimId"], "state": "done", "nowMs": 1011 }),
    )
    .await;
    let stopped_claim_id = {
        let history = call(
            &transport,
            &handle,
            &mut id,
            "automations.listClaims",
            json!({ "automationId": AUTOMATION }),
        )
        .await;
        let claims = history["claims"].as_array().expect("claims array").clone();
        assert_eq!(
            claims
                .iter()
                .map(|claim| claim["createdAtMs"].as_i64().expect("created"))
                .collect::<Vec<_>>(),
            vec![40, 30, 20, 6, 5],
            "the history lists every state, newest first"
        );
        assert_eq!(
            claims
                .iter()
                .map(|claim| claim["state"].as_str().expect("state"))
                .collect::<Vec<_>>(),
            vec!["failed", "done", "done", "failed", "running"]
        );
        assert!(
            claims
                .iter()
                .all(|claim| claim["change"].get("fields").is_none()),
            "the history carries no field facts"
        );
        assert_eq!(claims[0]["error"], json!(AUTOMATION_CHAIN_STOPPED));
        assert_eq!(history["next"], Value::Null, "one page holds them all");

        let mut paged = Vec::new();
        let mut before = Value::Null;
        loop {
            let mut params = json!({ "automationId": AUTOMATION, "limit": 2 });
            if !before.is_null() {
                params["before"] = before.clone();
            }
            let page = call(
                &transport,
                &handle,
                &mut id,
                "automations.listClaims",
                params,
            )
            .await;
            paged.extend(page["claims"].as_array().expect("claims").iter().cloned());
            before = page["next"].clone();
            if before.is_null() {
                break;
            }
        }
        assert_eq!(paged, claims, "the pages hold the same history");
        let error = call_error(
            &transport,
            &handle,
            &mut id,
            "automations.listClaims",
            json!({ "automationId": AUTOMATION, "before": "not-a-cursor" }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);

        let found = call(
            &transport,
            &handle,
            &mut id,
            "automations.getClaim",
            json!({ "claimId": claims[4]["claimId"] }),
        )
        .await;
        assert_eq!(
            found["claim"], claims[4],
            "an exact lookup finds the oldest"
        );
        let missing = call(
            &transport,
            &handle,
            &mut id,
            "automations.getClaim",
            json!({ "claimId": "atc_missing" }),
        )
        .await;
        assert_eq!(missing["claim"], Value::Null);
        let error = call_error(
            &transport,
            &handle,
            &mut id,
            "automations.getClaim",
            json!({ "claimId": "atc_x", "automationId": AUTOMATION }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
        claims[0]["claimId"].clone()
    };
    for (claim_id, wrong) in [
        (stopped_claim_id, "a claim the chain depth cap stopped"),
        (first["claimId"].clone(), "a done claim"),
        (json!("atc_missing"), "an unknown claim"),
    ] {
        let error = call_error(
            &transport,
            &handle,
            &mut id,
            "automations.retry",
            json!({ "claimId": claim_id }),
        )
        .await;
        assert_eq!(
            error.code,
            ErrorCode::InvalidParams,
            "{wrong} cannot run again"
        );
    }

    // The failure surface aggregates the failed rows — the chain stop, the
    // reaper-exhausted claim, and the settled failure that was retried —
    // into one row per automation with the newest error and a generation
    // that counts every failure. The reaper ran at workspace.open with the
    // real clock, so its failure is the newest.
    let failures = call(
        &transport,
        &handle,
        &mut id,
        "automations.failures",
        json!({}),
    )
    .await;
    let rows = failures["failures"].as_array().expect("failures array");
    assert_eq!(rows.len(), 1, "one row per automation: {rows:?}");
    assert_eq!(rows[0]["automationId"], json!(AUTOMATION));
    assert_eq!(
        rows[0]["chainStopped"],
        json!(false),
        "the newest failure ran and can be retried"
    );
    assert_eq!(
        rows[0]["generation"],
        json!(3),
        "the generation counts every failure, including a retried one"
    );
    assert_eq!(
        rows[0]["error"],
        json!(AUTOMATION_RECLAIM_EXHAUSTED),
        "the newest failure's error wins"
    );

    for (params, wrong) in [
        (
            json!({ "claimId": "atc_x", "state": "done", "error": "boom" }),
            "done carries error text",
        ),
        (
            json!({ "claimId": "atc_x", "state": "failed" }),
            "failed without error text",
        ),
        (
            json!({ "claimId": "atc_x", "state": "paused" }),
            "unknown settle state",
        ),
    ] {
        let error = call_error(&transport, &handle, &mut id, "automations.settle", params).await;
        assert_eq!(error.code, ErrorCode::InvalidParams, "{wrong}");
    }

    // Long past 30 days, the two done claims and the older failure leave run
    // history. The newest failure, which the notice offers, stays, and every
    // failure stays counted.
    let pruned = call(
        &transport,
        &handle,
        &mut id,
        "automations.pruneHistory",
        json!({ "keep": [], "nowMs": 10_000_000_000_000_i64 }),
    )
    .await;
    assert_eq!(pruned, json!({ "pruned": 3, "more": false }));
    let history = call(
        &transport,
        &handle,
        &mut id,
        "automations.listClaims",
        json!({ "automationId": AUTOMATION }),
    )
    .await;
    assert_eq!(
        history["claims"]
            .as_array()
            .expect("claims")
            .iter()
            .map(|claim| claim["state"].as_str().expect("state"))
            .collect::<Vec<_>>(),
        vec!["failed", "running"]
    );
    let failures = call(
        &transport,
        &handle,
        &mut id,
        "automations.failures",
        json!({}),
    )
    .await;
    assert_eq!(failures["failures"][0]["generation"], json!(3));
    assert_eq!(
        failures["failures"][0]["error"],
        json!(AUTOMATION_RECLAIM_EXHAUSTED)
    );
}

/// A record an automation creates through `versionedText.write`, as the
/// desktop's `collections.createRecord` does, is added as that
/// automation's change: the moment records the author, and the added claim
/// names it at its depth.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_record_an_automation_writes_through_rpc_is_added_as_its_change() {
    const STAMP: &str = "collection:tasks#stamp";
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let db = engine_db_path(&scratch).expect("engine db path");
    {
        let mut store = EngineStore::open(&db, 1).expect("open store");
        store.bind_root_token(TOKEN, &NoFaults).expect("bind token");
        store
            .write_with(&NoFaults, |tx| {
                subscribe_automation_in_tx(
                    tx,
                    WORKSPACE_ID,
                    &AutomationSubscription {
                        automation_id: "collection:tasks#watch".to_owned(),
                        prefix: "tasks".to_owned(),
                        kinds: vec![AutomationChangeKind::Added],
                        fields: None,
                    },
                    5,
                )
            })
            .expect("subscribe");
        let mut versions = VersionedTextStore::new(&mut store);
        versions
            .ensure_main_version(WORKSPACE_ID, "main", 1, &NoFaults)
            .expect("main version");
        versions
            .write_text(
                &WriteText {
                    workspace_id: WORKSPACE_ID.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-schema".to_owned(),
                    path: "tasks/collection.yaml".to_owned(),
                    text: "fields:\n  status:\n    type: text\n".to_owned(),
                    moment_id: "schema".to_owned(),
                    metadata_origin: "test".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("seed the schema");
    }
    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(service);
    let mut id = 0;
    let open = async |id: &mut u64| -> WorkspaceHandle {
        *id += 1;
        let opened = call_with_busy_retry(
            &transport,
            RequestContext::unbounded(),
            request(
                *id,
                "workspace.open",
                None,
                json!({
                    "rootDir": scratch.path().to_string_lossy(),
                    "workspaceId": WORKSPACE_ID,
                    "captureMode": "none",
                }),
            ),
        )
        .await
        .expect("open workspace");
        serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle")
    };
    let handle = open(&mut id).await;
    call(
        &transport,
        &handle,
        &mut id,
        "versionedText.write",
        json!({
            "versionId": "main",
            "publish": true,
            "createOnly": true,
            "objectId": "object-beta",
            "path": "tasks/beta.md",
            "text": "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\nstatus: open\n---\n\nBody",
            "momentId": "beta-created",
            "origin": "api",
            "author": {
                "kind": "automation",
                "automationId": STAMP,
                "onBehalfOf": "local",
                "depth": 2,
            },
        }),
    )
    .await;
    assert!(
        std::fs::read_to_string(scratch.path().join("tasks/beta.md"))
            .expect("published record")
            .contains("rec_bbbbbbbbbbbbbbbbbbbbbbbbbb")
    );
    let before = std::fs::read(scratch.path().join("tasks/beta.md")).expect("before collision");
    let collision = call_error(
        &transport,
        &handle,
        &mut id,
        "versionedText.write",
        json!({
            "versionId": "main", "publish": true, "createOnly": true, "path": "tasks/beta.md",
            "text": "must not replace beta", "momentId": "collision-loser", "origin": "api",
        }),
    )
    .await;
    assert_eq!(collision.message, "target-path-exists");
    assert_eq!(
        std::fs::read(scratch.path().join("tasks/beta.md")).expect("after collision"),
        before
    );
    call(&transport, &handle, &mut id, "workspace.close", json!({})).await;
    {
        let mut store = EngineStore::open(&db, 2).expect("reopen store");
        assert!(
            VersionedTextStore::new(&mut store)
                .get_moment(WORKSPACE_ID, "collision-loser")
                .expect("loser history")
                .is_none()
        );
        store
            .write_with(&NoFaults, |tx| {
                let reconciliation = reconcile_collections_in_tx(tx, WORKSPACE_ID, "main")?;
                claim_record_lifecycle_in_tx(
                    tx,
                    WORKSPACE_ID,
                    "main",
                    &reconciliation.lifecycle,
                    20,
                )
            })
            .expect("bind the record and claim its addition");
    }
    let handle = open(&mut id).await;
    let added = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({ "automationIdPrefix": "collection:" }),
    )
    .await;
    assert_eq!(added["automationId"], json!("collection:tasks#watch"));
    assert_eq!(added["change"]["kind"], json!("added"));
    assert_eq!(added["change"]["authorOriginId"], json!(STAMP));
    assert_eq!(added["change"]["actorKind"], json!("automation"));
    assert_eq!(added["depth"], json!(2));
}

#[tokio::test]
async fn make_durable_requires_a_running_local_claim_and_preserves_recovery_age() {
    let scratch = ScratchDir::new().unwrap();
    write_root_binding(scratch.path(), TOKEN).unwrap();
    seed_claims(&scratch);
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID}),
        ),
    )
    .await
    .unwrap();
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    let mut id = 1;
    let claim = call(
        &transport,
        &handle,
        &mut id,
        "automations.claimNext",
        json!({"automationIdPrefix": AUTOMATION}),
    )
    .await;
    let claim_id = &claim["claimId"];
    for use_wire_key in [false, true] {
        id += 1;
        let marker = format!("\0automation-durability:{WORKSPACE_ID}");
        let mut collision = request(
            id,
            "versionedText.write",
            Some(handle.clone()),
            json!({
                "versionId": "main", "path": "collision.md", "text": "collision", "origin": "api"
            }),
        );
        if use_wire_key {
            collision.idempotency_key = Some(marker);
        } else {
            collision.params["requestId"] = json!(marker);
        }
        let error = transport
            .call(RequestContext::unbounded(), collision)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams);
        assert_eq!(error.message, "invalid-request-id");
    }
    for _ in 0..2 {
        assert_eq!(
            call(
                &transport,
                &handle,
                &mut id,
                "automations.makeDurable",
                json!({"claimId": claim_id})
            )
            .await,
            json!({})
        );
    }
    let after = call(
        &transport,
        &handle,
        &mut id,
        "automations.getClaim",
        json!({"claimId": claim_id}),
    )
    .await;
    assert_eq!(after["claim"]["updatedAtMs"], claim["updatedAtMs"]);
    assert_eq!(after["claim"]["attempts"], claim["attempts"]);
    id += 2;
    let (valid, unknown) = tokio::join!(
        transport.call(
            RequestContext::unbounded(),
            request(
                id - 1,
                "automations.makeDurable",
                Some(handle.clone()),
                json!({"claimId":claim_id})
            )
        ),
        transport.call(
            RequestContext::unbounded(),
            request(
                id,
                "automations.makeDurable",
                Some(handle.clone()),
                json!({"claimId":"unknown"})
            )
        ),
    );
    valid.unwrap();
    assert_eq!(unknown.unwrap_err().code, ErrorCode::InvalidParams);
    assert_eq!(
        call_error(
            &transport,
            &handle,
            &mut id,
            "automations.makeDurable",
            json!({"claimId": "unknown"})
        )
        .await
        .code,
        ErrorCode::InvalidParams
    );
    call(
        &transport,
        &handle,
        &mut id,
        "automations.settle",
        json!({"claimId": claim_id, "state": "done"}),
    )
    .await;
    assert_eq!(
        call_error(
            &transport,
            &handle,
            &mut id,
            "automations.makeDurable",
            json!({"claimId": claim_id})
        )
        .await
        .code,
        ErrorCode::InvalidParams
    );
    call(
        &transport,
        &handle,
        &mut id,
        "automations.makeDurable",
        json!({}),
    )
    .await;
    call(&transport, &handle, &mut id, "workspace.close", json!({})).await;
    let store = EngineStore::open(&engine_db_path(&scratch).unwrap(), 2).unwrap();
    store
        .read_with(|conn| {
            let seq: i64 = conn.query_row(
                "SELECT result_seq FROM engine_requests WHERE kind = 'automation-durability'",
                [],
                |row| row.get(0),
            )?;
            assert!([-1, -2].contains(&seq));
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
}

#[tokio::test]
async fn make_durable_record_creation_replay_does_not_resurrect_a_deleted_record() {
    let scratch = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(&transport,RequestContext::unbounded(), request(1, "workspace.open", None,
        json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID, "captureMode": "none"}))).await.unwrap();
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    let mut id = 1;
    let create = json!({"versionId": "main", "path": "record.md", "text": "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\n---\n",
        "origin": "api", "publish": true, "createOnly": true});
    id += 1;
    common::call_keyed(
        &transport,
        &handle,
        id,
        "versionedText.write",
        "automation-create:stable",
        create.clone(),
    )
    .await;
    assert!(scratch.path().join("record.md").exists());
    call(
        &transport,
        &handle,
        &mut id,
        "versionedText.delete",
        json!({"versionId": "main", "path": "record.md", "origin": "api"}),
    )
    .await;
    // The desktop removes the file after committing its canonical deletion.
    std::fs::remove_file(scratch.path().join("record.md")).unwrap();
    assert!(!scratch.path().join("record.md").exists());
    id += 1;
    let replay = common::call_keyed(
        &transport,
        &handle,
        id,
        "versionedText.write",
        "automation-create:stable",
        create,
    )
    .await;
    assert_eq!(replay["deduped"], true);
    assert!(!scratch.path().join("record.md").exists());
    call(&transport, &handle, &mut id, "workspace.close", json!({})).await;
}

#[test]
#[ignore = "machine-local durability measurement"]
fn make_durable_barrier_cost() {
    let scratch = ScratchDir::new().unwrap();
    let path = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&path, 1).unwrap();
    // Disable auto-checkpoints to measure the FULL commit itself.
    store
        .read_with(|conn| conn.pragma_update(None, "wal_autocheckpoint", 0))
        .unwrap();
    let wal = path.with_file_name("engine.db-wal");
    let before = std::fs::metadata(&wal).unwrap().len();
    let mut samples = Vec::new();
    for index in 0..260 {
        let start = std::time::Instant::now();
        dohc_engine_domain::make_writes_durable(&mut store, WORKSPACE_ID, &NoFaults).unwrap();
        if index >= 10 {
            samples.push(start.elapsed().as_secs_f64() * 1000.0);
        }
        assert_eq!(store.synchronous_setting().unwrap(), 1);
    }
    assert!(
        std::fs::metadata(&wal).unwrap().len() > before + 250 * 4096,
        "every barrier must produce WAL frames, including repeated calls"
    );
    println!("barrier_raw_ms={samples:?}");
    samples.sort_by(f64::total_cmp);
    println!(
        "barrier n={} median_ms={} p95_ms={}",
        samples.len(),
        (samples[124] + samples[125]) / 2.0,
        samples[237]
    );
}
