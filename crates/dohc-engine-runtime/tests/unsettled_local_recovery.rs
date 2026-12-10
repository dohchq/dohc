use dohc_engine_collab::{CloseOutcome, ContentKind, DocKey, LeaseRegistry, Ydoc};
use dohc_engine_domain::{ChangeActorKind, ChangeAttribution, WriteResult};
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, CaptureIngest, RuntimeError, WorkspaceSupervisor, YdocAppend,
    YdocOpenState,
};
use dohc_engine_storage::{EngineStore, FaultInjector, FaultPoint, NoFaults, hex_sha256};
use dohc_engine_sync::{SyncError, YdocRecoveryMaterialization};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::{path::PathBuf, sync::Arc};

const WS: &str = "unsettled-local-recovery";
const PATH: &str = "notes/note.md";
const BASE: &str = "Base paragraph.\n";
const HUMAN: &str = "Human continued typing in the open document.\n";
const OUTSIDE: &str = "Written outside dohc.\n";
const FOREIGN: &str = "Another program created this file.\n";
const SUMMARY: &str =
    "Recovered unsaved edits from notes/note.md after a later write changed the file.";

/// Fields drop in order: a failed assertion closes the actor, and with it the
/// database, before the scratch tree holding that database is removed.
struct Fixture {
    actor: ActorHandle,
    supervisor: WorkspaceSupervisor,
    db: PathBuf,
    scratch: ScratchDir,
}

impl Fixture {
    fn root(&self) -> &std::path::Path {
        self.scratch.path()
    }

    fn store(&self) -> EngineStore {
        EngineStore::open_read_only(&self.db).expect("read the engine store")
    }

    fn close(self) {
        self.supervisor.close(&self.db).expect("close actor");
    }
}

async fn fixture() -> Fixture {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("engine database path");
    std::fs::create_dir_all(scratch.path().join("notes")).expect("notes directory");
    std::fs::write(scratch.path().join(PATH), BASE).expect("base file");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    let fixture = Fixture {
        actor,
        supervisor,
        db,
        scratch,
    };
    capture(&fixture.actor, BASE, 1, false, Arc::new(NoFaults))
        .await
        .expect("capture the base file");
    fixture
}

/// A disk write reaching capture with no live lease on the file. The capture
/// sink claims a head another origin wrote only for a file it watched change;
/// the first sight of a file never claims (`capture_sink.rs`, `IngestReason`).
async fn capture(
    actor: &ActorHandle,
    text: &str,
    now_ms: i64,
    claim_foreign_head: bool,
    faults: Arc<dyn FaultInjector>,
) -> Result<WriteResult, RuntimeError> {
    actor
        .capture_ingest(
            ingest(PATH, text, now_ms, claim_foreign_head),
            LeaseRegistry::new(),
            faults,
            CancellationToken::new(),
        )
        .await
}

fn ingest(path: &str, text: &str, now_ms: i64, claim_foreign_head: bool) -> CaptureIngest {
    CaptureIngest {
        workspace_id: WS.into(),
        version_id: "main".into(),
        path: path.into(),
        text: text.into(),
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head,
    }
}

fn write_job(store: &EngineStore, path: &str) -> (String, String) {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT job_id, status FROM materialization_jobs \
                 WHERE workspace_id=?1 AND target_path=?2 AND operation='write' \
                 ORDER BY target_generation DESC LIMIT 1",
                [WS, path],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("read the write job")
}

async fn repair(
    actor: &ActorHandle,
    faults: Arc<dyn FaultInjector>,
) -> Result<Vec<YdocRecoveryMaterialization>, RuntimeError> {
    actor
        .repair_conflicted_ydoc_recoveries(WS.into(), faults, CancellationToken::new())
        .await
}

fn paths(recoveries: &[YdocRecoveryMaterialization]) -> Vec<&str> {
    recoveries
        .iter()
        .map(|recovery| recovery.path.as_str())
        .collect()
}

async fn place(fixture: &Fixture, job_id: &str, now_ms: i64) -> Result<(), RuntimeError> {
    fixture
        .actor
        .materialize_replay_selected_for_fence(
            fixture.root().to_path_buf(),
            WS.into(),
            Arc::new(()),
            vec![job_id.to_owned()],
            now_ms,
        )
        .await
}

fn second_name(first_path: &str) -> String {
    let (stem, _) = first_path
        .rsplit_once(").md")
        .expect("the copy ends with the recovery marker");
    format!("{stem} 2).md")
}

