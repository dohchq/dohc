use dohc_engine_collab::{ContentKind, DocKey, LeaseRegistry, Regime, Ydoc};
use dohc_engine_domain::{CaptureIngest, ChangeActorKind, ChangeAttribution};
use dohc_engine_runtime::{ActorHandle, CancellationToken, WorkspaceSupervisor, YdocOpenState};
use dohc_engine_storage::{EngineStore, FaultPoint, NoFaults, StorageError};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::{path::Path, sync::Arc};

const WS: &str = "capture-recovery";
const FILE: &str = "note.txt";

fn input(text: &str, now_ms: i64) -> CaptureIngest {
    CaptureIngest {
        workspace_id: WS.into(),
        version_id: "main".into(),
        path: FILE.into(),
        text: text.into(),
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head: true,
    }
}
async fn capture(actor: &ActorHandle, text: &str) {
    actor
        .capture_ingest(
            input(text, 10),
            LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture");
}
async fn open(actor: &ActorHandle) -> YdocOpenState {
    actor
        .ydoc_open_state(
            WS.into(),
            1,
            true,
            None,
            "main".into(),
            FILE.into(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open")
}
async fn append(actor: &ActorHandle, key: &DocKey, bytes: Vec<u8>) {
    actor
        .ydoc_record_update(
            key.clone(),
            FILE.into(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            bytes,
            Some("writer".into()),
            Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Agent,
                on_behalf_of: Some("owner".into()),
                depth: 0,
                run: None,
                agent_run_id: None,
            }),
            None,
            false,
            None,
            None,
            2,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("append");
}
async fn dirty(actor: &ActorHandle) -> (YdocOpenState, Ydoc) {
    capture(actor, "base\n").await;
    let state = open(actor).await;
    let doc = Ydoc::wire();
    doc.apply(&state.initial_update).expect("initial state");
    append(actor, &state.key, doc.plaintext_insert(0, "human\n")).await;
    (state, doc)
}
fn inspect<T>(db: &Path, f: impl FnOnce(&mut EngineStore) -> T) -> T {
    f(&mut EngineStore::open(db, 30).expect("inspect"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crash_and_retry_commit_capture_and_recovery_together_once() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        dirty(&actor).await;
        assert!(
            actor
                .capture_ingest(
                    input("outside\n", 10),
                    LeaseRegistry::new(),
                    ScriptedFaults::crash_at(point),
                    CancellationToken::new()
                )
                .await
                .is_err()
        );
        supervisor.close(&db).unwrap();
        let actor = supervisor.open(&db, 15).unwrap().actor;
        capture(&actor, "outside\n").await;
        capture(&actor, "outside\n").await;
        assert_eq!(actor.capture_recoveries(WS.into()).await.unwrap().len(), 1);
        supervisor.close(&db).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_after_pruning_and_reenrollment_never_exports_private_typing() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    dirty(&actor).await;
    capture(&actor, "outside\n").await;
    let id = actor.capture_recoveries(WS.into()).await.unwrap()[0]
        .moment_id
        .clone();
    let state = open(&actor).await;
    actor
        .ydoc_close_session(
            state.key.clone(),
            20,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    supervisor.close(&db).unwrap();
    inspect(&db, |store| {
        store.write_with(&NoFaults,|tx| {
            let state_rows:i64=tx.query_row("SELECT (SELECT COUNT(*) FROM ydoc_updates)+(SELECT COUNT(*) FROM ydoc_snapshots)",[],|row|row.get(0)).map_err(StorageError::persist_public)?;
            assert_eq!(state_rows,0,"local-only close actually prunes the lineage");
            tx.execute("INSERT INTO sync_identity (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES (?1,'local','epoch','stream',1)",[WS]).map_err(StorageError::persist_public)?;
            Ok::<_,StorageError>(())
        }).unwrap();
        dohc_engine_sync::commit_relay_cursor(
            store,
            WS,
            &dohc_engine_sync::RelayCursor {
                cursor: 0,
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                bootstrap_complete: true,
                settlement_report_id: None,
                ordinary_pull: None,
            },
            &NoFaults,
            &LeaseRegistry::new(),
            20,
        )
        .unwrap();
        let exported:i64=store.read_with(|conn| conn.query_row("SELECT COUNT(*) FROM replication_log WHERE op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=?1",[id.clone()],|row| row.get(0))).unwrap();
        assert_eq!(exported, 0);
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_sync::journal_moment_append_in_tx(tx, WS, &id)
            })
            .unwrap();
        let private:i64=store.read_with(|conn| conn.query_row("SELECT COUNT(*) FROM replication_log WHERE payload_json LIKE '%human%' OR payload_json LIKE '%writer%'",[],|row|row.get(0))).unwrap();
        assert_eq!(private, 0);
    });
}

/// A save of the bytes the file already had sends no file change, so its edit
/// names none for another computer to wait for.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_a_save_that_sends_its_file_change_names_it() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    capture(&actor, "base\n").await;
    supervisor.close(&db).unwrap();
    inspect(&db, |store| {
        let object: String = store
            .read_with(|conn| {
                conn.query_row("SELECT object_id FROM snapshots", [], |row| row.get(0))
            })
            .unwrap();
        store.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO sync_identity (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES (?1,'local','epoch','stream',1)",[WS]).map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        }).unwrap();
        dohc_engine_sync::commit_relay_cursor(
            store,
            WS,
            &dohc_engine_sync::RelayCursor {
                cursor: 0,
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                bootstrap_complete: true,
                settlement_report_id: None,
                ordinary_pull: None,
            },
            &NoFaults,
            &LeaseRegistry::new(),
            20,
        )
        .unwrap();
        let key = DocKey::new(WS, "main", object).unwrap();
        let doc = Ydoc::wire();
        doc.plaintext_insert(0, "base\n");
        dohc_engine_collab::claim_base_at_relay(
            store,
            &key,
            ContentKind::Plaintext,
            &doc.encode_full_state(),
            &dohc_engine_collab::BaseRelayCoordinate::new("other", 0, 1).unwrap(),
            &NoFaults,
            20,
        )
        .unwrap();
        let typed = doc.plaintext_insert(0, "typed\n");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("UPDATE ydoc_docs SET path=?1", [FILE])
                    .map_err(StorageError::persist_public)?;
                dohc_engine_collab::record_update_in_tx(tx, &key, &typed, None, None, 21)
            })
            .unwrap();
    });
    let actor = supervisor.open(&db, 1).unwrap().actor;
    capture(&actor, "base\n").await;
    capture(&actor, "outside\n").await;
    supervisor.close(&db).unwrap();
    let edits: Vec<(Option<String>, bool)> = inspect(&db, |store| {
        store.read_with(|conn| {
            conn.prepare(
                "SELECT json_extract(e.payload_json,'$.momentId'), EXISTS(SELECT 1 FROM replication_log m \
                   WHERE m.op_kind='moment.append' AND m.origin_seq>e.origin_seq \
                     AND json_extract(m.payload_json,'$.momentId')=json_extract(e.payload_json,'$.momentId')) \
                 FROM replication_log e WHERE e.op_kind='ydoc.update' ORDER BY e.origin_seq",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()
        })
        .unwrap()
    });
    assert_eq!(edits.len(), 2, "{edits:?}");
    assert_eq!(edits[0], (None, false), "the file kept its bytes");
    assert!(edits[1].0.is_some() && edits[1].1, "{edits:?}");
}
