use dohc_engine_domain::{CaptureIngest, CreateNamedVersion, VersionedTextStore};
use dohc_engine_runtime::{ActiveVersionSwitch, CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::{
    EngineStore, FaultPoint,
    capture_file_holds::{self, CaptureFileHold},
};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::sync::Arc;

const WS: &str = "ws-switch-holds";
const OUTSIDE: &str = "outside bytes the switch must preserve\n";

fn seed(store: &mut EngineStore, version: &str, path: &str, text: &str, now: i64) -> String {
    VersionedTextStore::new(store)
        .capture_ingest(
            &CaptureIngest {
                workspace_id: WS.into(),
                version_id: version.into(),
                path: path.into(),
                text: text.into(),
                metadata_origin: "capture".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: now,
                request_id: None,
                claim_foreign_head: false,
            },
            &NoFaults,
        )
        .unwrap()
        .snapshot
        .object_id
}

fn fixture(files: usize, holds: usize, target_path: &str) -> ScratchDir {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&engine_db_path(&scratch).unwrap(), 1).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    for i in 0..files {
        let path = format!("file-{i:04}.txt");
        let object = seed(&mut store, "main", &path, "main\n", 2);
        std::fs::write(
            scratch.path().join(&path),
            if i < holds { OUTSIDE } else { "main\n" },
        )
        .unwrap();
        if i < holds {
            store
                .write_with(&NoFaults, |tx| {
                    capture_file_holds::record_in(
                        tx,
                        &CaptureFileHold {
                            workspace_id: WS.into(),
                            source_version_id: "main".into(),
                            object_id: object,
                            path,
                            observed_sha256: dohc_engine_storage::hex_sha256(OUTSIDE.as_bytes()),
                            observed_size: OUTSIDE.len() as u64,
                            reason: capture_file_holds::NOT_REPRESENTABLE.into(),
                            observed_at_ms: 3,
                            attempt_count: 1,
                            retry_requested: false,
                        },
                    )
                })
                .unwrap();
        }
    }
    VersionedTextStore::new(&mut store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.into(),
                new_version_id: "target".into(),
                name: "Target".into(),
                from_version_id: "main".into(),
                now_ms: 4,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    // Use an empty target for deletes, or rewrite all target heads. The case
    // variant deliberately names the same Windows file through another alias.
    if target_path.is_empty() {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "DELETE FROM snapshots WHERE workspace_id=?1 AND version_id='target'",
                    [WS],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
                tx.execute(
                    "DELETE FROM path_aliases WHERE workspace_id=?1 AND version_id='target'",
                    [WS],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();
    } else {
        for i in 0..files {
            seed(
                &mut store,
                "target",
                &format!("file-{i:04}.txt"),
                "target\n",
                5,
            );
        }
        if target_path != "file-0000.txt" {
            store.write_with(&NoFaults, |tx| {
                tx.execute("UPDATE snapshots SET path=?1 WHERE workspace_id=?2 AND version_id='target' AND path='file-0000.txt'", [target_path, WS]).map_err(dohc_engine_storage::StorageError::persist_public)?;
                tx.execute("UPDATE path_aliases SET path=?1 WHERE workspace_id=?2 AND version_id='target' AND path='file-0000.txt'", [target_path, WS]).map_err(dohc_engine_storage::StorageError::persist_public)
            }).unwrap();
        }
    }
    scratch
}

fn switch(scratch: &ScratchDir, version: &str, now: i64) -> ActiveVersionSwitch {
    ActiveVersionSwitch {
        workspace_id: WS.into(),
        version_id: version.into(),
        root_dir: scratch.path().to_path_buf(),
        self_writes: Arc::new(()),
        now_ms: now,
    }
}

async fn preserves_hold(target_path: &str, crash: bool) {
    let scratch = fixture(2, 1, target_path);
    if target_path == "FILE-0000.TXT" && !scratch.path().join(target_path).exists() {
        return;
    }
    let database = engine_db_path(&scratch).unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&database, 6).unwrap().actor;
    let before = actor.capture_file_holds(WS.into()).await.unwrap();
    if crash {
        let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
        assert_eq!(
            actor
                .set_active_version(
                    switch(&scratch, "target", 7),
                    faults.clone(),
                    CancellationToken::new()
                )
                .await
                .unwrap()
                .complete(),
            None
        );
        assert!(faults.fired(), "switch must reach placement with a hold");
        assert_eq!(
            actor.active_version(WS.into()).await.unwrap().version_id,
            "target"
        );
        supervisor.close(&database).unwrap();
        let reopened = supervisor.open(&database, 8).unwrap().actor;
        reopened
            .materialize_replay_pending(scratch.path().to_path_buf(), WS.into(), 9)
            .await
            .unwrap();
        assert_eq!(
            reopened.capture_file_holds(WS.into()).await.unwrap(),
            before
        );
    } else {
        actor
            .set_active_version(
                switch(&scratch, "target", 7),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap()
            .complete()
            .expect("every file switched");
        assert_eq!(actor.capture_file_holds(WS.into()).await.unwrap(), before);
    }
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("file-0000.txt")).unwrap(),
        OUTSIDE
    );
    if target_path.is_empty() {
        assert!(!scratch.path().join("file-0001.txt").exists());
    } else {
        assert_eq!(
            std::fs::read_to_string(scratch.path().join("file-0001.txt")).unwrap(),
            "target\n"
        );
    }
    let actor = supervisor.open(&database, 10).unwrap().actor;
    actor
        .set_active_version(
            switch(&scratch, "main", 11),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .complete()
        .expect("every file switched");
    assert_eq!(actor.capture_file_holds(WS.into()).await.unwrap(), before);
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("file-0000.txt")).unwrap(),
        OUTSIDE
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("file-0001.txt")).unwrap(),
        "main\n"
    );
    supervisor.close(&database).unwrap();
}

#[tokio::test]
async fn switch_hold_restart_after_switch_commit() {
    preserves_hold("file-0000.txt", true).await;
}
