use crate::support::capture::seed_switch_file;
use dohc_engine_domain::{CreateNamedVersion, VersionedTextStore};
use dohc_engine_runtime::{ActiveVersionSwitch, CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::{
    EngineStore, FaultPoint,
    capture_file_holds::{self, CaptureFileHold},
};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::sync::Arc;

const WS: &str = "ws-switch-holds";
const HELD: &str = "file-0000.txt";
const FREE: &str = "file-0001.txt";
const OUTSIDE: &str = "outside bytes the switch must preserve\n";

fn fixture() -> ScratchDir {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&engine_db_path(&scratch).unwrap(), 1).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    for path in [HELD, FREE] {
        let object = seed_switch_file(&mut store, WS, "main", path, "main\n", 2);
        std::fs::write(
            scratch.path().join(path),
            if path == HELD { OUTSIDE } else { "main\n" },
        )
        .unwrap();
        if path == HELD {
            store
                .write_with(&NoFaults, |tx| {
                    capture_file_holds::record_in(
                        tx,
                        &CaptureFileHold {
                            workspace_id: WS.into(),
                            source_version_id: "main".into(),
                            object_id: object,
                            path: path.into(),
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
    for path in [HELD, FREE] {
        seed_switch_file(&mut store, WS, "target", path, "target\n", 5);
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

#[tokio::test]
async fn switch_hold_restart_after_switch_commit() {
    let scratch = fixture();
    let database = engine_db_path(&scratch).unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&database, 6).unwrap().actor;
    let before = actor.capture_file_holds(WS.into()).await.unwrap();
    assert_eq!(before.len(), 1);
    {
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
    }
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(HELD)).unwrap(),
        OUTSIDE
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(FREE)).unwrap(),
        "target\n"
    );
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
        std::fs::read_to_string(scratch.path().join(HELD)).unwrap(),
        OUTSIDE
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(FREE)).unwrap(),
        "main\n"
    );
    supervisor.close(&database).unwrap();
}
