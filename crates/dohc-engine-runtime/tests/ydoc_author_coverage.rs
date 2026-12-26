use crate::support::author::{append, open, settle};
use dohc_engine_collab::Ydoc;
use dohc_engine_runtime::WorkspaceSupervisor;
use dohc_engine_storage::{EngineStore, FaultPoint, NoFaults, StorageError};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use serde_json::Value;
use std::{path::Path, sync::Arc};

const WS: &str = "author-coverage";
const SESSION: &str = "coverage-session";

fn coverage(db: &Path) -> (i64, Option<i64>, String, Option<i64>) {
    let store = EngineStore::open(db, 4).expect("inspect store");
    store.read_with(|conn| conn.query_row(
        "SELECT head_update_seq,settled_update_seq,pending_authors_json,settle_prior_update_seq FROM ydoc_docs",
        [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))
        .map_err(StorageError::persist_public)).expect("coverage")
}

fn authors(db: &Path) -> Vec<Value> {
    let store = EngineStore::open(db, 4).expect("inspect store");
    store
        .read_with(|conn| {
            let mut stmt = conn
                .prepare("SELECT author_json FROM moments ORDER BY moment_order")
                .map_err(StorageError::persist_public)?;
            let rows = stmt
                .query_map([], |row| row.get::<_, Option<String>>(0))
                .map_err(StorageError::persist_public)?;
            rows.map(|row| {
                row.map(|raw| {
                    raw.map_or(Value::Null, |raw| {
                        serde_json::from_str(&raw).expect("author list")
                    })
                })
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(StorageError::persist_public)
        })
        .expect("moments")
}

fn ids(value: &Value) -> Vec<&str> {
    value
        .as_array()
        .expect("list")
        .iter()
        .map(|author| author["agentId"].as_str().expect("agent"))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settlement_crashes_restart_without_losing_or_repeating_authors() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
        FaultPoint::MaterializeAfterJobCommit,
        FaultPoint::MaterializeAfterTempWrite,
        FaultPoint::MaterializeAfterFlushBeforeRename,
        FaultPoint::MaterializeAfterRenameBeforeComplete,
    ] {
        let scratch = ScratchDir::new().expect("scratch");
        let db = engine_db_path(&scratch).expect("db");
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).expect("actor").actor;
        let state = open(&actor, WS).await;
        let doc = Ydoc::wire();
        append(
            &actor,
            &state.key,
            doc.plaintext_insert(0, "before crash"),
            "alice",
        )
        .await;
        let fault = ScriptedFaults::crash_at(point);
        assert!(
            settle(&actor, scratch.path(), &state, SESSION, fault)
                .await
                .is_err(),
            "{point:?}"
        );
        supervisor.close(&db).expect("stop actor");
        drop(actor);
        let actor = supervisor.open(&db, 5).expect("restart").actor;
        settle(&actor, scratch.path(), &state, SESSION, Arc::new(NoFaults))
            .await
            .expect("recover");
        assert_eq!(authors(&db).len(), 1, "{point:?}");
        assert_eq!(ids(&authors(&db)[0]), ["alice"], "{point:?}");
        assert_eq!(coverage(&db), (1, Some(1), "[]".into(), None));
        supervisor.close(&db).expect("stop actor");
    }
}