/// Another program creates a different file at the copy's chosen name after
/// the recovery commits and before the copy reaches disk. Returns the copy
/// and its pending write.
async fn recover_and_occupy(fixture: &Fixture) -> (Sibling, String) {
    let (opened, doc) = open_and_seed(&fixture.actor, 2).await;
    type_human(&fixture.actor, &opened, &doc, 3).await;
    std::fs::write(fixture.root().join(PATH), OUTSIDE).expect("outside write");
    capture(&fixture.actor, OUTSIDE, 4, true, Arc::new(NoFaults))
        .await
        .expect("capture the outside write");
    let store = fixture.store();
    let copy = assert_recovered_sibling(&store);
    let (job, status) = write_job(&store, &copy.path);
    assert_eq!(status, "pending");
    drop(store);
    std::fs::write(fixture.root().join(&copy.path), FOREIGN).expect("foreign file");
    (copy, job)
}

async fn refuse_placement(fixture: &Fixture, copy: &Sibling, job: &str) {
    let placed = place(fixture, job, 5).await;
    assert!(
        matches!(
            placed,
            Err(RuntimeError::ActiveVersionMaterializationIncomplete { failed_jobs: 1 })
        ),
        "the write is refused, not forced: {placed:?}"
    );
    assert_eq!(
        std::fs::read_to_string(fixture.root().join(&copy.path)).expect("occupant"),
        FOREIGN,
        "the other program's file stays"
    );
    let store = fixture.store();
    assert_eq!(write_job(&store, &copy.path).1, "conflict");
    drop(store);

    // Until capture records the occupant, the copy's name is still in question.
    let repaired = repair(&fixture.actor, Arc::new(NoFaults))
        .await
        .expect("repair before capture");
    assert!(repaired.is_empty(), "nothing moves yet: {repaired:?}");
}

async fn collide(fixture: &Fixture) -> (Sibling, String) {
    let (copy, job) = recover_and_occupy(fixture).await;
    refuse_placement(fixture, &copy, &job).await;
    fixture
        .actor
        .capture_ingest(
            ingest(&copy.path, FOREIGN, 6, true),
            LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture the occupant");
    (copy, job)
}

/// Open the captured file as a live plaintext document and record the seed
/// the way the RPC layer does: from the open's seed content, with no author.
async fn open_and_seed(actor: &ActorHandle, now_ms: i64) -> (YdocOpenState, Ydoc) {
    let opened = actor
        .ydoc_open_state(
            WS.into(),
            now_ms,
            true,
            None,
            "main".into(),
            PATH.into(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open the document");
    let doc = Ydoc::wire();
    doc.apply(&opened.initial_update)
        .expect("load the initial state");
    let seed = opened
        .seed_content
        .as_deref()
        .expect("the open seeds from the captured head");
    let seed_update = doc.plaintext_insert(0, seed);
    actor
        .ydoc_record_update(
            opened.key.clone(),
            PATH.into(),
            ContentKind::Plaintext,
            opened.regime,
            seed_update,
            None,
            None,
            opened.lineage_claim_id.clone(),
            false,
            opened.owner_seed_source.clone(),
            None,
            now_ms,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("record the seed");
    assert_eq!(doc.plaintext_string(), BASE);
    (opened, doc)
}

async fn type_human(
    actor: &ActorHandle,
    opened: &YdocOpenState,
    doc: &Ydoc,
    now_ms: i64,
) -> YdocAppend {
    let end = doc.plaintext_string().encode_utf16().count() as u32;
    let update = doc.plaintext_insert(end, HUMAN);
    actor
        .ydoc_record_update(
            opened.key.clone(),
            PATH.into(),
            ContentKind::Plaintext,
            opened.regime,
            update,
            Some("local-person".into()),
            Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Human,
                on_behalf_of: None,
                depth: 0,
                run: None,
                agent_run_id: None,
            }),
            opened.lineage_claim_id.clone(),
            false,
            None,
            None,
            now_ms,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("admit the typing")
}

#[derive(Debug)]
struct Sibling {
    path: String,
    text: String,
    origin: String,
    summary: Option<String>,
    correlation: Option<String>,
    author_json: Option<String>,
    job_pending: bool,
}

fn siblings(store: &EngineStore) -> Vec<Sibling> {
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT s.path, b.text, m.metadata_origin, m.metadata_summary, \
                        m.metadata_correlation_id, m.author_json, \
                        EXISTS(SELECT 1 FROM materialization_jobs j \
                                WHERE j.target_path=s.path AND j.status='pending') \
                 FROM snapshots s \
                 JOIN blobs b ON b.sha256=s.blob_sha256 \
                 JOIN moments m ON m.workspace_id=s.workspace_id \
                              AND m.moment_id=s.latest_moment_id \
                 WHERE s.workspace_id=?1 AND s.version_id='main' AND s.path<>?2 \
                 ORDER BY s.path",
            )?;
            let rows = statement.query_map([WS, PATH], |row| {
                Ok(Sibling {
                    path: row.get(0)?,
                    text: row.get(1)?,
                    origin: row.get(2)?,
                    summary: row.get(3)?,
                    correlation: row.get(4)?,
                    author_json: row.get(5)?,
                    job_pending: row.get(6)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>()
        })
        .expect("read the sibling heads")
}

fn head_text(store: &EngineStore, path: &str) -> String {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.workspace_id=?1 AND s.version_id='main' AND s.path=?2",
                [WS, path],
                |row| row.get::<_, String>(0),
            )
        })
        .expect("read the head")
}

fn last_settled_sha(store: &EngineStore, key: &DocKey) -> Option<String> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT last_settled_sha FROM ydoc_docs \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                [&key.workspace_id, &key.version_id, &key.object_id],
                |row| row.get::<_, Option<String>>(0),
            )
        })
        .expect("read the settle marker")
}

