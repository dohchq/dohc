//! The idempotent settle no-op must verify OWNERSHIP, not just content: a
//! path rebound to another object whose blob equals this session's settled
//! sha passes the stale-head guard, and only the object-id check separates
//! "my settled head" from "someone else's identical bytes".

use dohc_engine_collab::{ContentKind, DocKey, Regime};
use dohc_engine_domain::{RenameTextFile, VersionedTextStore, WriteText};
use dohc_engine_runtime::{
    CancellationToken, CaptureIngest, NoFaults, RuntimeError, WorkspaceSupervisor,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_sync::{AlwaysLive, NoLiveLeases, ReplicationEnvelope, apply_ydoc_envelope};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settle_refuses_when_every_drained_update_is_identity_refused_but_applied() {
    settle_with_parked_remote_update(false).await;
}

async fn settle_with_parked_remote_update(queued: bool) {
    const WS: &str = "ws-settle-identity-refusal";
    const PATH: &str = "notes/client.md";
    const WRONG_PATH: &str = "notes/stale-remote-name.md";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");

    let (key, expected_head_sha, lineage_claim_id) = {
        let mut store = EngineStore::open(&db, 1).expect("open store");
        let mut versions = VersionedTextStore::new(&mut store);
        versions
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .expect("main version");
        versions
            .write_text(
                &WriteText {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "identity-refusal-object".to_owned(),
                    path: PATH.to_owned(),
                    text: "client".to_owned(),
                    moment_id: "identity-refusal-head".to_owned(),
                    metadata_origin: "test".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("seed visible head");
        versions
            .write_text(
                &WriteText {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "identity-refusal-other".to_owned(),
                    path: WRONG_PATH.to_owned(),
                    text: "other".to_owned(),
                    moment_id: "identity-refusal-other-head".to_owned(),
                    metadata_origin: "test".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("seed the other note at the named path");
        let head = versions
            .read_text(WS, "main", PATH)
            .expect("read head")
            .expect("visible head");
        let key = DocKey::new(WS, "main", &head.object_id).expect("doc key");

        let doc = dohc_engine_collab::Ydoc::wire();
        doc.plaintext_insert(0, "client");
        let base = doc.encode_full_state();
        let lineage_claim_id = dohc_engine_storage::hex_sha256(&base);
        let base_sha = store.put_binary_blob(&base).expect("base update blob");
        let base_envelope = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: WS.to_owned(),
            origin_id: "identity-refusal-peer".to_owned(),
            origin_seq: 0,
            relay_seq: Some(0),
            op_kind: "ydoc.update".to_owned(),
            payload: serde_json::json!({
                "versionId": "main",
                "objectId": key.object_id,
                "path": PATH,
                "contentKind": "plaintext",
                "updateBlobSha256": base_sha.clone(),
                "lineageClaimId": base_sha,
                "isBaseState": true
            }),
            recorded_at_ms: 3,
        };
        apply_ydoc_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &base_envelope,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("apply verified base");
        let remote = doc.plaintext_insert(6, " remote");
        let remote_sha = store.put_binary_blob(&remote).expect("remote update blob");
        let envelope = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: WS.to_owned(),
            origin_id: "identity-refusal-peer".to_owned(),
            origin_seq: 1,
            relay_seq: Some(1),
            op_kind: "ydoc.update".to_owned(),
            payload: serde_json::json!({
                "versionId": "main",
                "objectId": key.object_id,
                "path": WRONG_PATH,
                "contentKind": "plaintext",
                "updateBlobSha256": remote_sha,
                "lineageClaimId": lineage_claim_id.clone(),
                "isBaseState": false
            }),
            recorded_at_ms: 4,
        };
        apply_ydoc_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &envelope,
            &NoFaults,
            &AlwaysLive,
        )
        .expect("park stale-path remote update");
        (key, head.blob_sha256, lineage_claim_id)
    };
    std::fs::create_dir_all(scratch.path().join("notes")).expect("notes dir");
    std::fs::write(scratch.path().join(PATH), "client").expect("seed disk");

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 5).expect("open actor").actor;
    if queued {
        let settled = handle
            .ydoc_settle_queued(
                scratch.path().to_path_buf(),
                key.clone(),
                PATH.to_owned(),
                ContentKind::Plaintext,
                Some(lineage_claim_id.clone()),
                Some(expected_head_sha.clone()),
                "identity-refusal-session".to_owned(),
                Arc::new(()),
                6,
                Arc::new(NoFaults),
                CancellationToken::new(),
                None,
                None,
            )
            .await
            .expect("queued settle");
        assert!(matches!(
            settled,
            dohc_engine_runtime::YdocSettleOutcome::Settled(_)
        ));
    } else {
        let refused = handle
            .ydoc_settle(
                scratch.path().to_path_buf(),
                key.clone(),
                PATH.to_owned(),
                ContentKind::Plaintext,
                Some(lineage_claim_id),
                Some(expected_head_sha),
                "identity-refusal-session".to_owned(),
                Arc::new(()),
                6,
                Arc::new(NoFaults),
                CancellationToken::new(),
                None,
                None,
            )
            .await
            .expect("settle resolves");
        assert!(
            matches!(
                refused,
                dohc_engine_runtime::YdocSettleOutcome::RemoteUpdatesPending { .. }
            ),
            "excluding identity-refused applied rows from drained lets settle succeed: {refused:?}"
        );
    }
    supervisor.close(&db).expect("close actor");

    assert_eq!(
        std::fs::read_to_string(scratch.path().join(PATH)).expect("disk remains"),
        "client"
    );
    let store = EngineStore::open(&db, 7).expect("inspect store");
    let (updates, deferred, refusals): (i64, i64, i64) = store
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row("SELECT COUNT(*) FROM ydoc_updates", [], |row| row.get(0))?,
                conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                    row.get(0)
                })?,
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_pending_refusals
                     WHERE workspace_id=?1 AND origin_id='identity-refusal-peer'",
                    [WS],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("drain disposition");
    assert_eq!(
        (updates, deferred, refusals),
        if queued { (0, 1, 0) } else { (1, 0, 1) },
        "only a client settle may drain remote bytes"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idempotent_settle_refuses_a_rebound_path_even_with_identical_content() {
    const WS: &str = "ws-settle-rebind";
    const PATH: &str = "notes/own.md";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let state = handle
        .ydoc_open_state(
            WS.to_owned(),
            10,
            true,
            None,
            "main".to_owned(),
            PATH.to_owned(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open");
    let key = state.key.clone();
    let update = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "same text");
    handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            update,
            None,
            None,
            None,
            true,
            None,
            None,
            20,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("record");
    handle
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            state.head_blob_sha256.clone(),
            "session-rebind".to_owned(),
            Arc::new(()),
            30,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect("first settle");
    supervisor.close(&db).expect("close actor");

    // Rebind: rename the settled file away, then capture identical bytes at
    // the old path — capture's locked resolution mints a disambiguated object
    // (the derived id is live at the new alias), so PATH's head is now
    // another object with the same blob sha.
    {
        let mut store = EngineStore::open(&db, 100).expect("open store");
        VersionedTextStore::new(&mut store)
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    from_path: PATH.to_owned(),
                    to_path: "notes/moved.md".to_owned(),
                    moment_id: "moment-rebind-rename".to_owned(),
                    request_id: None,
                    metadata_origin: "agent".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 110,
                },
                &NoFaults,
            )
            .expect("rename");
    }
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 2).expect("reopen actor").actor;
    let rival = handle
        .capture_ingest(
            CaptureIngest {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: PATH.to_owned(),
                text: "same text".to_owned(),
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 120,
                request_id: Some("rebind-rival".to_owned()),
                claim_foreign_head: true,
            },
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("rival capture");
    assert_ne!(
        rival.snapshot.object_id, key.object_id,
        "the fixture must actually rebind the path to a different object"
    );
    assert_eq!(
        rival.snapshot.text, "same text",
        "the rival head must be byte-identical"
    );

    // Mutation check: drop the hoisted `current.object_id != key.object_id`
    // refusal ahead of the idempotent no-op in ydoc_settle_on_store — this
    // settle then reports SUCCESS with the rival owner's snapshot and the
    // refusal assertion fails.
    let refused = handle
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            None,
            "session-rebind".to_owned(),
            Arc::new(()),
            130,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect_err("settling a rebound path must refuse even when bytes match");
    assert!(
        matches!(
            refused,
            RuntimeError::Domain(dohc_engine_domain::DomainError::ConflictStaleTarget)
        ),
        "expected ConflictStaleTarget, got {refused:?}"
    );
    supervisor.close(&db).expect("close actor");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settle_replay_recovers_cross_platform_via_fault_injection() {
    // Portable twin of the windows-only exclusive-lock tests: the crash
    // fault at materialize.after-job-commit leaves the same durable state a
    // transient replace failure does (committed marker + pending ydoc-mat_
    // job + stale disk), so the replay path gets non-Windows coverage.
    // Mutation check: drop the pending-job probe from `close_session`'s
    // prune guard — the prune-close below succeeds and the retry fails on
    // a dead session.
    const WS: &str = "ws-portable-replay";
    const PATH: &str = "notes/portable.md";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let state = handle
        .ydoc_open_state(
            WS.to_owned(),
            10,
            true,
            None,
            "main".to_owned(),
            PATH.to_owned(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open");
    let key = state.key.clone();
    let doc = dohc_engine_collab::Ydoc::wire();
    let first = doc.plaintext_insert(0, "v1");
    handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            first,
            None,
            None,
            None,
            true,
            None,
            None,
            20,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("record v1");
    handle
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            state.head_blob_sha256.clone(),
            "session-portable".to_owned(),
            Arc::new(()),
            30,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect("settle v1");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(PATH)).expect("disk v1"),
        "v1"
    );

    let second = doc.plaintext_insert(0, "v2 ");
    handle
        .ydoc_record_update(
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            second,
            None,
            None,
            None,
            false,
            None,
            None,
            40,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("record v2");
    let faults = dohc_engine_testkit::ScriptedFaults::crash_at(
        dohc_engine_storage::FaultPoint::MaterializeAfterJobCommit,
    );
    let crashed = handle
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            state.head_blob_sha256.clone(),
            "session-portable".to_owned(),
            Arc::new(()),
            50,
            faults.clone(),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect_err("the injected crash must fail the settle");
    assert!(
        matches!(crashed, RuntimeError::OperationCrashed),
        "expected OperationCrashed, got {crashed:?}"
    );
    assert!(faults.fired(), "the fault point must have fired");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(PATH)).expect("disk still v1"),
        "v1",
        "the crashed settle must not have replaced the file"
    );

    let prune_refused = handle
        .ydoc_close_session(
            key.clone(),
            60,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect_err("prune-close must refuse while the settle job is pending");
    assert!(
        matches!(
            prune_refused,
            RuntimeError::Collab(dohc_engine_collab::CollabError::UnsettledClose)
        ),
        "expected UnsettledClose, got {prune_refused:?}"
    );

    let settled = handle
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            state.head_blob_sha256.clone(),
            "session-portable".to_owned(),
            Arc::new(()),
            70,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect("retry settles")
        .settled()
        .expect("settled");
    assert_eq!(settled.content.as_deref(), Some("v2 v1"));
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(PATH)).expect("disk v2"),
        "v2 v1"
    );
    supervisor.close(&db).expect("close actor");
}
