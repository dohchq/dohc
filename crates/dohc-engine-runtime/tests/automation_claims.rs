//! The origin-device automation trigger (ADR 0008) through the real local
//! apply path: a committed `ydoc_record_update` with a registered
//! subscription inserts exactly one pending claim, in the append's own
//! transaction, keyed by the journaled replication coordinate and carrying
//! the change's kind, actor, and field facts. A field-filtered subscription
//! claims only its fields' changes, and each executor drains only its own
//! automation id prefix. A replay of the same update dedupes into no second
//! claim, and a peer applying the same ops by replication claims nothing at
//! all — the non-origin device's half of the two-device exactly-once rule.

use dohc_engine_collab::{ContentKind, DocKey, Regime, Ydoc};
use dohc_engine_domain::{
    AutomationChange, AutomationChangeKind, AutomationClaimState, AutomationFactValue,
    AutomationFieldFact, AutomationSettle, AutomationSubscription, AutomationTrigger,
    ChangeActorKind, ChangeAttribution, VersionedTextStore, WriteText, subscribe_automation,
};
use dohc_engine_runtime::{CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_sync::{NoLiveLeases, ReplicationEnvelope, apply_ydoc_envelope};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::path::Path;
use std::sync::Arc;

const WS: &str = "ws-automation-claims";
const PATH: &str = "tasks/alpha.md";
const OBJECT: &str = "automation-claim-record-object";
const RECORD: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const AUTOMATION: &str = "collection:tasks#triage";

fn subscription(automation_id: &str, field: Option<&str>) -> AutomationSubscription {
    AutomationSubscription {
        automation_id: automation_id.to_owned(),
        prefix: "tasks".to_owned(),
        kinds: vec![AutomationChangeKind::Added, AutomationChangeKind::Changed],
        fields: field.map(|field| vec![field.to_owned()]),
    }
}

fn seed_identity(db: &Path, workspace_id: &str) {
    let mut store = EngineStore::open(db, 9_103).expect("open store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'origin-local', 'epoch-local', 'stream-local', 1)",
                rusqlite::params![workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed identity");
}

fn enable_sync(db: &Path, workspace_id: &str) {
    seed_identity(db, workspace_id);
    let mut store = EngineStore::open(db, 9_106).expect("open store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO sync_relay_push_state \
                 (workspace_id, origin_id, pushed_seq) VALUES (?1, 'origin-local', 0)",
                rusqlite::params![workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("enable sync");
}

fn seed_collection_replica(db: &Path, workspace_id: &str, object_id: &str, path: &str, text: &str) {
    let mut store = EngineStore::open(db, 9_110).expect("open collection replica");
    let mut versions = VersionedTextStore::new(&mut store);
    versions
        .ensure_main_version(workspace_id, "main", 1, &NoFaults)
        .expect("collection main version");
    versions
        .write_text(
            &WriteText {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                object_id: "collection-schema-object".to_owned(),
                path: "tasks/collection.yaml".to_owned(),
                text: "fields:\n  status:\n    type: text\n".to_owned(),
                moment_id: "collection-schema-moment".to_owned(),
                metadata_origin: "test".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("seed collection schema");
    versions
        .write_text(
            &WriteText {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                object_id: object_id.to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: "collection-record-moment".to_owned(),
                metadata_origin: "test".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 3,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("seed collection record");
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_domain::reconcile_collections_in_tx(tx, workspace_id, "main")?;
            dohc_engine_domain::set_collection_adoption_state_in_tx(
                tx,
                workspace_id,
                "main",
                path,
                RECORD,
                "adopted",
            )
        })
        .expect("bind adopted collection record");
}

#[derive(Debug, Clone)]
struct LoggedOp {
    origin_id: String,
    origin_seq: i64,
    op_kind: String,
    payload: serde_json::Value,
    recorded_at_ms: i64,
}

fn local_ydoc_ops(db: &Path) -> Vec<LoggedOp> {
    let store = EngineStore::open(db, 9_100).expect("open store");
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT origin_id, origin_seq, op_kind, payload_json, recorded_at_ms \
                 FROM replication_log WHERE imported = 0 AND op_kind = 'ydoc.update' \
                 ORDER BY origin_id, origin_seq",
            )?;
            let rows = stmt
                .query_map([], |row| {
                    let payload: String = row.get(3)?;
                    Ok(LoggedOp {
                        origin_id: row.get(0)?,
                        origin_seq: row.get(1)?,
                        op_kind: row.get(2)?,
                        payload: serde_json::from_str(&payload).expect("payload json"),
                        recorded_at_ms: row.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, rusqlite::Error>(rows)
        })
        .expect("read local ops")
}

fn blob_bytes(db: &Path, sha: &str) -> Vec<u8> {
    let store = EngineStore::open(db, 9_104).expect("open store");
    store
        .get_binary_blob(sha)
        .expect("read blob")
        .expect("the journaled blob exists locally")
}

fn claim_rows(db: &Path, workspace_id: &str) -> Vec<(String, String, Option<String>, Option<i64>)> {
    let store = EngineStore::open(db, 9_120).expect("open store");
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT automation_id, state, trigger_origin_id, trigger_origin_seq \
                 FROM automation_claims WHERE workspace_id = ?1 \
                 ORDER BY created_at_ms, claim_id",
            )?;
            let rows = stmt
                .query_map([workspace_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, rusqlite::Error>(rows)
        })
        .expect("read claims")
}

#[tokio::test]
async fn a_publish_announces_the_outside_edit_it_captured() {
    check_captured_claim(false).await;
}

#[tokio::test]
async fn cancelling_publish_after_capture_preserves_the_announced_claim() {
    check_captured_claim(true).await;
}

async fn check_captured_claim(cancel_after_capture: bool) {
    let scratch = ScratchDir::new().unwrap();
    let root = scratch.path();
    let db = engine_db_path(&scratch).unwrap();
    let initial = format!("---\nid: {RECORD}\nstatus: open\n---\n\nAlpha");
    seed_collection_replica(&db, WS, OBJECT, PATH, &initial);
    enable_sync(&db, WS);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 10).unwrap().actor;
    actor
        .automation_subscribe(
            WS.into(),
            subscription(AUTOMATION, Some("status")),
            150,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let token = CancellationToken::new();
    let cancel = token.clone();
    let (sent, received) = std::sync::mpsc::channel();
    actor.listen_for_automation_claims(Arc::new(move |claims| {
        sent.send(claims.to_vec()).unwrap();
        if cancel_after_capture {
            cancel.cancel();
        }
    }));

    let outside = initial.replace("status: open", "status: done");
    std::fs::create_dir_all(root.join("tasks")).unwrap();
    std::fs::write(root.join(PATH), &outside).unwrap();
    // The publish changes only the body. Only the disk edit changed status.
    let published = actor
        .versioned_text_publish(
            WriteText {
                workspace_id: WS.into(),
                version_id: "main".into(),
                object_id: OBJECT.into(),
                path: PATH.into(),
                text: format!("{outside} updated"),
                moment_id: "published".into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 200,
                request_id: Some("publish".into()),
            },
            root.into(),
            dohc_engine_runtime::WriteConditions {
                expected_sha256: Some(dohc_engine_storage::hex_sha256(outside.as_bytes())),
                ..Default::default()
            },
            None,
            Arc::new(()),
            Arc::new(NoFaults),
            token,
        )
        .await;
    if cancel_after_capture {
        assert!(matches!(
            published,
            Err(dohc_engine_runtime::RuntimeError::Cancelled)
        ));
        assert_eq!(std::fs::read_to_string(root.join(PATH)).unwrap(), outside);
    } else {
        assert!(published.unwrap().write.automation_claims.is_empty());
    }
    supervisor.close(&db).unwrap();
    assert_eq!(claim_rows(&db, WS).len(), 1);
    let announcements: Vec<_> = received.try_iter().flatten().collect();
    assert_eq!(announcements.len(), 1);
    assert_eq!(announcements[0].automation_id, AUTOMATION);
    assert_eq!(announcements[0].record_id.as_deref(), Some(RECORD));
    assert_eq!(announcements[0].state, AutomationClaimState::Pending);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_local_apply_claims_exactly_once_and_a_synced_apply_never_claims() {
    let initial = format!("---\nid: {RECORD}\nstatus: open\n---\n\nAlpha");
    let source_scratch = ScratchDir::new().expect("source scratch");
    let source_db = engine_db_path(&source_scratch).expect("source db");
    let peer_scratch = ScratchDir::new().expect("peer scratch");
    let peer_db = engine_db_path(&peer_scratch).expect("peer db");
    seed_collection_replica(&source_db, WS, OBJECT, PATH, &initial);
    seed_collection_replica(&peer_db, WS, OBJECT, PATH, &initial);
    enable_sync(&source_db, WS);

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor
        .open(&source_db, 10)
        .expect("open source actor")
        .actor;
    let key = DocKey::new(WS, "main", OBJECT).expect("collection document key");
    let doc = Ydoc::wire();
    doc.rewrite_content_to_markdown(ContentKind::Richdoc, &initial)
        .expect("seed collection rich document");
    let base = handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Richdoc,
            Regime::LocalOnly,
            doc.encode_full_state(),
            None,
            None,
            None,
            true,
            None,
            None,
            100,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("originate collection base");
    assert!(
        base.automation_claims.is_empty(),
        "nothing is subscribed yet, so the seed claims nothing"
    );

    handle
        .automation_subscribe(
            WS.to_owned(),
            subscription(AUTOMATION, None),
            150,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("subscribe automation");
    // A second automation watches only another field: the status edit
    // below costs it nothing.
    handle
        .automation_subscribe(
            WS.to_owned(),
            subscription("collection:tasks#priority", Some("priority")),
            150,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("subscribe field-filtered automation");

    let edit = doc.frontmatter_set("status", "done").unwrap();
    let append = handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Richdoc,
            Regime::LocalOnly,
            edit.clone(),
            Some("agent-editor".to_owned()),
            Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Agent,
                on_behalf_of: Some("user:ice".to_owned()),
                depth: 0,
                run: None,
                agent_run_id: None,
            }),
            base.lineage_claim_id.clone(),
            false,
            None,
            None,
            200,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("apply status edit");
    assert_eq!(
        append.automation_claims.len(),
        1,
        "one subscription, one committed change, exactly one claim"
    );
    let claim = &append.automation_claims[0];
    assert_eq!(claim.automation_id, AUTOMATION);
    assert_eq!(claim.state, AutomationClaimState::Pending);
    assert_eq!(claim.collection_path.as_deref(), Some("tasks"));
    assert_eq!(claim.record_id.as_deref(), Some(RECORD));
    let facts = append
        .outcome
        .record_facts
        .as_ref()
        .expect("the edit derives record facts");
    let (origin_id, origin_seq) = facts
        .source
        .clone()
        .expect("a journaled local apply carries its own coordinate");
    assert_eq!(
        claim.trigger,
        AutomationTrigger::Coordinate {
            origin_id,
            origin_seq,
        },
        "the claim key is the same coordinate every peer derives"
    );
    assert_eq!(
        claim.change,
        AutomationChange {
            shared_author: None,
            live_cursor: None,
            kind: AutomationChangeKind::Changed,
            author_origin_id: Some("agent-editor".to_owned()),
            actor_kind: Some(ChangeActorKind::Agent),
            on_behalf_of: Some("user:ice".to_owned()),
        },
        "the claim names the change's kind and actor"
    );
    let (served, served_facts) = handle
        .automation_claim_next(
            WS.to_owned(),
            AUTOMATION.to_owned(),
            250,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("claim next")
        .expect("the status claim is pending");
    assert_eq!(served.claim_id, claim.claim_id);
    assert_eq!(
        served_facts.fields,
        vec![AutomationFieldFact {
            field_name: "status".to_owned(),
            history_id: Some(facts.fields[0].history_id),
            previous: Some(AutomationFactValue::Whole {
                value: serde_json::json!("open"),
            }),
            next: Some(AutomationFactValue::Whole {
                value: serde_json::json!("done"),
            }),
        }],
        "the served claim carries the field's previous and next values"
    );
    handle
        .automation_settle(
            WS.to_owned(),
            served.claim_id,
            AutomationSettle::Done,
            260,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("settle the status claim");

    // The identical update again: the append dedupes, derives no facts, and
    // therefore claims nothing — one durable claim per change, ever.
    let replay = handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Richdoc,
            Regime::LocalOnly,
            edit,
            Some("agent-editor".to_owned()),
            None,
            append.lineage_claim_id.clone(),
            false,
            None,
            None,
            300,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("replay the same update");
    assert!(
        replay.automation_claims.is_empty(),
        "a deduped replay inserts no second claim"
    );

    // A change already at the chain depth cap runs nothing: the automation
    // gets a failed `chain-stopped` claim instead of a pending one, so the
    // stop reaches the owner's failure surface.
    let capped = doc.frontmatter_set("status", "capped").unwrap();
    let at_cap = handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Richdoc,
            Regime::LocalOnly,
            capped,
            Some("agent-editor".to_owned()),
            Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Automation,
                on_behalf_of: Some("user:ice".to_owned()),
                depth: dohc_engine_domain::AUTOMATION_CHAIN_DEPTH_CAP,
                run: None,
                agent_run_id: None,
            }),
            replay.lineage_claim_id.clone(),
            false,
            None,
            None,
            400,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("apply depth-capped edit");
    assert!(
        at_cap.outcome.record_facts.is_some(),
        "the capped change itself commits"
    );
    assert_eq!(
        at_cap.automation_claims.len(),
        1,
        "the chain stops at the depth cap, and the stop is recorded"
    );
    assert_eq!(
        at_cap.automation_claims[0].state,
        dohc_engine_domain::AutomationClaimState::Failed,
    );
    assert_eq!(
        at_cap.automation_claims[0].error.as_deref(),
        Some(dohc_engine_domain::AUTOMATION_CHAIN_STOPPED),
    );

    let priority = handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Richdoc,
            Regime::LocalOnly,
            doc.frontmatter_set("priority", "high").unwrap(),
            None,
            Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Human,
                on_behalf_of: None,
                depth: 0,
                run: None,
                agent_run_id: None,
            }),
            at_cap.lineage_claim_id.clone(),
            false,
            None,
            None,
            500,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("apply priority edit");
    assert_eq!(
        priority
            .automation_claims
            .iter()
            .map(|claim| claim.automation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["collection:tasks#priority", AUTOMATION],
    );
    let (collection_claim, _) = handle
        .automation_claim_next(
            WS.to_owned(),
            "collection:tasks#priority".to_owned(),
            510,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("claim next")
        .expect("the collection claim is pending");
    assert_eq!(collection_claim.automation_id, "collection:tasks#priority");
    assert_eq!(
        collection_claim.change.actor_kind,
        Some(ChangeActorKind::Human)
    );
    assert!(
        handle
            .automation_claim_next(
                WS.to_owned(),
                "collection:tasks#priority".to_owned(),
                520,
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .expect("claim next")
            .is_none(),
        "the triage claim waits for its own prefix"
    );
    supervisor.close(&source_db).expect("close source actor");

    let source_claims = claim_rows(&source_db, WS);
    assert_eq!(
        source_claims.len(),
        4,
        "the origin device holds exactly one claim per automation per change, \
         plus the recorded chain stop: {source_claims:?}"
    );
    assert_eq!(source_claims[1].1, "failed", "the stop row is terminal");

    // The peer applies the same ops by replication, with the same
    // subscription registered — and claims nothing: the sync apply path has
    // no claim hook (ADR 0008's origin test is structural).
    let mut peer = EngineStore::open(&peer_db, 300).expect("open peer store");
    subscribe_automation(
        &mut peer,
        WS,
        &subscription(AUTOMATION, None),
        310,
        &NoFaults,
    )
    .expect("peer subscribes the same automation");
    let ops = local_ydoc_ops(&source_db);
    assert!(ops.len() >= 2, "base plus edits journaled: {}", ops.len());
    let first_origin_seq = ops[0].origin_seq;
    for op in &ops {
        let sha = op.payload["updateBlobSha256"]
            .as_str()
            .expect("every ydoc.update names its blob")
            .to_owned();
        let bytes = blob_bytes(&source_db, &sha);
        peer.put_binary_blob(&bytes).expect("copy Y.Doc blob");
        let envelope = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: WS.to_owned(),
            origin_id: op.origin_id.clone(),
            origin_seq: op.origin_seq - first_origin_seq,
            relay_seq: Some(op.origin_seq - first_origin_seq),
            op_kind: op.op_kind.clone(),
            payload: op.payload.clone(),
            recorded_at_ms: op.recorded_at_ms,
        };
        apply_ydoc_envelope(
            &mut peer,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &envelope,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("peer applies replicated collection edit");
    }
    drop(peer);
    let peer_claims = claim_rows(&peer_db, WS);
    assert!(
        peer_claims.is_empty(),
        "the non-origin device never claims: {peer_claims:?}"
    );
}
