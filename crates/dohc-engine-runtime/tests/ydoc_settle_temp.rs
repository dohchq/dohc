use dohc_engine_collab::{ContentKind, Regime, Ydoc};
use dohc_engine_domain::DomainError;
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, RuntimeError, WorkspaceSupervisor, YdocOpenState,
    YdocSettleOutcome,
};
use dohc_engine_storage::held_outside_changes::{self, HeldOutsideChange};
use dohc_engine_storage::{
    EngineStore, FaultAction, FaultInjector, FaultPoint, NoFaults, StorageError, hex_sha256,
};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const WS: &str = "settle-temp";
const FILE: &str = "saved.txt";

async fn open_and_type(actor: &ActorHandle, text: &str) -> YdocOpenState {
    let state = actor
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
        .expect("open document");
    actor
        .ydoc_record_update(
            state.key.clone(),
            FILE.into(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            Ydoc::wire().plaintext_insert(0, text),
            None,
            None,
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
        .expect("admit edit");
    state
}

async fn settle(
    actor: &ActorHandle,
    root: &Path,
    state: &YdocOpenState,
    faults: Arc<dyn FaultInjector>,
) -> Result<YdocSettleOutcome, RuntimeError> {
    actor
        .ydoc_settle(
            root.into(),
            state.key.clone(),
            FILE.into(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            state.head_blob_sha256.clone(),
            "temp-session".into(),
            Arc::new(()),
            3,
            faults,
            CancellationToken::new(),
            None,
            None,
        )
        .await
}

type Temps = Vec<(String, Vec<u8>)>;

fn temps(root: &Path) -> Temps {
    std::fs::read_dir(root)
        .expect("root")
        .map(|entry| entry.expect("entry").path())
        .filter_map(|path| {
            let name = path.file_name()?.to_string_lossy().into_owned();
            name.starts_with(".dohc-write-")
                .then(|| (name, std::fs::read(&path).expect("temp")))
        })
        .collect()
}

struct AtJobStart {
    root: PathBuf,
    outside_edit: Option<&'static [u8]>,
    seen: Mutex<Option<Temps>>,
}

impl AtJobStart {
    fn new(root: &Path, outside_edit: Option<&'static [u8]>) -> Arc<Self> {
        Arc::new(Self {
            root: root.into(),
            outside_edit,
            seen: Mutex::new(None),
        })
    }

    fn seen(&self) -> Temps {
        self.seen.lock().unwrap().clone().expect("the job started")
    }
}

impl FaultInjector for AtJobStart {
    fn poll(&self, point: FaultPoint) -> FaultAction {
        let mut seen = self.seen.lock().unwrap();
        if point == FaultPoint::MaterializeAfterJobCommit && seen.is_none() {
            *seen = Some(temps(&self.root));
            if let Some(edit) = self.outside_edit {
                std::fs::write(self.root.join(FILE), edit).expect("outside edit");
            }
        }
        FaultAction::Continue
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_has_its_temp_written_before_its_job_starts() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("actor").actor;
    let state = open_and_type(&actor, "saved text").await;
    let faults = AtJobStart::new(scratch.path(), None);
    settle(&actor, scratch.path(), &state, faults.clone())
        .await
        .expect("settle");
    let seen = faults.seen();
    assert_eq!(seen.len(), 1, "one temp when the job starts: {seen:?}");
    assert_eq!(seen[0].1, b"saved text");
    assert_eq!(
        std::fs::read(scratch.path().join(FILE)).expect("file"),
        b"saved text"
    );
    assert!(temps(scratch.path()).is_empty());
    supervisor.close(&db).expect("stop actor");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_outside_edit_after_the_temp_is_written_is_kept() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("actor").actor;
    let state = open_and_type(&actor, "saved text").await;
    let faults = AtJobStart::new(scratch.path(), Some(b"typed outside"));
    let refused = settle(&actor, scratch.path(), &state, faults.clone())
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
    assert!(temps(scratch.path()).is_empty());
    supervisor.close(&db).expect("stop actor");
}

/// An outside save the owner draft took in is the file's text the next save
/// replaces, not a conflict with the note's last saved text (#4003).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_replaces_an_outside_save_the_note_took_in() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("actor").actor;
    let state = open_and_type(&actor, "saved text").await;
    settle(&actor, scratch.path(), &state, Arc::new(NoFaults))
        .await
        .expect("first save");
    supervisor.close(&db).expect("stop actor");
    let taken = hex_sha256(b"taken in");
    let mut store = EngineStore::open(&db, 1).expect("store");
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::text::insert(tx, &taken, 8, "taken in", true)
                .map_err(StorageError::persist_public)?;
            held_outside_changes::record_in(
                tx,
                &HeldOutsideChange {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    object_id: state.key.object_id.clone(),
                    path: FILE.into(),
                    observed_sha256: taken.clone(),
                    observed_size: 8,
                    first_observed_at_ms: 2,
                    observed_at_ms: 2,
                    taken_sha256: Some(taken.clone()),
                },
            )
        })
        .expect("hold");
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("actor").actor;
    let state = open_and_type(&actor, "typed ").await;
    std::fs::write(scratch.path().join(FILE), "taken in").expect("outside save");
    settle(&actor, scratch.path(), &state, Arc::new(NoFaults))
        .await
        .expect("the save replaces the taken bytes");
    let saved = std::fs::read_to_string(scratch.path().join(FILE)).expect("file");
    assert!(
        saved.len() == 16 && saved.contains("typed ") && saved.contains("saved text"),
        "{saved:?}"
    );
    let names: Vec<_> = std::fs::read_dir(scratch.path())
        .expect("root")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert!(
        !names
            .iter()
            .any(|name| name.to_string_lossy().contains("kept copy")),
        "{names:?}"
    );
    supervisor.close(&db).expect("stop actor");
    let store = EngineStore::open(&db, 1).expect("store");
    assert!(
        store
            .read_with(|conn| held_outside_changes::hold_in(conn, WS, FILE))
            .expect("hold")
            .is_none(),
        "the save ended the hold"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_that_stops_before_its_job_leaves_no_temp() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::MaterializeAfterJobCommit,
    ] {
        let scratch = ScratchDir::new().expect("scratch");
        let db = engine_db_path(&scratch).expect("db");
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).expect("actor").actor;
        let state = open_and_type(&actor, "saved text").await;
        let faults = ScriptedFaults::crash_at(point);
        settle(&actor, scratch.path(), &state, faults.clone())
            .await
            .expect_err("the save stops");
        assert!(faults.fired(), "{point:?}");
        assert!(temps(scratch.path()).is_empty(), "{point:?}");
        supervisor.close(&db).expect("stop actor");
    }
}
