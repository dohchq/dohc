//! Mutation guards exercised through the real in-process transport and
//! actor-owned store.

use crate::common::{
    TOKEN, call, call_keyed, keyed_request, open_workspace, request, secrets::Workspace,
};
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
    let handle = open_workspace(
        &transport,
        1,
        json!({
            "rootDir": scratch.path().to_string_lossy(),
            "workspaceId": format!("ws-rpcd-{name}"),
        }),
    )
    .await;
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
    let mut workspace = Workspace::open_new("ws-rpcd-secret-non-active-write", 1, 20).await;
    workspace
        .write_main(2, ".env", "ACTIVE=main\n", "active-main-write")
        .await;
    let named = workspace
        .call(
            3,
            "versions.createNamed",
            json!({
                "name": "other",
                "fromVersionId": "main",
            }),
        )
        .await;
    workspace
        .call(
            4,
            "secrets.fork",
            json!({
                "fromVersionId": "main",
                "toVersionId": named["id"],
            }),
        )
        .await;
    workspace
        .call(
            5,
            "secrets.write",
            json!({
                "versionId": named["id"],
                "path": ".env",
                "text": "INACTIVE=other\n",
                "origin": "api",
                "momentId": "non-active-newer-write",
            }),
        )
        .await;
    workspace.reopen(6, "open replay").await;
    assert_eq!(workspace.env().expect("active secret"), "ACTIVE=main\n");
    let status = workspace
        .job_status("non-active-newer-write")
        .expect("inactive secret job");
    assert_eq!(
        status, "pending",
        "inactive disk intent must survive for future activation"
    );
    workspace
        .call(
            8,
            "versions.setActive",
            json!({
                "versionId": named["id"],
            }),
        )
        .await;
    workspace
        .reopen(9, "active version replays its pending secret")
        .await;
    assert_eq!(
        workspace.env().expect("activated secret"),
        "INACTIVE=other\n"
    );
    let status = workspace
        .job_status("non-active-newer-write")
        .expect("activated secret job");
    assert_eq!(status, "complete");
    workspace.close(11).await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn planted_secret_temp_symlink_is_never_followed() {
    let mut workspace = Workspace::open_new("ws-rpcd-secret-replay-temp-symlink", 1, 20).await;
    workspace
        .write_main(
            2,
            ".env",
            "TOKEN=must-not-follow-temp\n",
            "temp-symlink-secret-write",
        )
        .await;
    workspace.close(3).await;

    let outside = ScratchDir::new().expect("external directory");
    let outside_file = outside.path().join("outside.txt");
    std::fs::write(&outside_file, "outside stays intact\n").expect("outside sentinel");
    let temp = workspace
        .scratch
        .path()
        .join(".dohc-write-secret-mat-temp-symlink-secret-write.tmp");
    std::os::unix::fs::symlink(&outside_file, &temp).expect("planted temp symlink");
    workspace
        .open(4, "temp refusal only skips the secret replay job")
        .await;
    assert_eq!(
        std::fs::read_to_string(&outside_file).expect("outside content"),
        "outside stays intact\n",
        "secret plaintext must not be written through the planted temp symlink"
    );
    assert!(!workspace.scratch.path().join(".env").exists());
    assert!(
        std::fs::symlink_metadata(&temp)
            .expect("temp symlink metadata")
            .file_type()
            .is_symlink(),
        "exclusive-create refusal must not clobber the planted entry"
    );
    let status = workspace
        .job_status("temp-symlink-secret-write")
        .expect("temp-symlink job status");
    assert_eq!(status, "pending");
    workspace.close(5).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crashed_secret_write_recovers_after_reopen() {
    let mut workspace = Workspace::open_new("ws-rpcd-secret-replay-crashed-temp", 1, 20).await;
    workspace
        .write_main(
            2,
            ".env",
            "TOKEN=recovered-after-crash\n",
            "crashed-temp-secret-write",
        )
        .await;
    workspace.close(3).await;

    let temp = workspace
        .scratch
        .path()
        .join(".dohc-write-secret-mat-crashed-temp-secret-write.tmp");
    std::fs::write(&temp, "TOKEN=recovered-after-crash\n")
        .expect("model durable temp left after flush-before-rename crash");

    workspace
        .open(4, "reopen recovers the durable crashed temp")
        .await;
    assert_eq!(
        workspace.env().expect("materialized secret"),
        "TOKEN=recovered-after-crash\n"
    );
    assert!(!temp.exists(), "crashed temp must be consumed by recovery");
    let status = workspace
        .job_status("crashed-temp-secret-write")
        .expect("crashed-temp job status");
    assert_eq!(status, "complete");
    workspace.close(5).await;
}

// Windows runtime coverage for the ancestor-reparse rejection. A junction
// (`mklink /J`) is a reparse point creatable without elevation, so it exercises
// FILE_ATTRIBUTE_REPARSE_POINT.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_junctioned_parent_never_writes_outside_workspace() {
    let mut workspace = Workspace::open_new("ws-rpcd-secret-replay-parent-junction", 1, 20).await;
    workspace
        .write_main(
            2,
            "config/.env",
            "TOKEN=must-stay-in-workspace\n",
            "parent-junction-secret-write",
        )
        .await;
    workspace.close(3).await;

    let outside = ScratchDir::new().expect("external directory");
    let link = workspace.scratch.path().join("config");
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
    workspace
        .open(
            4,
            "ancestor reparse refusal only skips the secret replay job",
        )
        .await;
    assert!(
        !outside.path().join(".env").exists(),
        "plaintext must not escape through the junctioned parent"
    );
    let status = workspace
        .job_status("parent-junction-secret-write")
        .expect("parent-junction job status");
    assert_eq!(status, "pending");
    workspace.close(5).await;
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
