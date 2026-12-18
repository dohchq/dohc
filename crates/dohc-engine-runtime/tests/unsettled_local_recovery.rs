use dohc_engine_collab::{CloseOutcome, ContentKind, DocKey, LeaseRegistry, Ydoc};
use dohc_engine_domain::{ChangeActorKind, ChangeAttribution, WriteResult};
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, CaptureIngest, RuntimeError, WorkspaceSupervisor, YdocAppend,
    YdocOpenState,
};
use dohc_engine_storage::{EngineStore, FaultInjector, FaultPoint, NoFaults, hex_sha256};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::{path::PathBuf, sync::Arc};

const WS: &str = "unsettled-local-recovery";
const PATH: &str = "notes/note.md";
const BASE: &str = "Base paragraph.\n";
const HUMAN: &str = "Human continued typing in the open document.\n";
const OUTSIDE: &str = "Written outside dohc.\n";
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
