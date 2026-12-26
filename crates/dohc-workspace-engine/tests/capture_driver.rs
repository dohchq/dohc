use crate::common;

use common::*;
use dohc_engine_protocol::{
    ErrorCode, Retryability,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{
    CAPTURE_INITIAL_SETTLED_EVENT, CaptureApplyProbe, EARLY_IMPORT_MIN_ADDED_FILES,
    EngineEventNotice, EngineService, root_binding::write_root_binding,
};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

const WORKSPACE_ID: &str = "ws-capture-driver";
/// Generous: watcher settle + the 500ms drive interval + scan/hash time.
const WAIT: Duration = Duration::from_secs(20);

async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    id: u64,
) -> WorkspaceHandle {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            id,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": WORKSPACE_ID,
            }),
        ),
    )
    .await
    .expect("workspace open");
    serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle")
}

async fn wait_until_capture_ready(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    mut id: u64,
) {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let status = call_with_busy_retry(
            transport,
            RequestContext::unbounded(),
            request(id, "watcher.status", Some(handle.clone()), json!({})),
        )
        .await
        .expect("watcher.status");
        id += 1;
        if status.result["phase"] == json!("ready") {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture never became ready: {}",
            status.result
        );
        tokio::task::yield_now().await;
    }
}

async fn read_text(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    path: &str,
) -> Option<String> {
    let response = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            id,
            "versionedText.read",
            Some(handle.clone()),
            json!({ "versionId": "main", "path": path }),
        ),
    )
    .await;
    // Before the first capture lands, the main version does not exist yet and
    // the read errors — that is simply "not captured yet" for the poll.
    let Ok(response) = response else {
        return None;
    };
    if response.result.is_null() {
        None
    } else {
        response.result["text"].as_str().map(str::to_owned)
    }
}