fn lineage_text(store: &EngineStore, key: &DocKey) -> String {
    dohc_engine_collab::load_persisted(store, key)
        .expect("load the lineage")
        .expect("the lineage is retained")
        .doc
        .plaintext_string()
}

fn assert_recovered_sibling(store: &EngineStore) -> Sibling {
    let mut found = siblings(store);
    assert_eq!(found.len(), 1, "exactly one sibling: {found:?}");
    let sibling = found.remove(0);
    assert!(
        sibling.path.starts_with("notes/note (recovered ") && sibling.path.ends_with(".md"),
        "the copy sits beside the document: {}",
        sibling.path
    );
    assert_eq!(sibling.text, format!("{BASE}{HUMAN}"));
    sibling
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsettled_typing_survives_a_local_write_as_a_recovered_sibling() {
    let fixture = fixture().await;
    let (opened, doc) = open_and_seed(&fixture.actor, 2).await;
    type_human(&fixture.actor, &opened, &doc, 3).await;

    std::fs::write(fixture.root().join(PATH), OUTSIDE).expect("outside write");
    capture(&fixture.actor, OUTSIDE, 4, true, Arc::new(NoFaults))
        .await
        .expect("capture the outside write");

    let store = fixture.store();
    let sibling = assert_recovered_sibling(&store);
    assert_eq!(
        sibling.origin, "ydoc",
        "the text came from the live document"
    );
    assert_eq!(sibling.summary.as_deref(), Some(SUMMARY));
    assert!(
        sibling
            .correlation
            .as_deref()
            .is_some_and(|correlation| correlation.starts_with("ydoc-local-recovery:v1:")),
        "local cause: {:?}",
        sibling.correlation
    );
    assert!(
        sibling
            .author_json
            .as_deref()
            .is_some_and(|authors| authors.contains("local-person")),
        "the person who typed keeps credit: {:?}",
        sibling.author_json
    );
    assert!(sibling.job_pending, "the copy waits for materialization");
    assert_eq!(
        head_text(&store, PATH),
        OUTSIDE,
        "the outside edit stays the file"
    );
    assert_eq!(
        last_settled_sha(&store, &opened.key).as_deref(),
        Some(hex_sha256(OUTSIDE.as_bytes()).as_str()),
        "the lineage converges on the written file"
    );
    drop(store);

    capture(&fixture.actor, OUTSIDE, 5, true, Arc::new(NoFaults))
        .await
        .expect("capture the same write again");
    assert_eq!(siblings(&fixture.store()).len(), 1);

    let closed = fixture
        .actor
        .ydoc_close_session(
            opened.key.clone(),
            6,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("close the session");
    assert!(
        matches!(closed.outcome, Some(CloseOutcome::Pruned { .. })),
        "a covered local lineage prunes: {:?}",
        closed.outcome
    );
    assert_recovered_sibling(&fixture.store());
    fixture.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_untouched_seed_creates_no_copy() {
    let fixture = fixture().await;
    let (opened, _doc) = open_and_seed(&fixture.actor, 2).await;
    std::fs::write(fixture.root().join(PATH), OUTSIDE).expect("outside write");
    capture(&fixture.actor, OUTSIDE, 3, true, Arc::new(NoFaults))
        .await
        .expect("capture the outside write");

    let store = fixture.store();
    assert!(
        siblings(&store).is_empty(),
        "the file already held the seed"
    );
    assert_eq!(head_text(&store, PATH), OUTSIDE);
    assert_eq!(
        last_settled_sha(&store, &opened.key).as_deref(),
        Some(hex_sha256(OUTSIDE.as_bytes()).as_str())
    );
    drop(store);
    fixture.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_crash_before_commit_keeps_the_typing_and_the_retry_recovers_once() {
    let fixture = fixture().await;
    let (opened, doc) = open_and_seed(&fixture.actor, 2).await;
    type_human(&fixture.actor, &opened, &doc, 3).await;
    std::fs::write(fixture.root().join(PATH), OUTSIDE).expect("outside write");

    let crashed = capture(
        &fixture.actor,
        OUTSIDE,
        4,
        true,
        ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist),
    )
    .await;
    assert!(
        matches!(crashed, Err(RuntimeError::OperationCrashed)),
        "the capture transaction rolls back: {crashed:?}"
    );
    let store = fixture.store();
    assert!(siblings(&store).is_empty(), "no half-written copy");
    assert_eq!(head_text(&store, PATH), BASE, "no half-captured file");
    assert_eq!(
        lineage_text(&store, &opened.key),
        format!("{BASE}{HUMAN}"),
        "the typing is still in the lineage"
    );
    assert_eq!(last_settled_sha(&store, &opened.key), None);
    drop(store);

    capture(&fixture.actor, OUTSIDE, 5, true, Arc::new(NoFaults))
        .await
        .expect("retry the capture");
    let store = fixture.store();
    assert_recovered_sibling(&store);
    assert_eq!(head_text(&store, PATH), OUTSIDE);
    drop(store);
    fixture.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_at_the_copy_name_moves_the_copy_to_the_next_free_name() {
    let fixture = fixture().await;
    let (first, first_job) = collide(&fixture).await;
    let second_path = second_name(&first.path);

    let repaired = repair(&fixture.actor, Arc::new(NoFaults))
        .await
        .expect("repair the collision");
    assert_eq!(paths(&repaired), vec![second_path.as_str()]);
    let store = fixture.store();
    let found = siblings(&store);
    assert_eq!(found.len(), 2, "the occupant and the moved copy: {found:?}");
    let occupant = found
        .iter()
        .find(|sibling| sibling.path == first.path)
        .expect("the occupant keeps its name");
    assert_eq!(occupant.text, FOREIGN);
    assert_eq!(occupant.origin, "capture");
    assert!(
        !occupant.job_pending,
        "no write is left aimed at the occupant"
    );
    let moved = found
        .iter()
        .find(|sibling| sibling.path == second_path)
        .expect("the copy takes the next free name");
    assert_eq!(moved.text, format!("{BASE}{HUMAN}"));
    assert_eq!(moved.origin, "ydoc");
    assert_eq!(moved.summary.as_deref(), Some(SUMMARY));
    assert_eq!(moved.correlation, first.correlation);
    assert_eq!(moved.author_json, first.author_json);
    assert!(
        moved.job_pending,
        "the moved copy waits for materialization"
    );
    let (second_job, second_status) = write_job(&store, &second_path);
    assert_eq!(repaired[0].materialization_job_id, second_job);
    assert_eq!(second_status, "pending");
    assert_eq!(
        write_job(&store, &first.path),
        (first_job, "cancelled".to_owned()),
        "the refused write is superseded by the moved copy"
    );
    drop(store);

    let again = repair(&fixture.actor, Arc::new(NoFaults))
        .await
        .expect("repair again");
    assert_eq!(paths(&again), vec![second_path.as_str()]);
    assert_eq!(siblings(&fixture.store()).len(), 2);

    place(&fixture, &second_job, 7)
        .await
        .expect("place the copy");
    assert_eq!(
        std::fs::read_to_string(fixture.root().join(&second_path)).expect("moved copy"),
        format!("{BASE}{HUMAN}")
    );
    assert_eq!(
        std::fs::read_to_string(fixture.root().join(&first.path)).expect("occupant"),
        FOREIGN
    );
    let placed = repair(&fixture.actor, Arc::new(NoFaults))
        .await
        .expect("repair after placement");
    assert!(placed.is_empty(), "{placed:?}");
    fixture.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_crash_after_the_move_commits_moves_the_copy_once() {
    let fixture = fixture().await;
    let (first, first_job) = collide(&fixture).await;
    let second_path = second_name(&first.path);

    let crashed = repair(
        &fixture.actor,
        ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck),
    )
    .await;
    assert!(
        matches!(crashed, Err(RuntimeError::Sync(SyncError::FaultCrash))),
        "the move commits and only its response is lost: {crashed:?}"
    );
    let repaired = repair(&fixture.actor, Arc::new(NoFaults))
        .await
        .expect("resume after the crash");
    assert_eq!(paths(&repaired), vec![second_path.as_str()]);
    let store = fixture.store();
    let found = siblings(&store);
    assert_eq!(found.len(), 2, "exactly one moved copy: {found:?}");
    assert!(
        found
            .iter()
            .any(|sibling| sibling.path == second_path && sibling.text == format!("{BASE}{HUMAN}"))
    );
    assert_eq!(
        write_job(&store, &first.path),
        (first_job, "cancelled".to_owned())
    );
    drop(store);
    fixture.close();
}
