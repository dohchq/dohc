use dohc_engine_collab::live_object_binding::LiveObjectBinding;
use dohc_engine_collab::live_update_application::{
    AdmittedLiveUpdate, AdmittedLiveUpdateMetadata, ApplicationError, ApplicationHostCoordinate,
    ApplicationPending, ApplicationResult, LiveUpdateReceipt, RelayAcceptedLiveUpdate,
    ServerDerivedLiveUpdateAuthority,
};
use dohc_engine_collab::{ContentKind, DocKey, Regime, Ydoc, durable};
use dohc_engine_runtime::actor::{ActorLiveApplicationHandle, ActorLiveApplicationOwner};
use dohc_engine_runtime::{ActorHandle, RuntimeError, WorkspaceSupervisor};
use dohc_engine_storage::{
    EngineStore, FaultPoint, NoFaults, StorageError, hex_sha256, put_binary_blob_with_sha,
};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::path::PathBuf;
use std::sync::Arc;

fn binding() -> LiveObjectBinding {
    LiveObjectBinding {
        workspace_id: "workspace".into(),
        main_version_id: "main".into(),
        object_id: "one".into(),
        lineage_claim_id: hex_sha256(&Ydoc::wire().encode_full_state()),
        current_path: "one.md".into(),
        selector_paths: vec!["one.md".into()],
        restore_fence_generation: 7,
    }
}
fn coordinate() -> ApplicationHostCoordinate {
    ApplicationHostCoordinate {
        host_id: "host".into(),
        host_epoch: 2,
        instance_id: "instance".into(),
        connection_id: "connection".into(),
    }
}
fn fixture() -> (ScratchDir, PathBuf, WorkspaceSupervisor, ActorHandle) {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&db, 0).unwrap();
    dohc_engine_domain::VersionedTextStore::new(&mut store)
        .ensure_main_version("workspace", "main", 0, &NoFaults)
        .unwrap();
    let binding = binding();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms)
                 VALUES ('workspace',?1,0)",
                [&binding.object_id],
            )
            .unwrap();
            Ok::<_, StorageError>(())
        })
        .unwrap();
    let key = DocKey::new("workspace", "main", &binding.object_id).unwrap();
    durable::ensure_marker(
        &mut store,
        &key,
        ContentKind::Plaintext,
        Regime::Replicated,
        &NoFaults,
        0,
    )
    .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            put_binary_blob_with_sha(
                tx,
                &Ydoc::wire().encode_full_state(),
                &binding.lineage_claim_id,
            )
            .unwrap();
            tx.execute(
                "UPDATE ydoc_docs SET lineage_claim_status='exact',lineage_claim_id=?1,path=?2
                 WHERE object_id=?3",
                rusqlite::params![
                    binding.lineage_claim_id,
                    binding.current_path,
                    binding.object_id
                ],
            )
            .unwrap();
            Ok::<_, StorageError>(())
        })
        .unwrap();
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    (scratch, db, supervisor, actor)
}
async fn registered(
    actor: &ActorHandle,
) -> (ActorLiveApplicationOwner, ActorLiveApplicationHandle) {
    let owner = actor
        .live_application_owner("workspace".into())
        .await
        .unwrap();
    let handle = owner
        .register("relay-A".into(), coordinate(), binding())
        .await
        .unwrap();
    (owner, handle)
}
fn event(delivery: &str, cursor: i64, bytes: Vec<u8>) -> AdmittedLiveUpdate {
    AdmittedLiveUpdate {
        metadata: AdmittedLiveUpdateMetadata {
            accepted: RelayAcceptedLiveUpdate {
                receipt: LiveUpdateReceipt {
                    delivery_id: delivery.into(),
                    update_digest: hex_sha256(&bytes),
                    journal_cursor: cursor,
                    accepting_host_epoch: 1,
                },
                binding: binding(),
                authority: ServerDerivedLiveUpdateAuthority::Owner {
                    principal_id: "person".into(),
                },
                received_at_ms: 2,
            },
            first_seen: vec![],
            canonical_version: None,
            author_snapshot: None,
            first_seen_deletes: None,
            checkpoint_coverage: None,
        },
        update_bytes: bytes,
    }
}
fn ack(
    result: ApplicationResult,
) -> dohc_engine_collab::live_update_application::LiveUpdateHostApplicationAck {
    match result {
        ApplicationResult::Applied(value, _) => value,
        other => panic!("expected ACK: {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dependencies_and_commit_crashes_recover_through_the_real_actor() {
    for delete in [false, true] {
        for parked in [false, true] {
            let (_scratch, db, supervisor, actor) = fixture();
            let producer = Ydoc::wire();
            let first = producer.plaintext_insert(0, "x");
            let dependent = if delete {
                producer.plaintext_delete(0, 1)
            } else {
                producer.plaintext_insert(1, "y")
            };
            let actor = if parked {
                supervisor.close(&db).unwrap();
                let mut store = EngineStore::open(&db, 2).unwrap();
                store
                    .write_with(&NoFaults, |tx| {
                        durable::record_update_in_tx(
                            tx,
                            &DocKey::new("workspace", "main", "one").unwrap(),
                            &dependent,
                            None,
                            None,
                            2,
                        )
                    })
                    .unwrap();
                drop(store);
                supervisor.open(&db, 3).unwrap().actor
            } else {
                actor
            };
            let (_owner, handle) = registered(&actor).await;
            let update = event("dependent", 2, dependent);
            assert_eq!(
                handle
                    .apply(update.clone(), Arc::new(NoFaults), 100_000_000)
                    .await
                    .unwrap(),
                ApplicationResult::Pending(ApplicationPending::DependenciesUnresolved)
            );
            ack(handle
                .apply(event("first", 1, first), Arc::new(NoFaults), 100_000_000)
                .await
                .unwrap());
            let crash = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
            assert!(matches!(
                handle
                    .apply(update.clone(), crash.clone(), 100_000_000)
                    .await,
                Err(RuntimeError::LiveApplication(ApplicationError::Interrupted))
            ));
            assert!(crash.fired());
            let restarted = supervisor.restart(&db, 5).unwrap();
            let (_new_owner, new) = registered(&restarted).await;
            assert!(matches!(
                handle
                    .apply(update.clone(), Arc::new(NoFaults), 100_000_000)
                    .await,
                Err(RuntimeError::ActorUnavailable)
            ));
            assert!(
                ack(new
                    .apply(update, Arc::new(NoFaults), 100_000_000)
                    .await
                    .unwrap())
                .application_replayed
            );
            supervisor.close(&db).unwrap();
            let store = EngineStore::open(&db, 6).unwrap();
            assert_eq!(
                store
                    .table_row_count("live_device_update_applications")
                    .unwrap(),
                2
            );
            let doc = store
                .read_with(|conn| {
                    durable::load_doc_in(conn, &DocKey::new("workspace", "main", "one").unwrap())
                })
                .unwrap();
            assert!(
                dohc_engine_collab::replay_parity::structurally_equal_v2_for_test(&doc, &producer)
                    .unwrap()
            );
        }
    }
}