/// Poll until a successful read matches `expected`. Retirement requires a
/// null result; an RPC failure cannot prove that a head is absent.
async fn wait_for_text(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    path: &str,
    expected: Option<&str>,
) {
    let deadline = tokio::time::Instant::now() + WAIT;
    let mut id = 10_000;
    loop {
        id += 1;
        let current = call_with_busy_retry(
            transport,
            RequestContext::unbounded(),
            request(
                id,
                "versionedText.read",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": path }),
            ),
        )
        .await;
        let matches = current.as_ref().is_ok_and(|response| match expected {
            Some(text) => response.result["text"].as_str() == Some(text),
            None => response.result.is_null(),
        });
        if matches {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {path} to become {expected:?}; last saw {current:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn wait_for_initial_settled_event(
    events: &mut tokio::sync::mpsc::Receiver<EngineEventNotice>,
) {
    tokio::time::timeout(WAIT, async {
        loop {
            let notice = events.recv().await.expect("event channel stays open");
            if notice.name == CAPTURE_INITIAL_SETTLED_EVENT {
                assert_eq!(notice.payload, json!({ "workspaceId": WORKSPACE_ID }));
                return;
            }
        }
    })
    .await
    .expect("initial capture must announce its phase transition");
}

fn assert_no_initial_settled_event(events: &mut tokio::sync::mpsc::Receiver<EngineEventNotice>) {
    while let Ok(notice) = events.try_recv() {
        assert_ne!(notice.name, CAPTURE_INITIAL_SETTLED_EVENT);
    }
}

fn moment_metadata(db: &Path, path: &str) -> (Option<String>, Option<String>) {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT metadata_summary, metadata_correlation_id FROM moments \
                 WHERE workspace_id = ?1 AND path = ?2 ORDER BY moment_order DESC LIMIT 1",
                [WORKSPACE_ID, path],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("moment metadata")
}

async fn close_workspace(
    transport: &InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    id: u64,
) {
    transport
        .call(
            RequestContext::unbounded(),
            request(id, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_home_that_recorded_a_change_can_be_moved_once_it_closes() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_file(scratch.path(), "note.md", b"first");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_until_capture_ready(&transport, &handle, 2).await;
    write_file(scratch.path(), "note.md", b"second");
    wait_for_text(&transport, &handle, "note.md", Some("second")).await;
    close_workspace(&transport, handle, 9_000).await;
    dohc_engine_testkit::assert_store_let_go(
        scratch.path(),
        &scratch.path().join(".dohc/engine/engine.db"),
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn policy_narrowed_while_closed_retires_on_reopen() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_file(scratch.path(), "private/journal.md", b"personal");

    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_for_text(&transport, &handle, "private/journal.md", Some("personal")).await;
    transport
        .call(
            RequestContext::unbounded(),
            request(2, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close");

    // files.toml narrowed while the daemon was down: the policy-aware seed
    // must re-offer the unchanged path so the sink retires it on reopen.
    write_file(
        scratch.path(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"private/**\"\ntracked = false\n",
    );

    let handle = open_workspace(&transport, &scratch, 3).await;
    wait_for_text(&transport, &handle, "private/journal.md", None).await;
    transport
        .call(
            RequestContext::unbounded(),
            request(9_000, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn foreign_origin_secret_tip_is_never_claimed_or_retired_by_capture() {
    use dohc_engine_crypto::create_key_file;
    use dohc_engine_domain::{
        NoFaults, SecretDiskIntent, SecretFileStore, SecretWrite, VersionedTextStore,
    };

    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_file(scratch.path(), "witness.md", b"anchor");

    // Establish the workspace first (open binds the store to the root),
    // then inject the foreign tip — the realistic sequence for an
    // API/replication write into a live workspace.
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_for_text(&transport, &handle, "witness.md", Some("anchor")).await;
    transport
        .call(
            RequestContext::unbounded(),
            request(2, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close before seeding");

    let db_path = scratch.path().join(".dohc/engine/engine.db");
    let key = create_key_file(&scratch.path().join(".dohc/engine")).expect("mint key");
    {
        let mut store = EngineStore::open(&db_path, 1).expect("open store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WORKSPACE_ID, "main", 1, &NoFaults)
            .expect("main version");
        SecretFileStore::new(&mut store, &key)
            .write_secret_file(
                &SecretWrite {
                    workspace_id: WORKSPACE_ID.to_owned(),
                    version_id: "main".to_owned(),
                    path: ".env".to_owned(),
                    text: "TOKEN=written-by-api".to_owned(),
                    moment_id: "api-secret-moment".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 5,
                },
                SecretDiskIntent::Materialize {
                    check: &|_, _, _, _| Ok(Some(dohc_engine_storage::Preimage::Absent)),
                },
                &NoFaults,
            )
            .expect("foreign secret write");
        store
            .mark_materialization_complete("secret-mat_api-secret-moment", 5)
            .expect("settle projection");
    }
    // Disk carries different bytes: a claim would show up as a changed tip.
    write_file(scratch.path(), ".env", b"TOKEN=from-disk");

    let handle = open_workspace(&transport, &scratch, 3).await;
    // Liveness proof: capture ran full cycles before we assert what it did.
    write_file(scratch.path(), "witness.md", b"second cycle");
    wait_for_text(&transport, &handle, "witness.md", Some("second cycle")).await;

    // And the destructive direction: delete the plaintext from disk, which
    // would drive a retire for a capture-owned tip.
    std::fs::remove_file(scratch.path().join(".env")).expect("delete .env");
    write_file(scratch.path(), "witness.md", b"third cycle");
    wait_for_text(&transport, &handle, "witness.md", Some("third cycle")).await;

    transport
        .call(
            RequestContext::unbounded(),
            request(9_000, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close");

    let mut store = EngineStore::open(&db_path, 100).expect("reopen");
    let (origin, moment_id): (String, String) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT m.metadata_origin, f.latest_moment_id FROM secret_files f \
                 JOIN secret_moments m ON m.workspace_id = f.workspace_id \
                   AND m.moment_id = f.latest_moment_id \
                 WHERE f.path = '.env'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("the foreign tip must still exist");
    assert_eq!(origin, "api", "capture must not claim a foreign secret tip");
    assert_eq!(
        moment_id, "api-secret-moment",
        "the foreign tip must be untouched, not superseded"
    );
    let plaintext = SecretFileStore::new(&mut store, &key)
        .materialize_secret_file(WORKSPACE_ID, "main", ".env")
        .expect("materialize")
        .expect("tip present");
    assert_eq!(
        plaintext.into_utf8().expect("utf8"),
        "TOKEN=written-by-api",
        "the foreign writer's plaintext must survive disk bytes AND a disk delete"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fresh_import_opens_early_fences_partial_reads_and_preserves_foreign_heads() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_file(scratch.path(), "same.md", b"same bytes");
    write_file(scratch.path(), "different.md", b"disk bytes");
    write_file(scratch.path(), ".env", b"TOKEN=baseline");
    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  title:\n    type: text\n",
    );
    for index in 2..EARLY_IMPORT_MIN_ADDED_FILES {
        write_file(scratch.path(), &format!("bulk/seed-{index:04}.md"), b"seed");
    }

    let probe = CaptureApplyProbe::default();
    probe.pause_next_apply();
    let service = Arc::new(EngineService::with_capture_apply_probe_for_harness(
        probe.clone(),
    ));
    let mut events = service.events().subscribe();
    let transport = InProcessTransport::new(service);
    let handle = tokio::time::timeout(WAIT, open_workspace(&transport, &scratch, 1))
        .await
        .expect("fresh open must not wait for the paused import");
    tokio::time::timeout(WAIT, probe.wait_until_paused())
        .await
        .expect("initial apply must reach the pause seam");

    let status = transport
        .call(
            RequestContext::unbounded(),
            request(2, "watcher.status", Some(handle.clone()), json!({})),
        )
        .await
        .expect("watcher.status");
    assert_eq!(status.result["phase"], json!("importing"));
    assert_no_initial_settled_event(&mut events);

    let flush = transport
        .call(
            RequestContext::unbounded(),
            request(3, "capture.flush", Some(handle.clone()), json!({})),
        )
        .await
        .expect("capture.flush answers while importing");
    assert_eq!(flush.result["settled"], json!(false));

    let main = transport
        .call(
            RequestContext::unbounded(),
            request(4, "versions.ensureMain", Some(handle.clone()), json!({})),
        )
        .await
        .expect("idempotent main bootstrap stays available while importing");
    assert_eq!(main.result["id"], json!("main"));
    assert_eq!(main.result["kind"], json!("main"));
    let active = transport
        .call(
            RequestContext::unbounded(),
            request(58, "versions.active", Some(handle.clone()), json!({})),
        )
        .await
        .expect("a document open reads the active version while importing");
    assert_eq!(active.result["id"], json!("main"));
    let versions = transport
        .call(
            RequestContext::unbounded(),
            request(
                59,
                "versions.list",
                Some(handle.clone()),
                json!({ "includeArchived": true }),
            ),
        )
        .await
        .expect("the app names the open version before it shows a home that is importing");
    let listed = versions.result["versions"].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["versionId"], json!("main"));
    assert_eq!(listed[0]["name"], json!("Main"));

    for (id, method) in [
        (5, "history.page"),
        (6, "search.queryPage"),
        (7, "versions.createNamed"),
        (60, "versions.setActive"),
        (61, "versions.setArchived"),
        (50, "collections.list"),
        (51, "collections.get"),
        (52, "collections.query"),
        (53, "collections.getRecord"),
        (54, "collections.listPendingAdoptions"),
    ] {
        let error = transport
            .call(
                RequestContext::unbounded(),
                request(id, method, Some(handle.clone()), json!({})),
            )
            .await
            .expect_err("partial baseline read must be fenced");
        assert_eq!(error.code, ErrorCode::Overloaded, "{method}");
        assert_eq!(error.message, "Workspace is still updating. Try again.");
    }

    let secret_delete = transport
        .call(
            RequestContext::unbounded(),
            request(
                55,
                "secrets.delete",
                Some(handle.clone()),
                json!({
                    "workspaceId": WORKSPACE_ID,
                    "versionId": "main",
                    "path": ".env",
                    "origin": "api",
                    "momentId": "secret-delete-during-import"
                }),
            ),
        )
        .await
        .expect_err("a secret delete must not race the pending baseline");
    assert_eq!(secret_delete.code, ErrorCode::Overloaded);
    assert_eq!(
        secret_delete.message,
        "Workspace is still updating. Try again."
    );

    let secret_materialize = transport
        .call(
            RequestContext::unbounded(),
            request(
                56,
                "secrets.materialize",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": ".env" }),
            ),
        )
        .await
        .expect_err("secret materialization must not read a partial baseline");
    assert_eq!(secret_materialize.code, ErrorCode::Overloaded);
    assert_eq!(
        secret_materialize.message,
        "Workspace is still updating. Try again."
    );

    let secret_write = transport
        .call(
            RequestContext::unbounded(),
            request(
                57,
                "secrets.write",
                Some(handle.clone()),
                json!({
                    "workspaceId": WORKSPACE_ID,
                    "versionId": "main",
                    "path": ".env",
                    "text": "TOKEN=rpc",
                    "origin": "api",
                    "momentId": "secret-write-during-import"
                }),
            ),
        )
        .await
        .expect("a secret write may establish a foreign head during import");
    assert_eq!(secret_write.result["changed"], json!(true));
    assert_eq!(
        secret_write.result["moment"]["id"],
        json!("secret-write-during-import")
    );

    let existing_ydoc = transport
        .call(
            RequestContext::unbounded(),
            request(
                8,
                "ydoc.open",
                Some(handle.clone()),
                json!({
                    "versionId": "main",
                    "path": "same.md",
                    "contentKind": "plaintext"
                }),
            ),
        )
        .await
        .expect_err("a scanned artifact must not mint an absent lease");
    assert_eq!(existing_ydoc.code, ErrorCode::Overloaded);
    assert_eq!(existing_ydoc.retry, Retryability::AfterBackoff);

    let absent_ydoc = transport
        .call(
            RequestContext::unbounded(),
            request(
                9,
                "ydoc.open",
                Some(handle.clone()),
                json!({
                    "versionId": "main",
                    "path": "new-live.md",
                    "contentKind": "plaintext"
                }),
            ),
        )
        .await
        .expect("a proven absent path stays available");
    assert_eq!(absent_ydoc.result["head"], json!("absent"));

    for (id, path, text, object, moment) in [
        (10, "same.md", "same bytes", "rpc-same", "moment-same"),
        (
            11,
            "different.md",
            "rpc bytes",
            "rpc-different",
            "moment-different",
        ),
    ] {
        transport
            .call(
                RequestContext::unbounded(),
                request(
                    id,
                    "versionedText.write",
                    Some(handle.clone()),
                    json!({
                        "versionId": "main",
                        "objectId": object,
                        "path": path,
                        "text": text,
                        "momentId": moment,
                        "origin": "api"
                    }),
                ),
            )
            .await
            .expect("first RPC write while importing");
    }

    assert_no_initial_settled_event(&mut events);
    probe.release();
    wait_for_initial_settled_event(&mut events).await;
    let status = transport
        .call(
            RequestContext::unbounded(),
            request(19, "watcher.status", Some(handle.clone()), json!({})),
        )
        .await
        .expect("capture status is readable after settlement");
    assert_eq!(status.result["phase"], json!("ready"));
    transport
        .call(
            RequestContext::unbounded(),
            request(20, "versions.active", Some(handle.clone()), json!({})),
        )
        .await
        .expect("the advisory event follows the read admission transition");
    assert_eq!(
        read_text(&transport, &handle, 30, "same.md")
            .await
            .as_deref(),
        Some("same bytes")
    );
    assert_eq!(
        read_text(&transport, &handle, 31, "different.md")
            .await
            .as_deref(),
        Some("rpc bytes"),
        "a later Added capture must not claim or overwrite a foreign head"
    );
    let collections = transport
        .call(
            RequestContext::unbounded(),
            request(32, "collections.list", Some(handle.clone()), json!({})),
        )
        .await
        .expect("collections become readable after the import");
    assert_eq!(collections.result["collections"][0]["path"], json!("tasks"));

    let captured_secrets = transport
        .call(
            RequestContext::unbounded(),
            request(
                34,
                "secrets.list",
                Some(handle.clone()),
                json!({ "versionId": "main" }),
            ),
        )
        .await
        .expect("baseline secret becomes readable after the import");
    assert_eq!(captured_secrets.result["secrets"][0]["path"], json!(".env"));
    assert_eq!(
        captured_secrets.result["secrets"][0]["latestMomentId"],
        json!("secret-write-during-import"),
        "the baseline capture must not overwrite the RPC head"
    );

    let materialized_secret = transport
        .call(
            RequestContext::unbounded(),
            request(
                33,
                "secrets.materialize",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": ".env" }),
            ),
        )
        .await
        .expect("the authoritative secret materializes after the import");
    assert_eq!(materialized_secret.result["text"], json!("TOKEN=rpc"));

    let deleted = transport
        .call(
            RequestContext::unbounded(),
            request(
                35,
                "secrets.delete",
                Some(handle.clone()),
                json!({
                    "workspaceId": WORKSPACE_ID,
                    "versionId": "main",
                    "path": ".env",
                    "origin": "api",
                    "momentId": "secret-delete-after-import"
                }),
            ),
        )
        .await
        .expect("secret delete succeeds after the import");
    assert_eq!(
        deleted.result["moment"]["id"],
        json!("secret-delete-after-import")
    );
    let secrets_after_delete = transport
        .call(
            RequestContext::unbounded(),
            request(
                36,
                "secrets.list",
                Some(handle.clone()),
                json!({ "versionId": "main" }),
            ),
        )
        .await
        .expect("secrets remain readable after deletion");
    assert_eq!(secrets_after_delete.result["secrets"], json!([]));

    transport
        .call(
            RequestContext::unbounded(),
            request(37, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close");
}

const FIRST_IMPORT_SUMMARY: &str = "Added existing files";

type BulkMoment = (String, Option<String>, Option<String>);

fn bulk_moments(db: &Path) -> Vec<BulkMoment> {
    let store = EngineStore::open(db, 100).expect("reopen store");
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT path, metadata_summary, metadata_correlation_id FROM moments \
                 WHERE workspace_id = ?1 AND path LIKE 'bulk/%' ORDER BY moment_order",
            )?;
            let rows = statement.query_map([WORKSPACE_ID], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .expect("bulk moments")
}

fn single_import_id(moments: &[BulkMoment]) -> String {
    let ids: std::collections::BTreeSet<_> = moments
        .iter()
        .map(|(path, summary, id)| {
            assert_eq!(
                summary.as_deref(),
                Some(FIRST_IMPORT_SUMMARY),
                "{path} left the first import"
            );
            id.clone().expect("import moments carry a correlation id")
        })
        .collect();
    assert_eq!(
        ids.len(),
        1,
        "one first import, one correlation id: {ids:?}"
    );
    ids.into_iter().next().expect("one id")
}

async fn open_paused_import(
    scratch: &ScratchDir,
    probe: &CaptureApplyProbe,
) -> (
    Arc<InProcessTransport<EngineService>>,
    WorkspaceHandle,
    tokio::sync::mpsc::Receiver<EngineEventNotice>,
) {
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    for index in 0..EARLY_IMPORT_MIN_ADDED_FILES {
        write_file(scratch.path(), &format!("bulk/seed-{index:04}.md"), b"seed");
    }
    probe.pause_after_next_import_commit();
    let service = Arc::new(EngineService::with_capture_apply_probe_for_harness(
        probe.clone(),
    ));
    let events = service.events().subscribe();
    let transport = Arc::new(InProcessTransport::new(service));
    let handle = tokio::time::timeout(WAIT, open_workspace(&transport, scratch, 1))
        .await
        .expect("a fresh open must not wait for its import");
    tokio::time::timeout(WAIT, probe.wait_until_import_commit_paused())
        .await
        .expect("the first import unit commits");
    (transport, handle, events)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reopen_finishes_an_interrupted_first_import_under_its_id() {
    let scratch = ScratchDir::new().expect("scratch");
    let probe = CaptureApplyProbe::default();
    let (transport, handle, _events) = open_paused_import(&scratch, &probe).await;

    // Quit after the first committed unit: close cancels the import, then
    // waits for its worker.
    let closing = tokio::spawn({
        let transport = Arc::clone(&transport);
        async move { close_workspace(&transport, handle, 2).await }
    });
    tokio::time::timeout(WAIT, probe.wait_until_close_gate_waiting())
        .await
        .expect("close waits for the paused import");
    probe.release_import_commit();
    tokio::time::timeout(WAIT, closing)
        .await
        .expect("close ends the import")
        .expect("close task");

    let db = scratch.path().join(".dohc/engine/engine.db");
    let prefix = bulk_moments(&db);
    assert!(
        !prefix.is_empty() && prefix.len() < EARLY_IMPORT_MIN_ADDED_FILES,
        "close must leave the import unfinished; it recorded {} files",
        prefix.len()
    );
    let import_id = single_import_id(&prefix);

    let reopened = open_workspace(&transport, &scratch, 3).await;
    wait_until_capture_ready(&transport, &reopened, 4).await;
    write_file(scratch.path(), "live.md", b"after the import");
    wait_for_text(&transport, &reopened, "live.md", Some("after the import")).await;
    close_workspace(&transport, reopened, 9_100).await;

    let moments = bulk_moments(&db);
    assert_eq!(moments.len(), EARLY_IMPORT_MIN_ADDED_FILES);
    assert_eq!(single_import_id(&moments), import_id);
    assert_eq!(
        moment_metadata(&db, "live.md"),
        (None, None),
        "the reopen finished the import, so a new file is a live change"
    );

    write_file(scratch.path(), "closed.md", b"added while closed");
    let reopened = open_workspace(&transport, &scratch, 9_200).await;
    wait_for_text(
        &transport,
        &reopened,
        "closed.md",
        Some("added while closed"),
    )
    .await;
    close_workspace(&transport, reopened, 9_300).await;
    let (summary, _) = moment_metadata(&db, "closed.md");
    assert_eq!(summary.as_deref(), Some("Changed while dohc was closed"));
}

/// While the first import runs, a reference answers for one file named by its
/// path, from that file's own record. Everything else keeps waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_named_by_its_path_gets_a_reference_while_the_import_runs() {
    let scratch = ScratchDir::new().expect("scratch");
    write_file(
        scratch.path(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"private/**\"\ntracked = false\n",
    );
    write_file(scratch.path(), "private/plan.md", b"left out by a rule");
    write_file(scratch.path(), "node_modules/app/index.html", b"left out");
    write_file(scratch.path(), ".env", b"TOKEN=protected");
    write_file(scratch.path(), "film.mp4", b"");
    std::fs::File::options()
        .write(true)
        .open(scratch.path().join("film.mp4"))
        .and_then(|film| film.set_len(dohc_engine_files::MAX_CAPTURE_BINARY_BYTES + 1))
        .expect("a file too large for History");
    let elsewhere = ScratchDir::new().expect("a folder elsewhere");
    write_file(elsewhere.path(), "plan.md", b"outside the workspace");
    link_folder(&scratch.path().join("linked"), elsewhere.path());
    let probe = CaptureApplyProbe::default();
    let (transport, handle, mut events) = open_paused_import(&scratch, &probe).await;
    let make = async |id: u64, target: serde_json::Value| {
        transport
            .call(
                RequestContext::unbounded(),
                request(
                    id,
                    "workReferences.make",
                    Some(handle.clone()),
                    json!({ "target": target }),
                ),
            )
            .await
            .map(|answer| answer.result)
    };

    // The file waits for its own record, then answers while the rest imports,
    // however its path is written.
    let last = format!("bulk/seed-{:04}.md", EARLY_IMPORT_MIN_ADDED_FILES - 1);
    let vanished = format!("bulk/seed-{:04}.md", EARLY_IMPORT_MIN_ADDED_FILES - 2);
    let file = json!({ "kind": "file", "path": last });
    let written_otherwise = json!({ "kind": "file", "path": format!("./{last}") });
    for (id, target) in [(100, written_otherwise.clone()), (101, written_otherwise)] {
        let waits = make(id, target).await.expect_err("the file has no record");
        assert_eq!(waits.code, ErrorCode::Overloaded);
        assert_eq!(waits.retry, Retryability::AfterBackoff);
    }
    // What someone saves while it waits is what gets recorded.
    write_file(scratch.path(), &last, b"saved while it waited");
    probe.pause_after_next_import_commit();
    probe.release_import_commit();
    tokio::time::timeout(WAIT, probe.wait_until_import_commit_paused())
        .await
        .expect("the named file is the next unit");
    let made = make(102, file.clone()).await.expect("the file is recorded");
    assert_eq!(made["created"], json!(true));
    let again = make(103, file.clone()).await.expect("the same file again");
    assert_eq!(again["reference"], made["reference"]);
    assert_eq!(again["created"], json!(false));

    // A file dohc just wrote has a record too, before the import reads it.
    call(
        &transport,
        &handle,
        104,
        "versionedText.write",
        json!({
            "versionId": "main", "objectId": "new-note", "path": "New note.md",
            "text": "typed", "momentId": "new-note", "origin": "api",
        }),
    )
    .await;
    make(105, json!({ "kind": "file", "path": "New note.md" }))
        .await
        .expect("a file dohc wrote is recorded at once");

    // Nothing will record these, so nobody waits for them.
    let waits = make(110, json!({ "kind": "file", "path": vanished })).await;
    assert_eq!(waits.expect_err("not recorded").code, ErrorCode::Overloaded);
    std::fs::remove_file(scratch.path().join(&vanished)).expect("the file goes away");
    for (id, path) in [
        (111, vanished.as_str()),
        (112, "missing.md"),
        (113, "bulk"),
        (114, "private/plan.md"),
        (115, "./private//plan.md"),
        (116, ".env"),
        (117, "film.mp4"),
        (118, "linked/plan.md"),
        (119, "bulk/seed-0000.md/plan.md"),
        // Another name for a file on a disk that ignores case, and none on others.
        (120, "Bulk/Seed-0500.md"),
    ] {
        for kind in ["file", "app"] {
            let refused = make(id, json!({ "kind": kind, "path": path })).await;
            let refused = refused.expect_err(path);
            assert_eq!(refused.code, ErrorCode::InvalidParams, "{path}");
            assert_eq!(refused.message, "work-target-not-found", "{path}");
        }
    }
    let ignored = json!({ "kind": "file", "path": "node_modules/app/index.html" });
    let refused = make(121, ignored).await.expect_err("an ignored folder");
    assert_eq!(refused.code, ErrorCode::InvalidParams);

    // Any other target could need a record that is still to come.
    for (id, target) in [
        (
            122,
            json!({ "kind": "file", "path": last, "versionId": "draft" }),
        ),
        (123, json!({ "kind": "file", "objectId": "new-note" })),
        (124, json!({ "kind": "app", "objectId": "new-note" })),
        (125, json!({ "kind": "documentCollection", "path": "bulk" })),
        (126, json!({ "kind": "documentRecord", "recordId": "r" })),
        (127, json!({ "kind": "message", "messageId": "m" })),
        (128, json!({ "kind": "chat", "channelId": "c" })),
        (129, json!({ "kind": "thread", "threadId": "t" })),
        (
            130,
            json!({ "kind": "transactionalCollection", "datasetId": "d", "tableId": "t" }),
        ),
        (
            131,
            json!({
                "kind": "transactionalRecord", "datasetId": "d", "tableId": "t", "recordId": 1,
            }),
        ),
    ] {
        let refused = make(id, target.clone()).await.expect_err("fenced");
        assert_eq!(refused.code, ErrorCode::Overloaded, "{target}");
    }
    let resolve = transport
        .call(
            RequestContext::unbounded(),
            request(
                132,
                "workReferences.resolve",
                Some(handle.clone()),
                json!({ "reference": made["reference"] }),
            ),
        )
        .await
        .expect_err("resolving waits for the import");
    assert_eq!(resolve.code, ErrorCode::Overloaded);

    assert_no_initial_settled_event(&mut events);
    probe.release_import_commit();
    wait_for_initial_settled_event(&mut events).await;
    let settled = make(140, file).await.expect("after the import");
    assert_eq!(settled["reference"], made["reference"]);
    assert_eq!(settled["created"], json!(false));
    for (id, path, text) in [
        (141, "New note.md", "typed"),
        (142, last.as_str(), "saved while it waited"),
    ] {
        let held = read_text(&transport, &handle, id, path).await;
        assert_eq!(held.as_deref(), Some(text), "{path}");
    }
    close_workspace(&transport, handle, 150).await;
}

const STAT_HINTS: &str = ".dohc/engine/capture-stat-hints";

/// A new file is made at once while the first import runs, and the import
/// leaves it alone. A name with a file on disk is taken, recorded or not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_file_made_while_the_import_runs_never_replaces_one_on_disk() {
    let scratch = ScratchDir::new().expect("scratch");
    let probe = CaptureApplyProbe::default();
    let (transport, handle, mut events) = open_paused_import(&scratch, &probe).await;
    let on_disk = |path: &str| std::fs::read_to_string(scratch.path().join(path));
    let create = async |id: u64, path: &str, text: &str| {
        let made = json!({
            "versionId": "main", "objectId": format!("object-{id}"), "path": path,
            "text": text, "momentId": format!("moment-{id}"), "origin": "api",
            "publish": true, "createOnly": true,
        });
        transport
            .call(
                RequestContext::unbounded(),
                request(id, "versionedText.write", Some(handle.clone()), made),
            )
            .await
    };

    // One waits for its record. The other came after the import's walk.
    let waiting = format!("bulk/seed-{:04}.md", EARLY_IMPORT_MIN_ADDED_FILES - 1);
    write_file(scratch.path(), "Late.md", b"made outside dohc");
    create(10, "Untitled.md", "typed")
        .await
        .expect("a new file");
    let mut taken = vec![waiting.as_str(), "Late.md", "Untitled.md"];
    if scratch.path().join("LATE.md").exists() {
        taken.extend(["LATE.md", "UNTITLED.md", "Bulk/Seed-0999.md"]);
    }
    for (id, path) in (20..).zip(&taken) {
        let refused = create(id, path, "new").await.expect_err(path);
        assert_eq!(refused.message, "target-path-exists", "{path}");
    }
    assert_eq!(on_disk(&waiting).expect("waiting"), "seed");
    assert_eq!(on_disk("Late.md").expect("late"), "made outside dohc");

    let edit = json!({
        "versionId": "main", "path": "Untitled.md", "text": "typed more",
        "momentId": "edit", "origin": "api", "publish": true,
    });
    call(&transport, &handle, 40, "versionedText.write", edit).await;
    assert_no_initial_settled_event(&mut events);
    probe.release_import_commit();
    wait_for_initial_settled_event(&mut events).await;
    wait_for_text(&transport, &handle, "Late.md", Some("made outside dohc")).await;
    for (id, path, text) in [(50, "Untitled.md", "typed more"), (51, &waiting, "seed")] {
        let recorded = read_text(&transport, &handle, id, path).await;
        assert_eq!(recorded.as_deref(), Some(text), "{path}");
        assert_eq!(on_disk(path).expect(path), text, "{path}");
    }
    assert_eq!(
        history_of(&transport, &handle, 52, "object-10").await.len(),
        2,
        "the import adds nothing to a file dohc made"
    );
    close_workspace(&transport, handle, 60).await;
}

/// Write `bytes` at `path` with an mtime well past the scanner's 2s racy-write
/// fence, so the scan that hashes it may pair the two.
fn write_settled_file(root: &Path, path: &str, bytes: &[u8]) {
    write_file(root, path, bytes);
    std::fs::File::options()
        .write(true)
        .open(root.join(path))
        .expect("open settled file")
        .set_modified(std::time::SystemTime::now() - Duration::from_secs(3_600))
        .expect("backdate settled file");
}

/// Write `bytes` at `path` with an mtime ahead of the clock so it is
/// deterministically inside the scanner's racy-write fence even on slow CI.
fn write_fenced_file(root: &Path, path: &str, bytes: &[u8]) {
    write_file(root, path, bytes);
    std::fs::File::options()
        .write(true)
        .open(root.join(path))
        .expect("open fenced file")
        .set_modified(std::time::SystemTime::now() + Duration::from_secs(60))
        .expect("future-stamp fenced file");
}

/// Open, wait for capture to settle, and return how many files the opening
/// scan hashed.
async fn open_and_count_hashed(
    transport: &InProcessTransport<EngineService>,
    probe: &CaptureApplyProbe,
    scratch: &ScratchDir,
    id: u64,
) -> (WorkspaceHandle, u64) {
    let handle = open_workspace(transport, scratch, id).await;
    wait_until_capture_ready(transport, &handle, id + 1).await;
    (handle, probe.layer_start_hashed())
}

async fn flush_until_settled(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    mut id: u64,
) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while call(transport, handle, id, "capture.flush", json!({})).await["settled"] != json!(true) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture never settled"
        );
        id += 1;
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// A reopen after a clean close reuses the hash of every file nobody
/// touched, hashes only what changed, and never trusts a file the opening
/// scan saw inside the racy-write fence.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_untouched_reopen_hashes_nothing_and_a_change_hashes_only_itself() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    for index in 0..220 {
        write_settled_file(
            scratch.path(),
            &format!("notes/note-{index:03}.md"),
            format!("# Note {index}\n").as_bytes(),
        );
    }
    let probe = CaptureApplyProbe::default();
    let transport = InProcessTransport::new(Arc::new(
        EngineService::with_capture_apply_probe_for_harness(probe.clone()),
    ));

    // 1. The first open hashes everything and leaves hints on close.
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 1).await;
    assert!(hashed >= 220, "first open hashed {hashed}");
    wait_for_text(
        &transport,
        &handle,
        "notes/note-219.md",
        Some("# Note 219\n"),
    )
    .await;
    close_workspace(&transport, handle, 100).await;
    assert!(scratch.path().join(STAT_HINTS).is_file());

    // 2. An untouched reopen hashes nothing.
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 200).await;
    assert_eq!(hashed, 0, "untouched reopen");
    close_workspace(&transport, handle, 300).await;

    // 3. One changed file is the only one hashed, and is captured.
    write_settled_file(scratch.path(), "notes/note-005.md", b"# Note 5, edited\n");
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 400).await;
    assert_eq!(hashed, 1, "reopen after one edit");
    wait_for_text(
        &transport,
        &handle,
        "notes/note-005.md",
        Some("# Note 5, edited\n"),
    )
    .await;
    close_workspace(&transport, handle, 500).await;

    // 4. A file with an mtime inside the racy-write fence (future-stamped so
    // slow CI cannot age it past the 2s window before startup scans it). Its
    // hash is never paired, so it is not in the hints and the next open hashes
    // it again.
    write_fenced_file(scratch.path(), "fresh.md", b"just written");
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 600).await;
    assert_eq!(hashed, 1, "open with a fresh file");
    wait_for_text(&transport, &handle, "fresh.md", Some("just written")).await;
    close_workspace(&transport, handle, 700).await;
    let hints = std::fs::read(scratch.path().join(STAT_HINTS)).expect("hints");
    assert!(contains(&hints, b"notes/note-005.md"));
    assert!(!contains(&hints, b"fresh.md"), "a fenced file was paired");
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 800).await;
    assert_eq!(hashed, 1, "the fenced file is hashed again");
    close_workspace(&transport, handle, 900).await;

    // 5. Narrowing `.dohc/files.toml` and closing immediately purges the
    // newly narrowed path from the hints file on disk even before a rescan.
    let (handle, _) = open_and_count_hashed(&transport, &probe, &scratch, 950).await;
    write_file(
        scratch.path(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"notes/note-005.md\"\ntracked = false\n",
    );
    close_workspace(&transport, handle, 960).await;
    let hints_after_narrow = std::fs::read(scratch.path().join(STAT_HINTS)).expect("hints");
    assert!(
        !contains(&hints_after_narrow, b"notes/note-005.md"),
        "narrowed path stayed in hints after close"
    );
    assert!(contains(&hints_after_narrow, b"notes/note-006.md"));
    std::fs::remove_file(scratch.path().join(".dohc/files.toml")).expect("restore policy");

    // Damaged hints cost a full hash and nothing else.
    let mut damaged = std::fs::read(scratch.path().join(STAT_HINTS)).expect("hints");
    let last = damaged.len() - 1;
    damaged[last] ^= 0xff;
    std::fs::write(scratch.path().join(STAT_HINTS), damaged).expect("damage hints");
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 1_000).await;
    assert!(hashed >= 221, "damaged hints hashed {hashed}");
    wait_for_text(&transport, &handle, "fresh.md", Some("just written")).await;
    close_workspace(&transport, handle, 1_100).await;
}

const FILE_IDS: &str = ".dohc/engine/capture-file-ids";

/// Capture remembers which file each settled path named, beside the stat
/// hints, but never a secret or a file inside the racy-write fence. A reopen
/// that reads neither note writes the same record from what it remembered.
/// A reopen after the record is lost hashes each file again and writes the
/// same record.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn file_ids_name_each_settled_file_across_reopens() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_settled_file(scratch.path(), "notes/a.md", b"# A\n");
    write_settled_file(scratch.path(), "notes/b.md", b"# B\n");
    write_settled_file(scratch.path(), ".env", b"API_TOKEN=do-not-persist\n");
    write_fenced_file(scratch.path(), "fresh.md", b"just written");
    let probe = CaptureApplyProbe::default();
    let transport = InProcessTransport::new(Arc::new(
        EngineService::with_capture_apply_probe_for_harness(probe.clone()),
    ));
    let read_file_ids = || std::fs::read(scratch.path().join(FILE_IDS)).expect("file ids");

    let (handle, _) = open_and_count_hashed(&transport, &probe, &scratch, 1).await;
    wait_for_text(&transport, &handle, "notes/b.md", Some("# B\n")).await;
    wait_for_text(&transport, &handle, "fresh.md", Some("just written")).await;
    close_workspace(&transport, handle, 100).await;
    let first = read_file_ids();
    assert!(contains(&first, b"notes/a.md") && contains(&first, b"notes/b.md"));
    assert!(!contains(&first, b".env"), "a secret path was persisted");
    assert!(
        !contains(&first, b"fresh.md"),
        "a fenced file was persisted"
    );

    // Only the secret and the fenced file are hashed again.
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 200).await;
    assert_eq!(hashed, 2, "untouched reopen");
    close_workspace(&transport, handle, 300).await;
    assert_eq!(read_file_ids(), first);

    // Nothing says these are still the files the hashes came from.
    std::fs::remove_file(scratch.path().join(FILE_IDS)).expect("lose the file ids");
    let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, 400).await;
    assert_eq!(hashed, 4, "reopen without file ids");
    flush_until_settled(&transport, &handle, 500).await;
    close_workspace(&transport, handle, 600).await;
    assert_eq!(read_file_ids(), first);
}

/// The 25 bytes the file ids hold for `identity`.
fn identity_bytes(identity: dohc_engine_files::FileIdentity) -> Vec<u8> {
    let mut out = Vec::new();
    match identity {
        dohc_engine_files::FileIdentity::Windows { volume, file } => {
            out.push(1);
            out.extend_from_slice(&volume.to_le_bytes());
            out.extend_from_slice(&file);
        }
        dohc_engine_files::FileIdentity::Unix {
            device,
            inode,
            born_ns,
        } => {
            out.push(2);
            out.extend_from_slice(&device.to_le_bytes());
            out.extend_from_slice(&inode.to_le_bytes());
            out.extend_from_slice(&born_ns.to_le_bytes());
        }
    }
    out
}

/// The identity the file ids remember for `path`: the 25 bytes after its
/// size, mtime and hash.
fn remembered_identity_bytes<'a>(file_ids: &'a [u8], path: &str) -> &'a [u8] {
    let mut key = (path.len() as u32).to_le_bytes().to_vec();
    key.extend_from_slice(path.as_bytes());
    let at = file_ids
        .windows(key.len())
        .position(|window| window == key.as_slice())
        .unwrap_or_else(|| panic!("no entry for {path}"))
        + key.len()
        + 8
        + 8
        + 32;
    &file_ids[at..at + 25]
}

/// A file moved away while dohc was closed and replaced by a copy with the
/// same bytes and mtime is a different file. The record names the copy, not
/// the file that moved.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_replaced_while_closed_is_remembered_as_itself() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_settled_file(scratch.path(), "notes/a.md", b"# A\n");
    let probe = CaptureApplyProbe::default();
    let transport = InProcessTransport::new(Arc::new(
        EngineService::with_capture_apply_probe_for_harness(probe.clone()),
    ));
    let identity_of = |path: &str| {
        let file = std::fs::File::open(scratch.path().join(path)).expect("open");
        dohc_engine_files::FileIdentity::of_file(&file).expect("identity")
    };

    let (handle, _) = open_and_count_hashed(&transport, &probe, &scratch, 1).await;
    wait_for_text(&transport, &handle, "notes/a.md", Some("# A\n")).await;
    close_workspace(&transport, handle, 100).await;
    let moved = identity_of("notes/a.md");

    let a = scratch.path().join("notes/a.md");
    let mtime = std::fs::metadata(&a)
        .and_then(|metadata| metadata.modified())
        .expect("mtime");
    std::fs::rename(&a, scratch.path().join("notes/moved.md")).expect("move away");
    std::fs::write(&a, b"# A\n").expect("copy back");
    std::fs::File::options()
        .write(true)
        .open(&a)
        .and_then(|file| file.set_modified(mtime))
        .expect("keep the mtime");
    let copy = identity_of("notes/a.md");
    assert_ne!(copy, moved);

    let (handle, _) = open_and_count_hashed(&transport, &probe, &scratch, 200).await;
    flush_until_settled(&transport, &handle, 300).await;
    close_workspace(&transport, handle, 400).await;
    let file_ids = std::fs::read(scratch.path().join(FILE_IDS)).expect("file ids");
    assert_eq!(
        remembered_identity_bytes(&file_ids, "notes/a.md"),
        identity_bytes(copy).as_slice()
    );
    assert_eq!(
        remembered_identity_bytes(&file_ids, "notes/moved.md"),
        identity_bytes(moved).as_slice()
    );
}

/// Files of one size and mtime, as an unpacked archive leaves them. One moved
/// over another is captured by the watch while the workspace is open, and by
/// the opening scan when it moved while closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_moved_over_one_of_the_same_size_and_mtime_is_captured() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let unpacked = std::time::SystemTime::now() - Duration::from_secs(3_600);
    for (path, text) in [("a.md", "one\n"), ("b.md", "two\n"), ("c.md", "six\n")] {
        write_file(scratch.path(), path, text.as_bytes());
        std::fs::File::options()
            .write(true)
            .open(scratch.path().join(path))
            .and_then(|file| file.set_modified(unpacked))
            .expect("give each the same mtime");
    }
    let move_over_a =
        |path| std::fs::rename(scratch.path().join(path), scratch.path().join("a.md"));
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));

    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_for_text(&transport, &handle, "a.md", Some("one\n")).await;
    wait_for_text(&transport, &handle, "c.md", Some("six\n")).await;
    move_over_a("b.md").expect("move while open");
    wait_for_text(&transport, &handle, "a.md", Some("two\n")).await;
    wait_for_text(&transport, &handle, "b.md", None).await;
    close_workspace(&transport, handle, 100).await;

    move_over_a("c.md").expect("move while closed");
    let handle = open_workspace(&transport, &scratch, 200).await;
    flush_until_settled(&transport, &handle, 300).await;
    let text = read_text(&transport, &handle, 400, "a.md").await;
    close_workspace(&transport, handle, 500).await;
    assert_eq!(text.as_deref(), Some("six\n"));
}

/// Untouched reopen time with and without the hints file, on a workspace big
/// enough for the hash to dominate. Prints `STAT_HINTS_REOPEN` lines.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "manual untouched-reopen measurement"]
async fn measure_untouched_reopen_with_and_without_stat_hints() {
    const FILES: usize = 2_000;
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let body = "lorem ipsum dolor sit amet ".repeat(600);
    for index in 0..FILES {
        write_settled_file(
            scratch.path(),
            &format!("notes/note-{index:04}.md"),
            format!("# Note {index}\n{body}").as_bytes(),
        );
    }
    let probe = CaptureApplyProbe::default();
    let transport = InProcessTransport::new(Arc::new(
        EngineService::with_capture_apply_probe_for_harness(probe.clone()),
    ));
    let (handle, _) = open_and_count_hashed(&transport, &probe, &scratch, 1).await;
    close_workspace(&transport, handle, 2).await;
    let mut id = 10;
    for round in 0..3 {
        for with_hints in [false, true] {
            if !with_hints {
                std::fs::remove_file(scratch.path().join(STAT_HINTS)).expect("drop hints");
            }
            let began = std::time::Instant::now();
            let (handle, hashed) = open_and_count_hashed(&transport, &probe, &scratch, id).await;
            let open_ms = began.elapsed().as_millis();
            eprintln!(
                "STAT_HINTS_REOPEN round={round} files={FILES} hints={with_hints} hashed={hashed} open_ms={open_ms}"
            );
            if with_hints {
                assert_eq!(hashed, 0);
            } else {
                assert!(hashed >= FILES as u64);
            }
            close_workspace(&transport, handle, id + 50).await;
            id += 100;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "manual quiet-host 5000-file initial capture measurement"]
async fn measure_five_thousand_file_initial_capture() {
    measure_initial_capture(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "manual matched-profile 5000-file capture comparison"]
async fn measure_five_thousand_file_capture_only() {
    measure_initial_capture(false).await;
}

async fn measure_initial_capture(measure_typing: bool) {
    for n in 0..3 {
        let scratch = ScratchDir::new().unwrap();
        write_root_binding(scratch.path(), TOKEN).unwrap();
        for i in 0..5_000 {
            write_file(
                scratch.path(),
                &format!("note-{i:04}.md"),
                format!("# Note {i}\n[[note-{:04}]]\n", (i + 1) % 5_000).as_bytes(),
            );
        }
        let service = Arc::new(EngineService::new());
        let mut events = service.events().subscribe();
        let transport = InProcessTransport::new(Arc::clone(&service));
        let began = std::time::Instant::now();
        let handle = open_workspace(&transport, &scratch, 1).await;
        tokio::time::timeout(Duration::from_secs(120), async {
            loop {
                if events.recv().await.unwrap().name == CAPTURE_INITIAL_SETTLED_EVENT {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let elapsed = began.elapsed();
        let db = scratch.path().join(".dohc/engine/engine.db");
        let actor = dohc_engine_runtime::WorkspaceSupervisor::global()
            .open(&db, 1)
            .unwrap()
            .actor;
        let commits = actor.commit_count_for_harness().await.unwrap();
        let observer = EngineStore::open_read_only(&db).unwrap();
        let snapshots = observer.table_row_count("snapshots").unwrap();
        eprintln!(
            "DRIVER_CAPTURE run={n} files={snapshots} capture_ms={} commits={commits}",
            elapsed.as_millis()
        );
        assert_eq!(snapshots, 5_000);
        if measure_typing && n == 0 {
            use base64::Engine as _;
            let opened = service_call_with_busy_retry(
                service.as_ref(),
                RequestContext::unbounded().with_capability("blobs"),
                request(
                    200,
                    "ydoc.open",
                    Some(handle.clone()),
                    json!({"versionId":"main","path":"note-0000.md","contentKind":"plaintext"}),
                ),
            )
            .await
            .unwrap();
            let session = opened.response.result["sessionId"].clone();
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.apply(&opened.blob_egress.unwrap().bytes).unwrap();
            let mut samples = Vec::new();
            for draining in [true, false] {
                let pending = observer.table_row_count("link_pending").unwrap();
                let certified = actor.link_drain_metrics().certified_sources;
                let seeding = observer.read_with(|c| c.query_row("SELECT EXISTS(SELECT 1 FROM link_index_state WHERE seed_phase<>'ready')", [], |r| r.get::<_,bool>(0))).unwrap();
                assert_eq!(pending > 0 || seeding, draining);
                let mut timings = Vec::new();
                for i in 0..200 {
                    let update = doc.plaintext_insert(0, "x");
                    let start = std::time::Instant::now();
                    call_with_busy_retry(&transport,RequestContext::unbounded(),request(300+i,"ydoc.recordUpdate",Some(handle.clone()),json!({ "expectedLineageClaimId": null, "sessionId":session,"updateBase64":base64::engine::general_purpose::STANDARD.encode(update)}))).await.unwrap();
                    timings.push(start.elapsed().as_micros());
                }
                if draining {
                    assert!(
                        actor.link_drain_metrics().certified_sources > certified,
                        "typing did not overlap drain progress"
                    );
                }
                timings.sort();
                eprintln!(
                    "DRAIN_TYPING draining={draining} pending_before={pending} certified_during={} p95_us={} max_us={}",
                    actor.link_drain_metrics().certified_sources - certified,
                    timings[189],
                    timings[199]
                );
                samples.push(timings);
                let deadline = std::time::Instant::now() + Duration::from_secs(120);
                let mut poll = tokio::time::interval(Duration::from_millis(10));
                while observer.table_row_count("link_pending").unwrap() != 0 || observer.read_with(|c| c.query_row("SELECT EXISTS(SELECT 1 FROM link_index_state WHERE seed_phase<>'ready')", [], |r| r.get::<_,bool>(0))).unwrap() {
                    assert!(std::time::Instant::now() < deadline, "drain deadline");
                    poll.tick().await;
                }
            }
            eprintln!(
                "DRAIN_FINISHED commits={} metrics={:?}",
                actor.commit_count_for_harness().await.unwrap(),
                actor.link_drain_metrics()
            );
            let backlinks:i64=observer.read_with(|c|c.query_row("SELECT count(*) FROM (SELECT target.object_id FROM link_sources target JOIN link_target_keys t USING(workspace_id,version_id,object_id,index_key) JOIN link_occurrence_keys k ON k.workspace_id=t.workspace_id AND k.version_id=t.version_id AND k.key_kind=t.key_kind AND k.key=t.key JOIN link_sources source ON source.workspace_id=k.workspace_id AND source.version_id=k.version_id AND source.object_id=k.object_id AND source.index_key=k.index_key WHERE t.key_kind='stem' GROUP BY target.object_id HAVING count(*)=1)",[],|r|r.get(0))).unwrap();
            assert_eq!(backlinks, 5_000);
            assert!(
                samples[0][189] <= samples[1][189] + 5_000,
                "typing p95 exceeds the drain slice"
            );
            assert!(
                samples[0][199] < 50_000,
                "drain caused a long typing request"
            );
            call_with_busy_retry(
                &transport,
                RequestContext::unbounded(),
                request(
                    900,
                    "ydoc.close",
                    Some(handle.clone()),
                    json!({"sessionId":session}),
                ),
            )
            .await
            .unwrap();
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(120);
        let mut drain_poll = tokio::time::interval(Duration::from_millis(10));
        while observer.table_row_count("link_pending").unwrap() != 0
            || observer
                .read_with(|c| {
                    c.query_row(
                        "SELECT EXISTS(SELECT 1 FROM link_index_state WHERE seed_phase<>'ready')",
                        [],
                        |r| r.get::<_, bool>(0),
                    )
                })
                .unwrap()
        {
            assert!(std::time::Instant::now() < deadline);
            drain_poll.tick().await;
        }
        assert_eq!(observer.table_row_count("link_sources").unwrap(), 5_000);
        drop(observer);
        transport
            .call(
                RequestContext::unbounded(),
                request(100, "workspace.close", Some(handle), json!({})),
            )
            .await
            .unwrap();
    }
}

use dohc_engine_storage::EngineStore;

use serde_json::json;

/// Flush capture until a pass settles.
async fn settle(transport: &InProcessTransport<EngineService>, handle: &WorkspaceHandle, id: u64) {
    let deadline = tokio::time::Instant::now() + WAIT;
    let mut id = id;
    while call(transport, handle, id, "capture.flush", json!({})).await["settled"] != json!(true) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture never settled"
        );
        id += 1;
    }
}

async fn object_at(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    path: &str,
) -> String {
    let read = call(
        transport,
        handle,
        id,
        "versionedText.read",
        json!({ "versionId": "main", "path": path }),
    )
    .await;
    read["objectId"]
        .as_str()
        .unwrap_or_else(|| panic!("no file at {path}: {read}"))
        .to_owned()
}

/// What History lists for an object, as operation and path.
async fn history_of(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    object: &str,
) -> Vec<String> {
    let page = call(
        transport,
        handle,
        id,
        "moments.list",
        json!({ "versionId": "main", "objectId": object, "limit": 50, "metadataOnly": true }),
    )
    .await;
    page["moments"]
        .as_array()
        .expect("moments")
        .iter()
        .map(|moment| {
            format!(
                "{} {}",
                moment["operation"].as_str().unwrap_or_default(),
                moment["path"].as_str().unwrap_or_default()
            )
        })
        .collect()
}

/// A folder moved and a file renamed outside dohc keep each file and its
/// History: each new path names the old object, and History shows a rename.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_moved_outside_dohc_keeps_each_files_history() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_settled_file(scratch.path(), "notes/plan.md", b"Plan v1\n");
    write_settled_file(scratch.path(), "notes/todo.md", b"Todo v1\n");
    write_settled_file(scratch.path(), "solo.md", b"Solo v1\n");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_until_capture_ready(&transport, &handle, 2).await;
    write_settled_file(scratch.path(), "notes/plan.md", b"Plan v2\n");
    wait_for_text(&transport, &handle, "notes/plan.md", Some("Plan v2\n")).await;
    settle(&transport, &handle, 100).await;
    let plan = object_at(&transport, &handle, 200, "notes/plan.md").await;
    let todo = object_at(&transport, &handle, 201, "notes/todo.md").await;
    let solo = object_at(&transport, &handle, 202, "solo.md").await;

    std::fs::create_dir_all(scratch.path().join("archive")).expect("folder");
    std::fs::rename(
        scratch.path().join("notes"),
        scratch.path().join("archive/notes"),
    )
    .expect("move the folder");
    std::fs::rename(
        scratch.path().join("solo.md"),
        scratch.path().join("solo-renamed.md"),
    )
    .expect("rename the file");
    wait_for_text(&transport, &handle, "notes/plan.md", None).await;
    wait_for_text(&transport, &handle, "solo.md", None).await;
    settle(&transport, &handle, 300).await;

    for (path, object) in [
        ("archive/notes/plan.md", &plan),
        ("archive/notes/todo.md", &todo),
        ("solo-renamed.md", &solo),
    ] {
        assert_eq!(
            &object_at(&transport, &handle, 400, path).await,
            object,
            "{path}"
        );
    }
    let history = history_of(&transport, &handle, 500, &plan).await;
    assert!(
        history.contains(&"rename archive/notes/plan.md".to_owned()),
        "{history:?}"
    );
    assert_eq!(
        history
            .iter()
            .filter(|step| *step == "write notes/plan.md")
            .count(),
        2,
        "both versions kept: {history:?}"
    );

    // A moved file moves again.
    std::fs::rename(
        scratch.path().join("solo-renamed.md"),
        scratch.path().join("solo-again.md"),
    )
    .expect("rename the file again");
    wait_for_text(&transport, &handle, "solo-renamed.md", None).await;
    settle(&transport, &handle, 600).await;
    assert_eq!(
        object_at(&transport, &handle, 700, "solo-again.md").await,
        solo
    );
    close_workspace(&transport, handle, 800).await;
}

/// A file saved while dohc is open keeps its History when it is renamed
/// later, even when nothing else in the workspace changed in between.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_file_renamed_after_a_quiet_while_keeps_its_history() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_until_capture_ready(&transport, &handle, 2).await;
    write_file(scratch.path(), "flyer.txt", b"Doors at 6\n");
    wait_for_text(&transport, &handle, "flyer.txt", Some("Doors at 6\n")).await;
    let flyer = object_at(&transport, &handle, 100, "flyer.txt").await;
    tokio::time::sleep(Duration::from_secs(5)).await;

    std::fs::rename(
        scratch.path().join("flyer.txt"),
        scratch.path().join("poster.txt"),
    )
    .expect("rename the file");
    wait_for_text(&transport, &handle, "flyer.txt", None).await;
    settle(&transport, &handle, 200).await;
    assert_eq!(
        object_at(&transport, &handle, 300, "poster.txt").await,
        flyer
    );
    close_workspace(&transport, handle, 400).await;
}

/// A Collection moved outside dohc is the same Collection, with the same
/// records, at its new folder.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_collection_moved_outside_dohc_keeps_its_records() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_settled_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  title:\n    type: text\n",
    );
    write_settled_file(
        scratch.path(),
        "tasks/first.md",
        b"---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\ntitle: First\n---\n",
    );
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_until_capture_ready(&transport, &handle, 2).await;
    settle(&transport, &handle, 100).await;
    let before = call(
        &transport,
        &handle,
        200,
        "collections.query",
        json!({ "collectionPath": "tasks" }),
    )
    .await;
    let record = object_at(&transport, &handle, 201, "tasks/first.md").await;

    std::fs::create_dir_all(scratch.path().join("archive")).expect("folder");
    std::fs::rename(
        scratch.path().join("tasks"),
        scratch.path().join("archive/tasks"),
    )
    .expect("move the Collection");
    wait_for_text(&transport, &handle, "tasks/first.md", None).await;
    settle(&transport, &handle, 300).await;

    let after = call(
        &transport,
        &handle,
        400,
        "collections.query",
        json!({ "collectionPath": "archive/tasks" }),
    )
    .await;
    assert_eq!(
        after["collection"]["objectId"],
        before["collection"]["objectId"]
    );
    assert_eq!(after["records"][0]["id"], before["records"][0]["id"]);
    assert_eq!(after["records"][0]["path"], json!("archive/tasks/first.md"));
    assert_eq!(
        object_at(&transport, &handle, 401, "archive/tasks/first.md").await,
        record
    );
    close_workspace(&transport, handle, 500).await;
}

/// A folder moved while dohc was closed is a move on the next open, and its
/// files stay tracked at their new paths: an edit made while dohc is closed
/// again lands on the same file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_moved_while_dohc_was_closed_keeps_each_files_history() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_settled_file(scratch.path(), "notes/plan.md", b"Plan v1\n");
    write_settled_file(scratch.path(), "notes/todo.md", b"Todo v1\n");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_until_capture_ready(&transport, &handle, 2).await;
    settle(&transport, &handle, 100).await;
    let plan = object_at(&transport, &handle, 200, "notes/plan.md").await;
    let todo = object_at(&transport, &handle, 201, "notes/todo.md").await;
    close_workspace(&transport, handle, 300).await;

    std::fs::create_dir_all(scratch.path().join("archive")).expect("folder");
    std::fs::rename(
        scratch.path().join("notes"),
        scratch.path().join("archive/notes"),
    )
    .expect("move the folder");
    let handle = open_workspace(&transport, &scratch, 400).await;
    wait_until_capture_ready(&transport, &handle, 401).await;
    settle(&transport, &handle, 500).await;
    assert_eq!(
        object_at(&transport, &handle, 600, "archive/notes/plan.md").await,
        plan
    );
    assert_eq!(
        object_at(&transport, &handle, 601, "archive/notes/todo.md").await,
        todo
    );
    assert_eq!(
        read_text(&transport, &handle, 602, "notes/plan.md").await,
        None
    );
    close_workspace(&transport, handle, 700).await;

    write_settled_file(scratch.path(), "archive/notes/plan.md", b"Plan v2\n");
    let handle = open_workspace(&transport, &scratch, 800).await;
    wait_until_capture_ready(&transport, &handle, 801).await;
    wait_for_text(
        &transport,
        &handle,
        "archive/notes/plan.md",
        Some("Plan v2\n"),
    )
    .await;
    assert_eq!(
        object_at(&transport, &handle, 900, "archive/notes/plan.md").await,
        plan
    );
    let history = history_of(&transport, &handle, 901, &plan).await;
    assert!(
        history.contains(&"rename archive/notes/plan.md".to_owned()),
        "{history:?}"
    );
    close_workspace(&transport, handle, 1_000).await;
}

/// A save that renames the old file aside, writes the new one in its place
/// and then deletes the old one edits the same file, even when a scan sees
/// it between the steps: capture takes a second look before it records a
/// move, and by then the file is back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_save_that_renames_the_old_file_aside_edits_the_same_file() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_settled_file(scratch.path(), "plan.md", b"Plan v1\n");
    let probe = CaptureApplyProbe::default();
    let transport = InProcessTransport::new(Arc::new(
        EngineService::with_capture_apply_probe_for_harness(probe.clone()),
    ));
    let handle = open_workspace(&transport, &scratch, 1).await;
    wait_until_capture_ready(&transport, &handle, 2).await;
    settle(&transport, &handle, 100).await;
    let plan = object_at(&transport, &handle, 200, "plan.md").await;

    probe.pause_next_apply();
    std::fs::rename(
        scratch.path().join("plan.md"),
        scratch.path().join("plan-saving.md"),
    )
    .expect("rename the old file aside");
    tokio::time::timeout(WAIT, probe.wait_until_paused())
        .await
        .expect("a scan sees the file renamed aside");
    probe.release();
    std::fs::write(scratch.path().join("plan.md"), b"Plan v2\n").expect("write the new file");
    std::fs::remove_file(scratch.path().join("plan-saving.md")).expect("delete the old file");
    wait_for_text(&transport, &handle, "plan.md", Some("Plan v2\n")).await;
    settle(&transport, &handle, 300).await;

    assert_eq!(probe.second_look_count(), 1, "the scan paired the rename");
    assert_eq!(object_at(&transport, &handle, 400, "plan.md").await, plan);
    assert_eq!(
        read_text(&transport, &handle, 401, "plan-saving.md").await,
        None
    );
    close_workspace(&transport, handle, 500).await;
}
