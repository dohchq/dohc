//! Mutation guards exercised through the real in-process transport and
//! actor-owned store.

use crate::common;

use common::*;
use dohc_engine_protocol::{
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use std::sync::Arc;

async fn fixture(
    name: &str,
) -> (
    ScratchDir,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
) {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": format!("ws-rpcd-{name}"),
            }),
        ),
    )
    .await
    .expect("open");
    let handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    (scratch, transport, handle)
}

async fn write(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    path: &str,
    text: &str,
    request_id: &str,
) -> Value {
    call_keyed(
        transport,
        handle,
        id,
        "versionedText.write",
        request_id,
        json!({
            "versionId": "main",
            "path": path,
            "text": text,
            "origin": "api",
        }),
    )
    .await
}

async fn moments(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
) -> Vec<Value> {
    call(
        transport,
        handle,
        id,
        "moments.list",
        json!({ "versionId": "main", "limit": 100 }),
    )
    .await["moments"]
        .as_array()
        .expect("moments")
        .clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_active_secret_write_survives_until_activation_and_reopen() {
    let (scratch, transport, handle) = fixture("secret-non-active-write").await;
    let workspace = "ws-rpcd-secret-non-active-write";
    call(
        &transport,
        &handle,
        20,
        "versions.ensureMain",
        json!({ "workspaceId": workspace }),
    )
    .await;
    call(
        &transport,
        &handle,
        2,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": "main",
            "path": ".env",
            "text": "ACTIVE=main\n",
            "origin": "api",
            "momentId": "active-main-write",
        }),
    )
    .await;
    let named = call(
        &transport,
        &handle,
        3,
        "versions.createNamed",
        json!({
            "workspaceId": workspace,
            "name": "other",
            "fromVersionId": "main",
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        4,
        "secrets.fork",
        json!({
            "workspaceId": workspace,
            "fromVersionId": "main",
            "toVersionId": named["id"],
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        5,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": named["id"],
            "path": ".env",
            "text": "INACTIVE=other\n",
            "origin": "api",
            "momentId": "non-active-newer-write",
        }),
    )
    .await;
    call(&transport, &handle, 6, "workspace.close", json!({})).await;
    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            7,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("open replay");
    let reopened_handle: WorkspaceHandle =
        serde_json::from_value(reopened.result["workspace"].clone()).expect("handle");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(".env")).expect("active secret"),
        "ACTIVE=main\n"
    );
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_non-active-newer-write'",
            [],
            |row| row.get(0),
        )
        .expect("inactive secret job");
    assert_eq!(
        status, "pending",
        "inactive disk intent must survive for future activation"
    );
    drop(connection);
    call(
        &transport,
        &reopened_handle,
        8,
        "versions.setActive",
        json!({
            "workspaceId": workspace,
            "versionId": named["id"],
        }),
    )
    .await;
    call(
        &transport,
        &reopened_handle,
        9,
        "workspace.close",
        json!({}),
    )
    .await;
    let activated = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            10,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("active version replays its pending secret");
    let activated_handle: WorkspaceHandle =
        serde_json::from_value(activated.result["workspace"].clone()).expect("handle");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(".env")).expect("activated secret"),
        "INACTIVE=other\n"
    );
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_non-active-newer-write'",
            [],
            |row| row.get(0),
        )
        .expect("activated secret job");
    assert_eq!(status, "complete");
    drop(connection);
    call(
        &transport,
        &activated_handle,
        11,
        "workspace.close",
        json!({}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tampered_secret_open_replay_fails_closed_without_writing_plaintext() {
    let (scratch, transport, handle) = fixture("secret-replay-tamper").await;
    let workspace = "ws-rpcd-secret-replay-tamper";
    call(
        &transport,
        &handle,
        20,
        "versions.ensureMain",
        json!({ "workspaceId": workspace }),
    )
    .await;
    call(
        &transport,
        &handle,
        2,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": "main",
            "path": ".env",
            "text": "TOKEN=auth-required\n",
            "origin": "api",
            "momentId": "tampered-secret-write",
        }),
    )
    .await;
    call(&transport, &handle, 3, "workspace.close", json!({})).await;
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    connection
        .execute(
            "UPDATE secret_files SET auth_tag_base64 = ?1 \
             WHERE workspace_id = ?2 AND version_id = 'main' AND path = '.env'",
            rusqlite::params!["AAAAAAAAAAAAAAAAAAAAAA==", workspace],
        )
        .expect("tamper auth tag");
    drop(connection);
    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            4,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("tampered replay is skipped without bricking open");
    let reopened_handle: WorkspaceHandle =
        serde_json::from_value(reopened.result["workspace"].clone()).expect("handle");
    assert!(
        !scratch.path().join(".env").exists(),
        "failed authenticated decryption must not produce plaintext"
    );
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_tampered-secret-write'",
            [],
            |row| row.get(0),
        )
        .expect("tampered job status");
    assert_eq!(status, "pending");
    drop(connection);
    call(
        &transport,
        &reopened_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_symlinked_parent_never_writes_outside_workspace() {
    let (scratch, transport, handle) = fixture("secret-replay-parent-symlink").await;
    let workspace = "ws-rpcd-secret-replay-parent-symlink";
    call(
        &transport,
        &handle,
        20,
        "versions.ensureMain",
        json!({ "workspaceId": workspace }),
    )
    .await;
    call(
        &transport,
        &handle,
        2,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": "main",
            "path": "config/.env",
            "text": "TOKEN=must-stay-in-workspace\n",
            "origin": "api",
            "momentId": "parent-symlink-secret-write",
        }),
    )
    .await;
    call(&transport, &handle, 3, "workspace.close", json!({})).await;

    let outside = ScratchDir::new().expect("external directory");
    std::os::unix::fs::symlink(outside.path(), scratch.path().join("config"))
        .expect("secret parent symlink");
    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            4,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("ancestor refusal only skips the secret replay job");
    let reopened_handle: WorkspaceHandle =
        serde_json::from_value(reopened.result["workspace"].clone()).expect("handle");
    assert!(
        !outside.path().join(".env").exists(),
        "plaintext must not escape through the symlinked parent"
    );
    assert!(
        std::fs::symlink_metadata(scratch.path().join("config"))
            .expect("parent symlink metadata")
            .file_type()
            .is_symlink(),
        "the refused parent symlink remains untouched"
    );
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_parent-symlink-secret-write'",
            [],
            |row| row.get(0),
        )
        .expect("parent-symlink job status");
    assert_eq!(status, "pending");
    drop(connection);
    call(
        &transport,
        &reopened_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn planted_secret_temp_symlink_is_never_followed() {
    let (scratch, transport, handle) = fixture("secret-replay-temp-symlink").await;
    let workspace = "ws-rpcd-secret-replay-temp-symlink";
    call(
        &transport,
        &handle,
        20,
        "versions.ensureMain",
        json!({ "workspaceId": workspace }),
    )
    .await;
    call(
        &transport,
        &handle,
        2,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": "main",
            "path": ".env",
            "text": "TOKEN=must-not-follow-temp\n",
            "origin": "api",
            "momentId": "temp-symlink-secret-write",
        }),
    )
    .await;
    call(&transport, &handle, 3, "workspace.close", json!({})).await;

    let outside = ScratchDir::new().expect("external directory");
    let outside_file = outside.path().join("outside.txt");
    std::fs::write(&outside_file, "outside stays intact\n").expect("outside sentinel");
    let temp = scratch
        .path()
        .join(".dohc-write-secret-mat-temp-symlink-secret-write.tmp");
    std::os::unix::fs::symlink(&outside_file, &temp).expect("planted temp symlink");
    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            4,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("temp refusal only skips the secret replay job");
    let reopened_handle: WorkspaceHandle =
        serde_json::from_value(reopened.result["workspace"].clone()).expect("handle");
    assert_eq!(
        std::fs::read_to_string(&outside_file).expect("outside content"),
        "outside stays intact\n",
        "secret plaintext must not be written through the planted temp symlink"
    );
    assert!(!scratch.path().join(".env").exists());
    assert!(
        std::fs::symlink_metadata(&temp)
            .expect("temp symlink metadata")
            .file_type()
            .is_symlink(),
        "exclusive-create refusal must not clobber the planted entry"
    );
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_temp-symlink-secret-write'",
            [],
            |row| row.get(0),
        )
        .expect("temp-symlink job status");
    assert_eq!(status, "pending");
    drop(connection);
    call(
        &transport,
        &reopened_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crashed_secret_write_recovers_after_reopen() {
    let (scratch, transport, handle) = fixture("secret-replay-crashed-temp").await;
    let workspace = "ws-rpcd-secret-replay-crashed-temp";
    call(
        &transport,
        &handle,
        20,
        "versions.ensureMain",
        json!({ "workspaceId": workspace }),
    )
    .await;
    call(
        &transport,
        &handle,
        2,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": "main",
            "path": ".env",
            "text": "TOKEN=recovered-after-crash\n",
            "origin": "api",
            "momentId": "crashed-temp-secret-write",
        }),
    )
    .await;
    call(&transport, &handle, 3, "workspace.close", json!({})).await;

    let temp = scratch
        .path()
        .join(".dohc-write-secret-mat-crashed-temp-secret-write.tmp");
    std::fs::write(&temp, "TOKEN=recovered-after-crash\n")
        .expect("model durable temp left after flush-before-rename crash");

    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            4,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("reopen recovers the durable crashed temp");
    let reopened_handle: WorkspaceHandle =
        serde_json::from_value(reopened.result["workspace"].clone()).expect("handle");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(".env")).expect("materialized secret"),
        "TOKEN=recovered-after-crash\n"
    );
    assert!(!temp.exists(), "crashed temp must be consumed by recovery");
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_crashed-temp-secret-write'",
            [],
            |row| row.get(0),
        )
        .expect("crashed-temp job status");
    assert_eq!(status, "complete");
    drop(connection);
    call(
        &transport,
        &reopened_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
}

