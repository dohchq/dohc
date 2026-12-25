use dohc_engine_domain::{DomainError, WriteBinary, WriteText};
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, NoFaults, PostCommitMaterializeOutcome as Outcome,
    RuntimeError, WorkspaceSupervisor, WriteConditions,
};
use dohc_engine_storage::{FaultInjector, FaultPoint};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::{path::Path, sync::Arc};

fn text(key: &str, path: &str, body: &str) -> WriteText {
    WriteText {
        workspace_id: "publish".into(),
        version_id: "main".into(),
        object_id: format!("object-{key}"),
        path: path.into(),
        text: body.into(),
        moment_id: format!("moment-{key}"),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: Some("batch".into()),
        author_json: Some(r#"[{"kind":"agent","agentId":"agent","onBehalfOf":"local"}]"#.into()),
        now_ms: 10,
        request_id: Some(key.into()),
    }
}
fn binary(key: &str) -> WriteBinary {
    let text = text(key, "asset.bin", "");
    WriteBinary {
        workspace_id: text.workspace_id,
        version_id: text.version_id,
        object_id: text.object_id,
        path: text.path,
        bytes: vec![0, 255, 13, 10],
        moment_id: text.moment_id,
        metadata_origin: text.metadata_origin,
        metadata_summary: None,
        metadata_correlation_id: text.metadata_correlation_id,
        author_json: text.author_json,
        now_ms: 10,
        request_id: text.request_id,
    }
}
async fn publish(
    actor: &ActorHandle,
    root: &Path,
    input: WriteText,
    conditions: WriteConditions,
    faults: Arc<dyn FaultInjector>,
) -> Result<dohc_engine_runtime::TextWriteExecutionResult, RuntimeError> {
    actor
        .versioned_text_publish(
            input,
            root.into(),
            conditions,
            None,
            Arc::new(()),
            faults,
            CancellationToken::new(),
        )
        .await
}
async fn count(actor: &ActorHandle) -> i64 {
    actor
        .list_moments(dohc_engine_domain::ListMomentsQuery {
            workspace_id: "publish".into(),
            version_id: None,
            object_id: None,
            limit: 100,
            before_moment_order: None,
        })
        .await
        .expect("count")
        .moments
        .len() as i64
}
fn create() -> WriteConditions {
    WriteConditions {
        create_only: true,
        expected_sha256: None,
        path_clear_since: None,
    }
}
async fn publish_binary(
    actor: &ActorHandle,
    root: &Path,
    input: WriteBinary,
    conditions: WriteConditions,
    faults: Arc<dyn FaultInjector>,
) -> Outcome {
    actor
        .versioned_binary_write_with_conditions(
            input,
            root.into(),
            conditions,
            None,
            Arc::new(()),
            faults,
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .materialize_outcome
}
async fn applied(actor: &ActorHandle, request: &str, moment: &str) -> bool {
    actor
        .publication_applied("publish".into(), request.into(), moment.into())
        .await
        .unwrap()
}

#[tokio::test]
async fn text_crash_recovery_publishes_or_preserves_foreign_bytes_once() {
    for point in [
        FaultPoint::MaterializeAfterJobCommit,
        FaultPoint::MaterializeAfterRenameBeforeComplete,
    ] {
        for outside in [false, true] {
            let scratch = ScratchDir::new().unwrap();
            let db = engine_db_path(&scratch).unwrap();
            let supervisor = WorkspaceSupervisor::new();
            let actor = supervisor.open(&db, 1).unwrap().actor;
            let input = text(
                "crash",
                "large.txt",
                &format!("{}€", "a".repeat(128 * 1024 - 1)),
            );
            let faults = ScriptedFaults::crash_at(point);
            let first = publish(
                &actor,
                scratch.path(),
                input.clone(),
                create(),
                faults.clone(),
            )
            .await
            .unwrap();
            assert!(faults.fired());
            assert_eq!(first.materialize_outcome, Outcome::Error);
            supervisor.close(&db).unwrap();
            if outside {
                std::fs::write(scratch.path().join("large.txt"), "outside").unwrap();
            }
            let actor = supervisor.open(&db, 2).unwrap().actor;
            actor
                .materialize_replay_pending(scratch.path().into(), "publish".into(), 20)
                .await
                .unwrap();
            let retry = publish(
                &actor,
                scratch.path(),
                input.clone(),
                create(),
                Arc::new(NoFaults),
            )
            .await
            .unwrap();
            assert!(retry.write.deduped);
            assert_eq!(
                retry.materialize_outcome,
                if outside {
                    Outcome::Conflict
                } else {
                    Outcome::Applied
                }
            );
            assert_eq!(applied(&actor, "crash", "moment-crash").await, !outside);
            assert_eq!(
                std::fs::read_to_string(scratch.path().join("large.txt")).unwrap(),
                if outside { "outside" } else { &input.text }
            );
            assert_eq!(count(&actor).await, 1);
            supervisor.close(&db).unwrap();
        }
    }
}

async fn seeded(actor: &ActorHandle) -> Vec<(String, String)> {
    actor
        .capture_manifest_seed("publish".into(), "main".into())
        .await
        .unwrap()
        .into_iter()
        .map(|entry| (entry.path, entry.sha256))
        .collect()
}

fn retired(store: &mut dohc_engine_storage::EngineStore, path: &str, delete: bool) -> bool {
    let input = dohc_engine_domain::CaptureRetire {
        workspace_id: "publish".into(),
        version_id: "main".into(),
        path: path.into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms: 50,
        request_id: None,
        only_if_text_head: false,
        only_if_capture_origin: true,
        allow_ydoc_origin: delete,
    };
    let outcome = store.write_with(&NoFaults, |tx| {
        dohc_engine_domain::capture_retire_in_tx(tx, &input)
    });
    match outcome.unwrap() {
        dohc_engine_storage::TxnOutcome::Committed(result) => result.retired.is_some(),
        dohc_engine_storage::TxnOutcome::Crashed { .. } => unreachable!("no faults"),
    }
}

/// Capture's startup manifest holds a file dohc placed itself, so an edit made
/// while dohc was closed counts as a change. A publication that never reached
/// disk, or one a newer job at its path replaced, stays out.
#[tokio::test]
async fn capture_seed_holds_only_publications_that_reached_disk() {
    let scratch = ScratchDir::new().unwrap();
    let root = scratch.path();
    let db = engine_db_path(&scratch).unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let placed = text("placed", "placed.txt", "placed body");
    let placed_sha = dohc_engine_storage::hex_sha256(placed.text.as_bytes());
    let outcome = publish(&actor, root, placed, create(), Arc::new(NoFaults)).await;
    assert_eq!(outcome.unwrap().materialize_outcome, Outcome::Applied);
    let asset = binary("asset");
    let asset_sha = dohc_engine_storage::hex_sha256(&asset.bytes);
    let outcome = publish_binary(&actor, root, asset, create(), Arc::new(NoFaults)).await;
    assert_eq!(outcome, Outcome::Applied);
    let crash = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
    let pending = text("pending", "pending.txt", "never placed");
    let outcome = publish(&actor, root, pending, create(), crash).await;
    assert_eq!(outcome.unwrap().materialize_outcome, Outcome::Error);
    std::fs::write(root.join("taken.txt"), "outside").unwrap();
    let taken = text("taken", "taken.txt", "refused");
    let outcome = publish(
        &actor,
        root,
        taken,
        WriteConditions::default(),
        Arc::new(NoFaults),
    )
    .await;
    assert!(
        matches!(
            outcome,
            Err(RuntimeError::Domain(DomainError::HistoryBehindDisk { .. }))
        ),
        "{outcome:?}"
    );
    assert_eq!(
        seeded(&actor).await,
        [("asset.bin", asset_sha), ("placed.txt", placed_sha)].map(|(p, s)| (p.to_owned(), s))
    );

    // A newer job at the path means the disk may hold something else.
    supervisor.close(&db).unwrap();
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute(
            "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
               preimage_present, preimage_sha256, target_generation, status, created_at_ms, \
               completed_at_ms, operation, workspace_id) \
             SELECT 'newer', target_path, content_sha256, preimage_present, preimage_sha256, \
               target_generation + 100, 'complete', created_at_ms, completed_at_ms, operation, \
               workspace_id FROM materialization_jobs WHERE job_id = 'authored-mat_moment-placed'",
            [],
        )
        .unwrap();
    let actor = supervisor.open(&db, 2).unwrap().actor;
    let paths: Vec<String> = seeded(&actor)
        .await
        .into_iter()
        .map(|(path, _)| path)
        .collect();
    assert_eq!(paths, ["asset.bin"]);
    supervisor.close(&db).unwrap();

    // A file gone from disk retires the same heads, and only for a delete:
    // a placed file capture can no longer track keeps its head.
    let mut store = dohc_engine_storage::EngineStore::open(&db, 3).unwrap();
    assert!(!retired(&mut store, "pending.txt", true));
    assert!(!retired(&mut store, "placed.txt", true));
    assert!(!retired(&mut store, "asset.bin", false));
    assert!(retired(&mut store, "asset.bin", true));
}

/// History runs ahead of the file while a write waits behind a hold. A later
/// write is not refused for that: it waits too, to land in order.
#[tokio::test]
async fn writes_behind_a_hold_wait_instead_of_being_refused() {
    let scratch = ScratchDir::new().unwrap();
    let root = scratch.path();
    let db = engine_db_path(&scratch).unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let placed = text("placed", "held.txt", "placed");
    let outcome = publish(&actor, root, placed, create(), Arc::new(NoFaults)).await;
    assert_eq!(outcome.unwrap().materialize_outcome, Outcome::Applied);
    supervisor.close(&db).unwrap();
    let hold = dohc_engine_storage::capture_file_holds::CaptureFileHold {
        workspace_id: "publish".into(),
        source_version_id: "main".into(),
        object_id: "object-placed".into(),
        path: "held.txt".into(),
        observed_sha256: dohc_engine_storage::hex_sha256(b"placed"),
        observed_size: 6,
        reason: dohc_engine_storage::capture_file_holds::NOT_REPRESENTABLE.into(),
        observed_at_ms: 20,
        attempt_count: 1,
        retry_requested: false,
    };
    let mut store = dohc_engine_storage::EngineStore::open(&db, 2).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::capture_file_holds::record_in(tx, &hold)
        })
        .unwrap();
    drop(store);
    let actor = supervisor.open(&db, 3).unwrap().actor;
    for key in ["first", "second"] {
        let write = WriteText {
            object_id: "object-placed".into(),
            ..text(key, "held.txt", key)
        };
        let outcome = publish(
            &actor,
            root,
            write,
            WriteConditions::default(),
            Arc::new(NoFaults),
        )
        .await;
        assert_eq!(outcome.unwrap().materialize_outcome, Outcome::Parked);
    }
    assert_eq!(count(&actor).await, 3);
    assert_eq!(
        std::fs::read_to_string(root.join("held.txt")).unwrap(),
        "placed"
    );
    supervisor.close(&db).unwrap();
}
