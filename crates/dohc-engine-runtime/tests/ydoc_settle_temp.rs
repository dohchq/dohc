use crate::support::plaintext;
use dohc_engine_collab::Ydoc;
use dohc_engine_domain::DomainError;
use dohc_engine_runtime::{RuntimeError, WorkspaceSupervisor};
use dohc_engine_storage::{FaultAction, FaultInjector, FaultPoint};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

const WS: &str = "settle-temp";
const FILE: &str = "saved.txt";

struct AtJobStart {
    root: PathBuf,
    fired: AtomicBool,
}

impl FaultInjector for AtJobStart {
    fn poll(&self, point: FaultPoint) -> FaultAction {
        if point == FaultPoint::MaterializeAfterJobCommit
            && !self.fired.swap(true, Ordering::Relaxed)
        {
            std::fs::write(self.root.join(FILE), b"typed outside").expect("outside edit");
        }
        FaultAction::Continue
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_outside_edit_after_the_temp_is_written_is_kept() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("actor").actor;
    let state = plaintext::open(&actor, WS, FILE, 1).await;
    let update = Ydoc::wire().plaintext_insert(0, "saved text");
    plaintext::record(&actor, FILE, &state.key, update, 2, false).await;
    let faults = Arc::new(AtJobStart {
        root: scratch.path().into(),
        fired: AtomicBool::new(false),
    });
    let refused = plaintext::settle_with_faults(
        &actor,
        scratch.path(),
        &state,
        FILE,
        "temp-session",
        3,
        faults.clone(),
    )
    .await
    .expect_err("the outside edit wins");
    assert!(
        matches!(
            refused,
            RuntimeError::Domain(DomainError::ConflictStaleTarget)
        ),
        "{refused:?}"
    );
    assert_eq!(
        std::fs::read(scratch.path().join(FILE)).expect("file"),
        b"typed outside"
    );
    assert!(faults.fired.load(Ordering::Relaxed));
    for entry in std::fs::read_dir(scratch.path()).expect("workspace files") {
        let name = entry.expect("entry").file_name();
        assert!(
            !name.to_string_lossy().starts_with(".dohc-write-"),
            "unexpected temporary file: {name:?}"
        );
    }
    supervisor.close(&db).expect("stop actor");
}