// Windows runtime coverage for the ancestor-reparse rejection (the #[cfg(unix)]
// symlink test can't run on Windows). A junction (`mklink /J`) is a reparse point
// creatable without elevation, so it exercises FILE_ATTRIBUTE_REPARSE_POINT.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_junctioned_parent_never_writes_outside_workspace() {
    let (scratch, transport, handle) = fixture("secret-replay-parent-junction").await;
    let workspace = "ws-rpcd-secret-replay-parent-junction";
    call(
        &transport,
        &handle,
        20,
        "versions.ensureMain",
        json!({ "workspaceId": workspace }),
    )
    .await;
    call(
        &transport,
        &handle,
        2,
        "secrets.write",
        json!({
            "workspaceId": workspace,
            "versionId": "main",
            "path": "config/.env",
            "text": "TOKEN=must-stay-in-workspace\n",
            "origin": "api",
            "momentId": "parent-junction-secret-write",
        }),
    )
    .await;
    call(&transport, &handle, 3, "workspace.close", json!({})).await;

    let outside = ScratchDir::new().expect("external directory");
    let link = scratch.path().join("config");
    let status = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(&link)
        .arg(outside.path())
        .status()
        .expect("spawn mklink /J");
    assert!(
        status.success(),
        "junction creation must succeed without elevation"
    );
    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            4,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace,
            }),
        ),
    )
    .await
    .expect("ancestor reparse refusal only skips the secret replay job");
    let reopened_handle: WorkspaceHandle =
        serde_json::from_value(reopened.result["workspace"].clone()).expect("handle");
    assert!(
        !outside.path().join(".env").exists(),
        "plaintext must not escape through the junctioned parent"
    );
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs \
             WHERE job_id = 'secret-mat_parent-junction-secret-write'",
            [],
            |row| row.get(0),
        )
        .expect("parent-junction job status");
    assert_eq!(status, "pending");
    drop(connection);
    call(
        &transport,
        &reopened_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn request_id_replay_is_deduped_and_reuse_mismatch_is_refused() {
    let (_scratch, transport, handle) = fixture("request-id").await;
    let first = write(&transport, &handle, 2, "id.md", "same", "stable-id").await;
    let replay = write(&transport, &handle, 3, "id.md", "same", "stable-id").await;
    assert_eq!(
        replay["deduped"], true,
        "ignore the request ledger -> replay creates a second moment."
    );
    assert_eq!(replay["moment"]["momentId"], first["moment"]["momentId"]);
    assert_eq!(moments(&transport, &handle, 4).await.len(), 1);
    let origin_flip = transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                40,
                "versionedText.write",
                Some(handle.clone()),
                "stable-id",
                json!({ "versionId": "main", "path": "id.md", "text": "same", "origin": "sync" }),
            ),
        )
        .await
        .expect_err("write provenance mismatch");
    assert_eq!(origin_flip.message, "idempotency-key-reuse-mismatch");
    let mismatch = transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                5,
                "versionedText.write",
                Some(handle.clone()),
                "stable-id",
                json!({ "versionId": "main", "path": "id.md", "text": "different", "origin": "api" }),
            ),
        )
        .await
        .expect_err("reuse mismatch");
    assert_eq!(mismatch.message, "idempotency-key-reuse-mismatch");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn origin_closed_set_rejects_capture_and_ydoc() {
    let (_scratch, transport, handle) = fixture("origins").await;
    for (offset, origin) in ["api", "local-file", "restore", "sync", "unknown"]
        .into_iter()
        .enumerate()
    {
        call_keyed(
            &transport,
            &handle,
            2 + offset as u64,
            "versionedText.write",
            &format!("accepted-{origin}"),
            json!({
                "versionId": "main",
                "path": format!("accepted-{origin}.md"),
                "text": "x",
                "origin": origin,
            }),
        )
        .await;
    }
    for (id, origin) in [(20, "capture"), (21, "ydoc")] {
        let error = transport
            .call(
                RequestContext::unbounded(),
                keyed_request(id, "versionedText.write", Some(handle.clone()), &format!("origin-{origin}"), json!({ "versionId": "main", "path": format!("{origin}.md"), "text": "x", "origin": origin })),
            )
            .await
            .expect_err("reserved origin");
        assert_eq!(error.message, "invalid-metadata");
    }
    let conflict_origin = transport
        .call(
            RequestContext::unbounded(),
            request(
                22,
                "conflicts.resolve",
                Some(handle),
                json!({ "local": {
                    "conflictId": "missing",
                    "resolution": "keep-current",
                    "objectId": "resolve-object",
                    "writeMomentId": "resolve-write",
                    "deleteMomentId": "resolve-delete",
                    "metadataOrigin": "capture",
                }}),
            ),
        )
        .await
        .expect_err("conflicts.resolve reserved origin");
    assert_eq!(
        conflict_origin.message, "invalid-metadata",
        "forward LocalResolveDto.metadata_origin without validated_origin. The actor sees the missing conflict instead."
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rename_is_one_moment_atomic_and_secret_floor_is_enforced() {
    let (_scratch, transport, handle) = fixture("rename").await;
    write(
        &transport,
        &handle,
        2,
        "old.md",
        "searchable",
        "rename-seed",
    )
    .await;
    let renamed = call_keyed(
        &transport,
        &handle,
        3,
        "versionedText.rename",
        "rename-1",
        json!({ "versionId": "main", "fromPath": "old.md", "toPath": "new.md", "origin": "api" }),
    )
    .await;
    assert_eq!(renamed["moment"]["operation"], "rename");
    assert_eq!(renamed["moment"]["beforePath"], "old.md");
    assert!(renamed["before"].get("text").is_none());
    assert!(renamed["after"].get("text").is_none());
    assert!(
        call(
            &transport,
            &handle,
            4,
            "versionedText.read",
            json!({ "versionId": "main", "path": "old.md" })
        )
        .await
        .is_null()
    );
    assert_eq!(
        call(
            &transport,
            &handle,
            5,
            "versionedText.read",
            json!({ "versionId": "main", "path": "new.md" })
        )
        .await["text"],
        "searchable"
    );
    assert_eq!(moments(&transport, &handle, 6).await.len(), 2);
    let secret = transport.call(RequestContext::unbounded(), keyed_request(7, "versionedText.rename", Some(handle.clone()), "rename-secret", json!({ "versionId": "main", "fromPath": "new.md", "toPath": ".env", "origin": "api" }))).await.expect_err("secret floor");
    assert_eq!(secret.message, "invalid-path");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn leased_doc_rejects_write_rename_delete_and_rollback() {
    let (_scratch, transport, handle) = fixture("leases").await;
    let seed = write(&transport, &handle, 2, "leased.md", "held", "lease-seed").await;
    let opened = call(
        &transport,
        &handle,
        3,
        "ydoc.open",
        json!({ "versionId": "main", "path": "leased.md" }),
    )
    .await;
    let calls = [
        (
            4,
            "versionedText.write",
            Some("lease-write"),
            json!({ "versionId": "main", "path": "leased.md", "text": "blocked", "origin": "api" }),
        ),
        (
            5,
            "versionedText.rename",
            Some("lease-rename"),
            json!({ "versionId": "main", "fromPath": "leased.md", "toPath": "other.md", "origin": "api" }),
        ),
        (
            6,
            "versionedText.delete",
            Some("lease-delete"),
            json!({ "versionId": "main", "path": "leased.md", "origin": "api" }),
        ),
        (
            7,
            "versionedText.rollback",
            None,
            json!({ "versionId": "main", "path": "leased.md", "mutationMomentId": seed["moment"]["momentId"], "origin": "restore" }),
        ),
    ];
    for (id, method, key, params) in calls {
        let mut leased = request(id, method, Some(handle.clone()), params);
        leased.idempotency_key = key.map(str::to_owned);
        let error = transport
            .call(RequestContext::unbounded(), leased)
            .await
            .expect_err("leased mutation");
        assert_eq!(error.message, "ydoc-session-busy", "{method}");
    }
    call(
        &transport,
        &handle,
        8,
        "ydoc.close",
        json!({ "sessionId": opened["sessionId"], "settle": false }),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn read_blob_requires_a_reference_from_the_handle_workspace() {
    let (scratch, transport, handle_a) = fixture("blob-scope-a").await;
    let workspace_a = "ws-rpcd-blob-scope-a";
    call(
        &transport,
        &handle_a,
        2,
        "versions.ensureMain",
        json!({ "workspaceId": workspace_a }),
    )
    .await;
    let named = call(
        &transport,
        &handle_a,
        3,
        "versions.createNamed",
        json!({
            "workspaceId": workspace_a,
            "name": "private-binary",
            "fromVersionId": "main",
        }),
    )
    .await;
    let written = call_keyed(
        &transport,
        &handle_a,
        4,
        "versionedBinary.write",
        "private-binary-write",
        json!({
            "versionId": named["id"],
            "path": "private.bin",
            "bytes": [4, 3, 2, 1],
            "origin": "api",
        }),
    )
    .await;
    let sha256 = written["snapshot"]["sha256"].clone();
    let happy = call(
        &transport,
        &handle_a,
        5,
        "versionedBinary.readBlob",
        json!({ "workspaceId": workspace_a, "sha256": sha256 }),
    )
    .await;
    assert_eq!(happy["bytesBase64"], "BAMCAQ==");

    call(&transport, &handle_a, 6, "workspace.close", json!({})).await;
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let conflict_bytes = [8_u8, 6, 7, 5, 3, 0, 9];
    let conflict_sha =
        dohc_engine_storage::put_binary_blob(&connection, &conflict_bytes).expect("conflict blob");
    connection
        .execute(
            "INSERT INTO conflicts (\
                workspace_id, conflict_id, path, target_version_id, source_version_id, \
                created_at_ms, updated_at_ms, status, chosen_from, resolution, metadata_origin, \
                base_exists, base_path, current_exists, current_path, \
                incoming_exists, incoming_path, incoming_content_kind, incoming_binary_sha256\
             ) VALUES (?1, 'conflict-only-binary', 'conflict.bin', 'main', ?2, \
                10, 10, 'open', 'current', NULL, 'sync', \
                0, 'conflict.bin', 0, 'conflict.bin', 1, 'conflict.bin', 'binary', ?3)",
            rusqlite::params![
                workspace_a,
                named["id"].as_str().expect("named id"),
                conflict_sha
            ],
        )
        .expect("seed conflict-side-only binary reference");
    let ordinary_references: i64 = connection
        .query_row(
            "SELECT (SELECT COUNT(*) FROM snapshots WHERE binary_sha256 = ?1) + \
                    (SELECT COUNT(*) FROM moments \
                     WHERE after_binary_sha256 = ?1 OR before_binary_sha256 = ?1)",
            [&conflict_sha],
            |row| row.get(0),
        )
        .expect("count ordinary blob references");
    assert_eq!(
        ordinary_references, 0,
        "the conflict is the blob's only reference"
    );
    drop(connection);

    let reopened_a = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            7,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace_a,
            }),
        ),
    )
    .await
    .expect("reopen workspace A");
    let handle_a: WorkspaceHandle = serde_json::from_value(reopened_a.result["workspace"].clone())
        .expect("reopened workspace A handle");
    let conflict_happy = call(
        &transport,
        &handle_a,
        8,
        "versionedBinary.readBlob",
        json!({ "workspaceId": workspace_a, "sha256": conflict_sha }),
    )
    .await;
    assert_eq!(conflict_happy["bytesBase64"], "CAYHBQMACQ==");
    call(&transport, &handle_a, 9, "workspace.close", json!({})).await;

    // Workspace B owns its own root. A's snapshot and conflict payload bytes
    // exist in B's blob table, but nothing versioned in B references them.
    let scratch_b = ScratchDir::new().expect("workspace B scratch");
    write_root_binding(scratch_b.path(), TOKEN).expect("workspace B root binding");
    let db_path_b = scratch_b.path().join(".dohc/engine/engine.db");
    let open_b = json!({
        "rootDir": scratch_b.path().to_string_lossy(),
        "workspaceId": "ws-rpcd-blob-scope-b",
    });
    let created_b = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(10, "workspace.open", None, open_b.clone()),
    )
    .await
    .expect("create workspace B");
    let created_b: WorkspaceHandle =
        serde_json::from_value(created_b.result["workspace"].clone()).expect("workspace B handle");
    call(&transport, &created_b, 11, "workspace.close", json!({})).await;
    let connection = rusqlite::Connection::open(&db_path_b).expect("sqlite");
    let snapshot_payload =
        dohc_engine_storage::put_binary_blob(&connection, &[4, 3, 2, 1]).expect("snapshot payload");
    assert_eq!(snapshot_payload, sha256.as_str().expect("snapshot sha"));
    let conflict_payload = dohc_engine_storage::put_binary_blob(&connection, &conflict_bytes)
        .expect("conflict payload");
    assert_eq!(conflict_payload, conflict_sha);
    drop(connection);

    let opened_b = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(12, "workspace.open", None, open_b),
    )
    .await
    .expect("open workspace B");
    let handle_b: WorkspaceHandle =
        serde_json::from_value(opened_b.result["workspace"].clone()).expect("workspace B handle");
    let refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                13,
                "versionedBinary.readBlob",
                Some(handle_b.clone()),
                json!({
                    "workspaceId": "ws-rpcd-blob-scope-b",
                    "sha256": sha256,
                }),
            ),
        )
        .await
        .expect_err("workspace B must not read workspace A's blob");
    assert_eq!(refused.message, "file-not-found");
    let conflict_refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                14,
                "versionedBinary.readBlob",
                Some(handle_b.clone()),
                json!({
                    "workspaceId": "ws-rpcd-blob-scope-b",
                    "sha256": conflict_sha,
                }),
            ),
        )
        .await
        .expect_err("workspace B must not read workspace A's conflict-only blob");
    assert_eq!(conflict_refused.message, "file-not-found");

    call(&transport, &handle_b, 15, "workspace.close", json!({})).await;
    let connection = rusqlite::Connection::open(&db_path_b).expect("sqlite");
    let (payloads, references): (i64, i64) = connection
        .query_row(
            "SELECT (SELECT COUNT(*) FROM binary_blobs WHERE sha256 IN (?1, ?2)), \
                    (SELECT COUNT(*) FROM snapshots WHERE binary_sha256 IN (?1, ?2)) + \
                    (SELECT COUNT(*) FROM moments \
                     WHERE after_binary_sha256 IN (?1, ?2) \
                        OR before_binary_sha256 IN (?1, ?2)) + \
                    (SELECT COUNT(*) FROM conflicts \
                     WHERE base_binary_sha256 IN (?1, ?2) \
                        OR current_binary_sha256 IN (?1, ?2) \
                        OR incoming_binary_sha256 IN (?1, ?2))",
            rusqlite::params![sha256.as_str().expect("snapshot sha"), conflict_sha],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("count B's payloads and references");
    assert_eq!(
        (payloads, references),
        (2, 0),
        "B holds both payloads without a reference to either"
    );
}
