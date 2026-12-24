//! Daemon-owned Y.Doc sessions over the in-process transport, with real
//! domain writes, materialization, capture, and leases.

use crate::common;

use base64::Engine as _;
use common::*;
use dohc_engine_collab::{BaseRelayCoordinate, ClaimOutcome, ContentKind, DocKey, Ydoc};
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_storage::{EngineStore, NoFaults, TxnOutcome};
use dohc_engine_sync::{AlwaysLive, ReplicationEnvelope, apply_ydoc_envelope};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

async fn call_ydoc_with_blob(
    service: &EngineService,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
    params: Value,
) -> (Value, Vec<u8>) {
    let output = service_call_with_busy_retry(
        service,
        RequestContext::unbounded().with_capability("blobs"),
        request(id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} failed: {error:?}"));
    assert_eq!(output.response.id, id);
    assert!(
        output.response.result.get("initialUpdateBase64").is_none(),
        "{method} must not duplicate the Y.Doc state in JSON"
    );
    let egress = output
        .blob_egress
        .unwrap_or_else(|| panic!("{method} did not return blob egress"));
    assert_eq!(egress.stream_id, id);
    assert_eq!(
        egress.sha256,
        dohc_engine_storage::hex_sha256(&egress.bytes),
        "{method} blob digest"
    );
    (output.response.result, egress.bytes)
}

async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    workspace_id: &str,
    id: u64,
) -> WorkspaceHandle {
    open_workspace_with_capture_mode(transport, scratch, workspace_id, id, None).await
}

async fn open_workspace_with_capture_mode(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    workspace_id: &str,
    id: u64,
    capture_mode: Option<&str>,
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
                "workspaceId": workspace_id,
                "captureMode": capture_mode,
            }),
        ),
    )
    .await
    .expect("workspace open");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle");
    if capture_mode == Some("none") {
        // workspace.open awaits startup replay even when capture is disabled.
        return handle;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut status_id = id.saturating_add(1_000_000);
    loop {
        let status = call_with_busy_retry(
            transport,
            RequestContext::unbounded(),
            request(status_id, "watcher.status", Some(handle.clone()), json!({})),
        )
        .await
        .expect("watcher.status");
        status_id += 1;
        if status.result["phase"] == json!("ready") {
            return handle;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "startup capture never became ready: {}",
            status.result
        );
        tokio::task::yield_now().await;
    }
}

fn plaintext_update(text: &str) -> String {
    let doc = Ydoc::wire();
    base64::engine::general_purpose::STANDARD.encode(doc.plaintext_insert(0, text))
}

fn image_scene_update_with_asset_record(
    asset_id: &str,
    mime_type: &str,
    asset_ref: &str,
    sha256: &str,
) -> String {
    let portable = serde_json::to_string(&json!({
        "type": "excalidraw",
        "version": 2,
        "source": "https://excalidraw.com",
        "elements": [{
            "id": "image-element",
            "type": "image",
            "version": 1,
            "versionNonce": 1,
            "isDeleted": false,
            "index": "a0",
            "fileId": asset_id
        }],
        "appState": {},
        "files": {
            (asset_id): {
                "id": asset_id,
                "mimeType": mime_type,
                "dataURL": format!("data:{mime_type};base64,AQIDBA=="),
                "created": 12
            }
        }
    }))
    .expect("portable image scene");
    let imported = dohc_engine_collab::import_portable_scene(&portable).expect("scene import");
    let mut records = BTreeMap::new();
    records.insert(
        asset_id.to_owned(),
        serde_json::to_string(&json!({
            "created": 12,
            "id": asset_id,
            "mimeType": mime_type,
            "ref": asset_ref,
            "sha256": sha256
        }))
        .expect("asset record"),
    );
    let assets = dohc_engine_collab::encode_scene_asset_records(&records).expect("asset update");
    base64::engine::general_purpose::STANDARD.encode(
        dohc_engine_collab::merge_updates(&[imported.initial_update, assets])
            .expect("merged scene update"),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scene_open_rejects_forged_asset_namespace_without_a_writable_fallback() {
    let scratch = ScratchDir::new().expect("scratch");
    let artifact = serde_json::to_string(&json!({
        "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
        "elements": [], "appState": {}, "files": {}
    }))
    .expect("portable scene");
    write_file(scratch.path(), "forged.excalidraw", artifact.as_bytes());
    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(service);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-scene-forged", 121).await;
    let opened = call(
        &transport,
        &handle,
        122,
        "ydoc.open",
        json!({
            "versionId": "main", "path": "forged.excalidraw",
            "contentKind": "scene", "seedFromArtifact": false
        }),
    )
    .await;
    let sha256 = dohc_engine_storage::hex_sha256(&[1_u8, 2, 3, 4]);
    call(
        &transport,
        &handle,
        123,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": opened["lineageClaimId"],
            "sessionId": opened["sessionId"],
            "updateBase64": image_scene_update_with_asset_record(
                "image-file", "image/png", "unrelated/user-image.png", &sha256
            )
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        124,
        "ydoc.evict",
        json!({ "sessionId": opened["sessionId"] }),
    )
    .await;
    let invalid = call_error(
        &transport,
        &handle,
        125,
        "ydoc.open",
        json!({
            "versionId": "main", "path": "forged.excalidraw",
            "contentKind": "scene", "seedFromArtifact": false
        }),
    )
    .await;
    assert_eq!(invalid.code, ErrorCode::Internal);
    assert_eq!(invalid.message, "ydoc-artifact-assets-invalid");
}

/// Written before the workspace opens, so its first capture takes the file.
fn write_empty_sketch(scratch: &ScratchDir) {
    write_file(
        scratch.path(),
        "board.excalidraw",
        br#"{"type":"excalidraw","version":2,"source":"https://excalidraw.com","elements":[],"appState":{},"files":{}}"#,
    );
}

async fn open_sketch(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
) -> Value {
    call(
        transport,
        handle,
        2,
        "ydoc.open",
        json!({
            "versionId": "main", "path": "board.excalidraw",
            "contentKind": "scene", "seedFromArtifact": true
        }),
    )
    .await
}

fn put_image_params(opened: &Value, id: &str, mime_type: &str, bytes: &[u8]) -> Value {
    json!({
        "sessionId": opened["sessionId"],
        "expectedLineageClaimId": opened["lineageClaimId"],
        "id": id, "mimeType": mime_type, "created": 12,
        "contentBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

/// A drawing's lineage outlives its file. While the file is there, unsaved
/// strokes stop a new version, which would not hold them. Once History ends in
/// its deletion, the new version has no such file to be stale.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deleted_sketch_with_unsaved_strokes_does_not_stop_a_new_version() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    write_empty_sketch(&scratch);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-scene-gone", 1).await;
    let opened = open_sketch(&transport, &handle).await;
    let put = call(
        &transport,
        &handle,
        3,
        "ydoc.putSceneAsset",
        put_image_params(&opened, "image-file", "image/png", &[1, 2, 3, 4]),
    )
    .await;
    call(
        &transport,
        &handle,
        4,
        "ydoc.recordUpdate",
        json!({
            "sessionId": opened["sessionId"],
            "expectedLineageClaimId": opened["lineageClaimId"],
            "updateBase64": image_scene_update_with_asset_record(
                "image-file",
                "image/png",
                put["asset"]["ref"].as_str().unwrap(),
                put["asset"]["sha256"].as_str().unwrap(),
            ),
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        5,
        "ydoc.evict",
        json!({ "sessionId": opened["sessionId"] }),
    )
    .await;
    let create =
        json!({ "workspaceId": "ws-rpc-scene-gone", "name": "Ideas", "fromVersionId": "main" });
    let refused = call_error(
        &transport,
        &handle,
        6,
        "versions.createNamed",
        create.clone(),
    )
    .await;
    assert_eq!(refused.message, "ydoc-unsettled-close");

    // A delete that only records what another computer did leaves this drawing here.
    let db = rusqlite::Connection::open(engine_db_path(&scratch).expect("engine database path"))
        .expect("open engine database");
    db.execute_batch(
        "CREATE TEMP TABLE record_only AS SELECT * FROM moments WHERE path = 'board.excalidraw' \
             ORDER BY moment_order DESC LIMIT 1; \
         UPDATE record_only SET moment_order = moment_order + 1000, moment_id = 'record-only', \
             operation = 'delete', sync_record_only = 1; \
         INSERT INTO moments SELECT * FROM record_only;",
    )
    .expect("record another computer's delete");
    let refused = call_error(
        &transport,
        &handle,
        8,
        "versions.createNamed",
        create.clone(),
    )
    .await;
    assert_eq!(refused.message, "ydoc-unsettled-close");
    db.execute("DELETE FROM moments WHERE moment_id = 'record-only'", [])
        .expect("forget it");
    drop(db);

    std::fs::remove_file(scratch.path().join("board.excalidraw")).expect("delete the sketch");
    call(&transport, &handle, 7, "capture.reconcile", json!({})).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut id = 100;
    while call(&transport, &handle, id, "capture.flush", json!({})).await["settled"] != json!(true)
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture never settled"
        );
        id += 1;
    }
    let made = call(&transport, &handle, 500, "versions.createNamed", create).await;
    assert_eq!(made["name"], json!("Ideas"), "{made}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_added_sketch_image_is_stored_saved_and_reopened() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    write_empty_sketch(&scratch);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-scene-put", 1).await;
    let opened = open_sketch(&transport, &handle).await;
    let params = put_image_params(&opened, "image-file", "image/png", &[1, 2, 3, 4]);

    let put = call(&transport, &handle, 3, "ydoc.putSceneAsset", params.clone()).await;
    assert_eq!(put["status"], json!("stored"), "{put}");
    let asset = &put["asset"];
    let file = scratch.path().join(asset["ref"].as_str().expect("ref"));
    assert_eq!(std::fs::read(&file).expect("image file"), [1, 2, 3, 4]);
    // Nothing shows the image until the editor adds it.
    let before = std::fs::read_to_string(scratch.path().join("board.excalidraw")).unwrap();
    assert!(!before.contains("image-file"));
    // Adding it again answers with the same file.
    assert_eq!(
        call(&transport, &handle, 4, "ydoc.putSceneAsset", params).await,
        put
    );

    call(
        &transport,
        &handle,
        5,
        "ydoc.recordUpdate",
        json!({
            "sessionId": opened["sessionId"],
            "expectedLineageClaimId": opened["lineageClaimId"],
            "updateBase64": image_scene_update_with_asset_record(
                "image-file",
                "image/png",
                asset["ref"].as_str().unwrap(),
                asset["sha256"].as_str().unwrap(),
            ),
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        6,
        "ydoc.settle",
        json!({ "sessionId": opened["sessionId"] }),
    )
    .await;
    let saved = std::fs::read_to_string(scratch.path().join("board.excalidraw")).unwrap();
    assert!(saved.contains("data:image/png;base64,AQIDBA=="), "{saved}");
    call(
        &transport,
        &handle,
        7,
        "ydoc.close",
        json!({ "sessionId": opened["sessionId"] }),
    )
    .await;
    let reopened = open_sketch(&transport, &handle).await;
    assert_eq!(reopened["artifactAssets"], json!([asset]));

    // Someone deletes the image's file, then adds the same image again.
    std::fs::remove_file(&file).expect("delete image file");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    let mut id = 100;
    while call(&transport, &handle, id, "capture.flush", json!({})).await["settled"] != json!(true)
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture never settled"
        );
        id += 1;
    }
    let again = call(
        &transport,
        &handle,
        500,
        "ydoc.putSceneAsset",
        put_image_params(&reopened, "image-file", "image/png", &[1, 2, 3, 4]),
    )
    .await;
    assert_eq!(again["asset"]["ref"], asset["ref"], "{again}");
    call(
        &transport,
        &handle,
        501,
        "ydoc.settle",
        json!({ "sessionId": reopened["sessionId"] }),
    )
    .await;
    let saved = std::fs::read_to_string(scratch.path().join("board.excalidraw")).unwrap();
    assert!(saved.contains("data:image/png;base64,AQIDBA=="), "{saved}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sketch_image_is_refused_before_the_sketch_could_not_be_saved() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    write_empty_sketch(&scratch);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-scene-limit", 1).await;
    let opened = open_sketch(&transport, &handle).await;
    let limit = dohc_engine_domain::MAX_TEXT_BYTES;

    let refused = call(
        &transport,
        &handle,
        3,
        "ydoc.putSceneAsset",
        put_image_params(&opened, "large", "image/png", &vec![7; limit / 4 * 3]),
    )
    .await;
    assert_eq!(refused["status"], json!("tooLarge"), "{refused}");
    assert_eq!(refused["limitBytes"], json!(limit));
    assert!(refused["actualBytes"].as_u64().unwrap() > limit as u64);
    assert!(!scratch.path().join("assets").exists());

    // An image stored a moment ago and not added yet counts too.
    let mut beside_another = put_image_params(&opened, "beside", "image/png", &[8; 16 * 1024]);
    beside_another["reservedBytes"] = json!(limit - 16 * 1024);
    let refused = call(&transport, &handle, 8, "ydoc.putSceneAsset", beside_another).await;
    assert_eq!(refused["status"], json!("tooLarge"), "{refused}");

    // The largest image it accepts still saves.
    let fits = vec![7_u8; (limit - 8 * 1024) / 4 * 3];
    let put = call(
        &transport,
        &handle,
        4,
        "ydoc.putSceneAsset",
        put_image_params(&opened, "image-file", "image/png", &fits),
    )
    .await;
    assert_eq!(put["status"], json!("stored"));
    call(
        &transport,
        &handle,
        5,
        "ydoc.recordUpdate",
        json!({
            "sessionId": opened["sessionId"],
            "expectedLineageClaimId": opened["lineageClaimId"],
            "updateBase64": image_scene_update_with_asset_record(
                "image-file",
                "image/png",
                put["asset"]["ref"].as_str().unwrap(),
                put["asset"]["sha256"].as_str().unwrap(),
            ),
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        6,
        "ydoc.settle",
        json!({ "sessionId": opened["sessionId"] }),
    )
    .await;
    assert!(
        std::fs::metadata(scratch.path().join("board.excalidraw"))
            .unwrap()
            .len()
            <= limit as u64
    );
    // The Sketch is full, so even a small second image is refused.
    let second = call(
        &transport,
        &handle,
        7,
        "ydoc.putSceneAsset",
        put_image_params(&opened, "small", "image/png", &[8; 16 * 1024]),
    )
    .await;
    assert_eq!(second["status"], json!("tooLarge"), "{second}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_a_current_sketch_session_can_store_an_image() {
    let scratch = ScratchDir::new().expect("scratch");
    write_file(scratch.path(), "note.txt", b"note");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    write_empty_sketch(&scratch);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-scene-refuse", 1).await;
    let note = call(
        &transport,
        &handle,
        3,
        "ydoc.open",
        json!({ "versionId": "main", "path": "note.txt", "contentKind": "plaintext" }),
    )
    .await;
    let opened = open_sketch(&transport, &handle).await;
    let mut stale = put_image_params(&opened, "image", "image/png", &[1]);
    stale["expectedLineageClaimId"] = json!("another-lineage");
    let mut elsewhere = put_image_params(&opened, "image", "image/png", &[1]);
    elsewhere["path"] = json!("notes/chosen.png");
    for (case, params, message) in [
        (
            "a note",
            put_image_params(&note, "image", "image/png", &[1]),
            Some("ydoc-scene-asset-unsupported"),
        ),
        ("an earlier lineage", stale, Some("ydoc-lineage-stale")),
        ("a chosen path", elsewhere, None),
        (
            "a file that is no image",
            put_image_params(&opened, "image", "text/html", &[1]),
            None,
        ),
    ] {
        let error = call_error(&transport, &handle, 4, "ydoc.putSceneAsset", params).await;
        assert_eq!(error.code, ErrorCode::InvalidParams, "{case}: {error:?}");
        if let Some(message) = message {
            assert_eq!(error.message, message, "{case}");
        }
    }
    assert!(!scratch.path().join("assets").exists());
}

async fn moment_count_for_object(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    object_id: &str,
) -> usize {
    call(
        transport,
        handle,
        id,
        "moments.list",
        json!({ "objectId": object_id, "limit": 100 }),
    )
    .await["moments"]
        .as_array()
        .expect("moments")
        .len()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ydoc_open_rejects_secret_paths() {
    let scratch = ScratchDir::new().expect("scratch");
    write_file(scratch.path(), ".env.local", b"TOKEN=secret\n");

    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(service);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-ydoc-secret", 1).await;

    let error = transport
        .call(
            RequestContext::unbounded(),
            request(
                2,
                "ydoc.open",
                Some(handle),
                json!({
                    "versionId": "main",
                    "path": ".env.local",
                    "contentKind": "plaintext"
                }),
            ),
        )
        .await
        .expect_err("a secret path must never enter a plaintext Y.Doc session");

    assert_eq!(error.code, ErrorCode::InvalidParams);
    assert_eq!(error.message, "invalid Y.Doc path");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn daemon_ydoc_sessions_settle_suppress_capture_and_roundtrip() {
    let scratch = ScratchDir::new().expect("scratch");
    write_file(scratch.path(), "notes/live.md", b"before");
    write_file(scratch.path(), "notes/race.md", b"race base");
    write_file(
        scratch.path(),
        "binary.png",
        &[0x89, 0x50, 0x4e, 0x47, 0x00, 0xff],
    );

    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(Arc::clone(&service));
    let handle = open_workspace(&transport, &scratch, "ws-rpc-ydoc", 1).await;

    let opened = call(
        &transport,
        &handle,
        2,
        "ydoc.open",
        json!({
            "versionId": "main",
            "path": "notes/live.md",
            "contentKind": "plaintext"
        }),
    )
    .await;
    assert_eq!(opened["lineage"], json!("absent"));
    // A captured file: no CRDT lineage yet, but the version has a snapshot for
    // the path. The open consumer keys its refusal on `head`, not on `lineage`
    // — reading `lineage` here would refuse every ordinary first open.
    assert_eq!(opened["head"], json!("present"));
    assert_eq!(opened["seedContent"], json!("before"));
    let session_id = opened["sessionId"].as_str().expect("session id");
    let object_id = opened["objectId"].as_str().expect("object id");
    assert!(session_id.starts_with("ydoc-"));
    // ydoc-<pid:x>-<boot_ms:x>-<seq:016x>: the epoch keeps ids unique
    // across daemon lifetimes (they seed persisted idempotency keys).
    assert!(
        session_id
            .rsplit('-')
            .next()
            .is_some_and(|seq| seq.len() == 16 && seq.chars().all(|c| c.is_ascii_hexdigit()))
    );

    let busy = transport
        .call(
            RequestContext::unbounded(),
            request(
                3,
                "ydoc.open",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": "notes/live.md" }),
            ),
        )
        .await
        .expect_err("a second live lease must refuse");
    assert_eq!(busy.code, ErrorCode::InvalidParams);
    assert_eq!(busy.message, "ydoc-session-busy");

    let before_moments = moment_count_for_object(&transport, &handle, 5, object_id).await;
    let recorded = call(
        &transport,
        &handle,
        6,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": session_id,
            "updateBase64": plaintext_update("settled text")
        }),
    )
    .await;
    assert_eq!(recorded["seq"], json!(1));
    assert_eq!(recorded["deduped"], json!(false));
    let settled = call(
        &transport,
        &handle,
        7,
        "ydoc.settle",
        json!({ "sessionId": session_id, "summary": "RPC-C settle" }),
    )
    .await;
    assert_eq!(settled["content"], json!("settled text"));
    assert_eq!(settled["projection"]["contentKind"], json!("plaintext"));
    assert_eq!(settled["projection"]["destructive"], json!(false));
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/live.md")).expect("materialized"),
        "settled text"
    );
    assert!(
        std::fs::read_dir(scratch.path().join("notes"))
            .expect("notes dir")
            .all(|entry| !entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .ends_with(".conflict")),
        "settling over an existing file must not create a spurious conflict"
    );
    let fetched = call(
        &transport,
        &handle,
        8,
        "moments.get",
        json!({ "momentId": settled["momentId"] }),
    )
    .await;
    assert_eq!(fetched["afterText"], json!("settled text"));

    // Keep the watcher's pre-settle manifest so it observes the Changed write.
    write_file(
        scratch.path(),
        "notes/scan-confirmed.md",
        b"capture barrier",
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut id = 2_000_000;
    let flushed = loop {
        id += 1;
        let flushed = call(&transport, &handle, id, "capture.flush", json!({})).await;
        id += 1;
        let listed = call(
            &transport,
            &handle,
            id,
            "versionedText.list",
            json!({ "versionId": "main" }),
        )
        .await;
        if listed["files"]
            .as_array()
            .expect("files")
            .iter()
            .any(|file| file["path"] == json!("notes/scan-confirmed.md"))
            && flushed["settled"] == json!(true)
        {
            break flushed;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture never settled after observing the post-settle sibling"
        );
        tokio::task::yield_now().await;
    };
    assert_eq!(flushed["settled"], json!(true));
    let after_moments = moment_count_for_object(&transport, &handle, 10, object_id).await;
    assert_eq!(after_moments, before_moments + 1);
    // Without settlement's suppression registration, the live lease defers
    // the Changed ingest and capture cannot settle at the barrier above.
    // Successful suppression must also preserve the Y.Doc's ownership.
    let head = call(
        &transport,
        &handle,
        91,
        "versionedText.read",
        json!({ "versionId": "main", "path": "notes/live.md" }),
    )
    .await;
    assert_eq!(
        head["metadataOrigin"],
        json!("ydoc"),
        "capture must not claim the daemon's own settlement write"
    );

    call(
        &transport,
        &handle,
        11,
        "ydoc.close",
        json!({ "sessionId": session_id, "settle": false }),
    )
    .await;
    let reopened = call(
        &transport,
        &handle,
        12,
        "ydoc.open",
        json!({ "versionId": "main", "path": "notes/live.md" }),
    )
    .await;
    assert_eq!(reopened["lineage"], json!("absent"));
    assert_eq!(reopened["seedContent"], json!("settled text"));
    let reopened_session = reopened["sessionId"].as_str().expect("reopened session");
    let reseeded = call(
        &transport,
        &handle,
        13,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": reopened_session,
            "updateBase64": plaintext_update("settled text")
        }),
    )
    .await;
    assert_eq!(reseeded["seq"], json!(1));
    let (_resync, resync_state) = call_ydoc_with_blob(
        service.as_ref(),
        &handle,
        32,
        "ydoc.resync",
        json!({ "sessionId": reopened_session }),
    )
    .await;
    // Apply the resync state to prove the durable lineage now carries the
    // re-seeded settled content. Equality with an empty state cannot pass.
    let resynced_doc = Ydoc::wire();
    resynced_doc
        .apply(&resync_state)
        .expect("resync state applies");
    assert_eq!(resynced_doc.plaintext_string(), "settled text");
    call(
        &transport,
        &handle,
        14,
        "ydoc.close",
        json!({ "sessionId": reopened_session }),
    )
    .await;

    let rich = call(
        &transport,
        &handle,
        15,
        "ydoc.open",
        json!({
            "versionId": "main",
            "path": "notes/rich.md",
            "contentKind": "richdoc"
        }),
    )
    .await;
    let rich_session = rich["sessionId"].as_str().expect("rich session");
    // Richdoc settles: the body fragment projects to markdown, and the
    // settle materializes the .md like plaintext does.
    let rich_update = {
        let doc = Ydoc::wire();
        base64::engine::general_purpose::STANDARD
            .encode(doc.richdoc_append_paragraph("Rich settled body."))
    };
    let recorded = call(
        &transport,
        &handle,
        16,
        "ydoc.recordUpdate",
        json!({ "expectedLineageClaimId": null, "sessionId": rich_session, "updateBase64": rich_update }),
    )
    .await;
    assert_eq!(recorded["seq"], json!(1));
    let rich_settled = call(
        &transport,
        &handle,
        17,
        "ydoc.settle",
        json!({ "sessionId": rich_session }),
    )
    .await;
    let rich_markdown = rich_settled["content"].as_str().expect("rich markdown");
    assert!(
        rich_markdown.contains("Rich settled body."),
        "richdoc settle must project the body fragment, got {rich_markdown:?}"
    );
    let rich_on_disk = std::fs::read_to_string(scratch.path().join("notes/rich.md"))
        .expect("richdoc settle materializes notes/rich.md");
    assert!(
        rich_on_disk.contains("Rich settled body."),
        "materialized .md must carry the settled body, got {rich_on_disk:?}"
    );
    call(
        &transport,
        &handle,
        19,
        "ydoc.close",
        json!({ "sessionId": rich_session }),
    )
    .await;
    // The default close settled the richdoc, so the local-only lineage prunes
    // exactly like plaintext (the workspace file is the artifact): a reopen must reseed
    // from the settled markdown, not resume a persisted CRDT — a persisted
    // closed CRDT would shadow any external .md edit made while closed.
    let rich_reopened = call(
        &transport,
        &handle,
        20,
        "ydoc.open",
        json!({
            "versionId": "main",
            "path": "notes/rich.md",
            "contentKind": "richdoc"
        }),
    )
    .await;
    assert_eq!(rich_reopened["lineage"], json!("absent"));
    let reseed = rich_reopened["seedContent"].as_str().expect("rich reseed");
    assert!(
        reseed.contains("Rich settled body."),
        "reopen must reseed from the settled artifact, got {reseed:?}"
    );
    call(
        &transport,
        &handle,
        21,
        "ydoc.close",
        json!({ "sessionId": rich_reopened["sessionId"].as_str().expect("reopened session") }),
    )
    .await;

    // A bare local marker does not own its content kind: a kindless open
    // (plaintext default) whose session settled and pruned leaves only a
    // remembered default behind — the 2026-07 desktop outage minted exactly
    // these for rich .md paths. An explicit richdoc reopen must win and
    // rewrite the marker, or the poisoned default silently rebinds the doc
    // to plaintext forever (empty editor over a non-empty file).
    let poisoned = call(
        &transport,
        &handle,
        22,
        "ydoc.open",
        json!({ "versionId": "main", "path": "notes/poisoned.md" }),
    )
    .await;
    assert_eq!(poisoned["contentKind"], json!("plaintext"));
    let poisoned_session = poisoned["sessionId"].as_str().expect("poisoned session");
    call(
        &transport,
        &handle,
        23,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": poisoned_session,
            "updateBase64": plaintext_update("poisoned default body")
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        24,
        "ydoc.settle",
        json!({ "sessionId": poisoned_session }),
    )
    .await;
    call(
        &transport,
        &handle,
        25,
        "ydoc.close",
        json!({ "sessionId": poisoned_session }),
    )
    .await;
    let recovered = call(
        &transport,
        &handle,
        26,
        "ydoc.open",
        json!({
            "versionId": "main",
            "path": "notes/poisoned.md",
            "contentKind": "richdoc"
        }),
    )
    .await;
    assert_eq!(
        recovered["contentKind"],
        json!("richdoc"),
        "an explicit kind must override a bare marker's remembered default"
    );
    assert_eq!(recovered["lineage"], json!("absent"));
    assert_eq!(recovered["seedContent"], json!("poisoned default body"));
    call(
        &transport,
        &handle,
        27,
        "ydoc.close",
        json!({ "sessionId": recovered["sessionId"].as_str().expect("recovered session") }),
    )
    .await;

    let binary = transport
        .call(
            RequestContext::unbounded(),
            request(
                18,
                "ydoc.open",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": "binary.png" }),
            ),
        )
        .await
        .expect_err("binary heads cannot open as Y.Doc text");
    assert_eq!(binary.code, ErrorCode::InvalidParams);

    let isolated = call(
        &transport,
        &handle,
        23,
        "ydoc.open",
        json!({ "versionId": "main", "path": "notes/isolated.md" }),
    )
    .await;
    let isolated_session = isolated["sessionId"].as_str().expect("isolated session");
    let other = ScratchDir::new().expect("other scratch");
    write_file(other.path(), "bootstrap.md", b"other");
    let other_handle = open_workspace(&transport, &other, "ws-rpc-ydoc-other", 24).await;
    let cross_workspace = transport
        .call(
            RequestContext::unbounded(),
            request(
                25,
                "ydoc.resync",
                Some(other_handle.clone()),
                json!({ "sessionId": isolated_session }),
            ),
        )
        .await
        .expect_err("session ids are workspace scoped");
    assert_eq!(cross_workspace.message, "ydoc-session-not-found");
    // workspace.close drops every bound session and therefore its lease.
    call(&transport, &handle, 26, "workspace.close", json!({})).await;
    let reopened_handle = open_workspace(&transport, &scratch, "ws-rpc-ydoc", 27).await;
    let after_workspace_close = call(
        &transport,
        &reopened_handle,
        28,
        "ydoc.open",
        json!({ "versionId": "main", "path": "notes/isolated.md" }),
    )
    .await;
    call(
        &transport,
        &reopened_handle,
        29,
        "ydoc.close",
        json!({ "sessionId": after_workspace_close["sessionId"] }),
    )
    .await;
    call(
        &transport,
        &reopened_handle,
        30,
        "workspace.close",
        json!({}),
    )
    .await;
    call(&transport, &other_handle, 31, "workspace.close", json!({})).await;
}

/// Settle `session_id` and require the engine to refuse it without writing
/// `path`, which was deleted outside dohc.
async fn assert_settle_refuses_over_deleted_file(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    scratch: &ScratchDir,
    id: u64,
    path: &str,
    session_id: &str,
) {
    let refused = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            id,
            "ydoc.settle",
            Some(handle.clone()),
            json!({ "sessionId": session_id, "summary": "type" }),
        ),
    )
    .await
    .expect_err("a settle over a file deleted outside dohc must refuse");
    assert_eq!(refused.message, "conflict-stale-target", "{path}");
    assert!(
        !scratch.path().join(path).exists(),
        "the refused settle must not write {path} back"
    );
}

/// Open a session that continues `object_id` at `path`, as the desktop's
/// replacement does after the engine restarts, and type into it. The
/// replacement finds no head: capture retires a recorded head once no session
/// holds it, and New File's head was never recorded.
async fn open_continuation_and_type(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    path: &str,
    object_id: &Value,
) -> String {
    let opened = call(
        transport,
        handle,
        id,
        "ydoc.open",
        json!({
            "versionId": "main",
            "path": path,
            "contentKind": "plaintext",
            "expectedObjectId": object_id
        }),
    )
    .await;
    assert_eq!(opened["head"], json!("absent"), "{path}");
    let session_id = opened["sessionId"].as_str().expect("session id").to_owned();
    call(
        transport,
        handle,
        id + 1,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": session_id,
            "updateBase64": plaintext_update("typed after the restart ")
        }),
    )
    .await;
    session_id
}

/// Require that capture has retired `path`, deleted outside dohc.
async fn assert_retired(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    path: &str,
) {
    // The watcher reports ready only after the startup scan's changes have
    // applied, and that scan retires a file deleted while the engine was down.
    let retired = call(
        transport,
        handle,
        id,
        "versionedText.read",
        json!({ "versionId": "main", "path": path }),
    )
    .await;
    assert_eq!(retired["text"], Value::Null, "capture must retire {path}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_replacement_after_a_restart_does_not_recreate_a_file_whose_write_went_unreported() {
    const WS: &str = "ws-rpc-ydoc-unreported-write";
    const SETTLED: &str = "notes/settled.md";
    const CLOSED: &str = "notes/closed.md";
    const DRAFT: &str = "notes/draft.md";
    const RETIRED: &str = "notes/retired.md";
    const DRAWING: &str = "drawings/kept.excalidraw";
    let scratch = ScratchDir::new().expect("scratch");
    let drawing = serde_json::to_string(&json!({
        "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
        "elements": [{ "id": "box", "type": "rectangle", "version": 1, "versionNonce": 1,
            "isDeleted": false, "x": 0, "y": 0, "width": 10, "height": 10, "index": "a0" }],
        "appState": {},
        "files": {}
    }))
    .expect("scene");
    write_file(scratch.path(), DRAWING, drawing.as_bytes());
    let open_drawing = json!({ "versionId": "main", "path": DRAWING, "contentKind": "scene",
        "seedFromArtifact": true });
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, WS, 1).await;

    let mut sessions = BTreeMap::new();
    for (id, path) in (10..).step_by(10).zip([SETTLED, CLOSED, DRAFT, RETIRED]) {
        let opened = call(
            &transport,
            &handle,
            id,
            "ydoc.open",
            json!({ "versionId": "main", "path": path, "contentKind": "plaintext" }),
        )
        .await;
        assert_eq!(opened["head"], json!("absent"), "{path}");
        assert_eq!(opened["lineage"], json!("absent"), "{path}");
        call(
            &transport,
            &handle,
            id + 1,
            "ydoc.recordUpdate",
            json!({
                "expectedLineageClaimId": null,
                "sessionId": opened["sessionId"],
                "updateBase64": plaintext_update("typed before the restart ")
            }),
        )
        .await;
        sessions.insert(path, opened);
    }
    for (id, path) in (100..).zip([SETTLED, RETIRED]) {
        let written = call(
            &transport,
            &handle,
            id,
            "ydoc.settle",
            json!({ "sessionId": sessions[path]["sessionId"], "summary": "type" }),
        )
        .await;
        assert_eq!(written["materialized"], json!(true), "{path}");
    }
    call(
        &transport,
        &handle,
        110,
        "ydoc.close",
        json!({ "sessionId": sessions[CLOSED]["sessionId"] }),
    )
    .await;
    for (id, path) in (120..).zip([SETTLED, DRAFT, RETIRED]) {
        call(
            &transport,
            &handle,
            id,
            "ydoc.evict",
            json!({ "sessionId": sessions[path]["sessionId"] }),
        )
        .await;
    }
    let drawn = call(&transport, &handle, 130, "ydoc.open", open_drawing.clone()).await;
    assert_eq!(drawn["head"], json!("present"));
    call(
        &transport,
        &handle,
        131,
        "ydoc.evict",
        json!({ "sessionId": drawn["sessionId"] }),
    )
    .await;
    call(&transport, &handle, 140, "workspace.close", json!({})).await;
    drop(transport);
    let written = [SETTLED, CLOSED, RETIRED, DRAWING];
    for path in written {
        std::fs::remove_file(scratch.path().join(path)).expect("delete while dohc is down");
    }

    let restarted = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&restarted, &scratch, WS, 200).await;
    for (id, path) in (300..).zip(written) {
        assert_retired(&restarted, &handle, id, path).await;
    }

    for (id, path) in (400..).step_by(10).zip([SETTLED, CLOSED]) {
        let session_id =
            open_continuation_and_type(&restarted, &handle, id, path, &sessions[path]["objectId"])
                .await;
        assert_settle_refuses_over_deleted_file(
            &restarted,
            &handle,
            &scratch,
            id + 2,
            path,
            &session_id,
        )
        .await;
        call(
            &restarted,
            &handle,
            id + 3,
            "ydoc.evict",
            json!({ "sessionId": session_id }),
        )
        .await;
    }

    let resumed = call(&restarted, &handle, 450, "ydoc.open", open_drawing).await;
    assert_eq!(resumed["head"], json!("absent"));
    assert_eq!(resumed["lineage"], json!("existing"));
    let resumed = resumed["sessionId"].as_str().expect("session id");
    assert_settle_refuses_over_deleted_file(&restarted, &handle, &scratch, 451, DRAWING, resumed)
        .await;
    call(
        &restarted,
        &handle,
        452,
        "ydoc.evict",
        json!({ "sessionId": resumed }),
    )
    .await;

    let draft = open_continuation_and_type(
        &restarted,
        &handle,
        500,
        DRAFT,
        &sessions[DRAFT]["objectId"],
    )
    .await;
    let fresh = call(
        &restarted,
        &handle,
        510,
        "ydoc.open",
        json!({ "versionId": "main", "path": RETIRED, "contentKind": "plaintext" }),
    )
    .await;
    assert_eq!(fresh["head"], json!("absent"));
    assert_eq!(fresh["lineage"], json!("absent"));
    let fresh = fresh["sessionId"].as_str().expect("session id");
    call(
        &restarted,
        &handle,
        511,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": fresh,
            "updateBase64": plaintext_update("a new document ")
        }),
    )
    .await;
    for (id, (path, session_id)) in (520..)
        .step_by(10)
        .zip([(DRAFT, draft.as_str()), (RETIRED, fresh)])
    {
        let created = call(
            &restarted,
            &handle,
            id,
            "ydoc.settle",
            json!({ "sessionId": session_id, "summary": "type" }),
        )
        .await;
        assert_eq!(created["materialized"], json!(true), "{path}");
        assert!(scratch.path().join(path).exists(), "{path} was created");
        call(
            &restarted,
            &handle,
            id + 1,
            "ydoc.close",
            json!({ "sessionId": session_id }),
        )
        .await;
    }
    call(&restarted, &handle, 600, "workspace.close", json!({})).await;
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settle_recovers_after_a_transient_replace_failure() {
    use std::os::windows::fs::OpenOptionsExt;

    let scratch = ScratchDir::new().expect("scratch");
    write_file(scratch.path(), "notes/seed.md", b"seed");

    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(service);
    let handle = open_workspace(&transport, &scratch, "ws-rpc-ydoc-transient", 1).await;

    let opened = call(
        &transport,
        &handle,
        2,
        "ydoc.open",
        json!({
            "versionId": "main",
            "path": "notes/locked.md",
            "contentKind": "plaintext"
        }),
    )
    .await;
    let session_id = opened["sessionId"].as_str().expect("session id");

    let doc = Ydoc::wire();
    let first =
        base64::engine::general_purpose::STANDARD.encode(doc.plaintext_insert(0, "locked v1"));
    call(
        &transport,
        &handle,
        3,
        "ydoc.recordUpdate",
        json!({ "expectedLineageClaimId": null, "sessionId": session_id, "updateBase64": first }),
    )
    .await;
    call(
        &transport,
        &handle,
        4,
        "ydoc.settle",
        json!({ "sessionId": session_id, "summary": "v1" }),
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/locked.md")).expect("v1 on disk"),
        "locked v1"
    );

    // Hold the target with NO sharing: the settle's atomic replace hits
    // sharing violations until its bounded retry budget exhausts (FileLocked),
    // after the settle transaction committed the new head.
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(scratch.path().join("notes/locked.md"))
        .expect("exclusive lock");

    let second = base64::engine::general_purpose::STANDARD.encode(doc.plaintext_insert(0, "v2 "));
    call(
        &transport,
        &handle,
        5,
        "ydoc.recordUpdate",
        json!({ "expectedLineageClaimId": null, "sessionId": session_id, "updateBase64": second }),
    )
    .await;
    let failed = transport
        .call(
            RequestContext::unbounded(),
            request(
                6,
                "ydoc.settle",
                Some(handle.clone()),
                json!({ "sessionId": session_id, "summary": "v2 blocked" }),
            ),
        )
        .await
        .expect_err("a locked target must fail the settle");
    // The wire names the lock and carries the retry contract: the
    // client retries this settle with backoff, so the write lands when the
    // external handle releases instead of on the next unrelated settle.
    assert_eq!(failed.code, ErrorCode::Overloaded);
    assert_eq!(failed.message, "file-locked");
    // The settle committed (marker matches the projection) but the job is
    // still pending and the disk holds the old bytes: a prune-close now
    // would discard the CRDT with the artifact never replaced. Mutation
    // check: drop the pending-job probe from `close_session`'s prune guard
    // — this close succeeds and the retry below fails on a dead session.
    let prune_refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                60,
                "ydoc.close",
                Some(handle.clone()),
                json!({ "sessionId": session_id, "settle": false }),
            ),
        )
        .await
        .expect_err("prune-close must refuse while the settle job is pending");
    assert_eq!(prune_refused.code, ErrorCode::InvalidParams);
    assert_eq!(prune_refused.message, "ydoc-unsettled-close");
    drop(lock);
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/locked.md")).expect("still v1"),
        "locked v1",
        "the failed replace must leave the old bytes"
    );

    // Mutation check: restore the prior-marker rollback (settle_seq/
    // last_settled_sha = prior) in ydoc_settle_on_store's transient-Err arm to
    // bring the bug back — the durable expectation then trails the committed
    // head and this retry refuses ConflictStaleTarget forever.
    let retried = call(
        &transport,
        &handle,
        7,
        "ydoc.settle",
        json!({ "sessionId": session_id, "summary": "v2 retry" }),
    )
    .await;
    assert_eq!(retried["content"], json!("v2 locked v1"));
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/locked.md")).expect("v2 on disk"),
        "v2 locked v1",
        "the retry must replay the pending materialization"
    );

    call(
        &transport,
        &handle,
        8,
        "ydoc.close",
        json!({ "sessionId": session_id }),
    )
    .await;
    call(&transport, &handle, 9, "workspace.close", json!({})).await;
}

/// Poll capture until the head for `path` holds exactly `text`. One sleep plus
/// one flush cannot carry that proof: a watcher that has not queued the write
/// yet makes the flush report quiescence.
async fn wait_for_captured_head(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    path: &str,
    text: &str,
    id_base: u64,
) -> Value {
    let mut head = Value::Null;
    for attempt in 0..40 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        call(
            transport,
            handle,
            id_base + attempt * 2,
            "capture.flush",
            json!({}),
        )
        .await;
        head = call(
            transport,
            handle,
            id_base + attempt * 2 + 1,
            "versionedText.read",
            json!({ "versionId": "main", "path": path }),
        )
        .await;
        if head["text"] == json!(text) {
            return head;
        }
    }
    panic!("capture never ingested {path} as {text:?}; last head: {head}");
}

/// A session that can neither settle nor prune evicts, and the reopen
/// resurrects its edits.
///
/// The desktop reaches this on two populations `captureOnePath` never captures
/// — a policy-excluded path, and a file between the 128 KiB capture limit and
/// the 2 MiB editor limit. The daemon has no policy notion at `ydoc.open`, so
/// this stages the state those two share and nothing else: a dirty local-only
/// lineage whose head does not hold its bytes, which no capture will ever fix.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_uncoverable_dirty_session_evicts_and_the_reopen_resurrects_it() {
    const PATH: &str = "notes/evict.md";

    let scratch = ScratchDir::new().expect("scratch");
    write_file(scratch.path(), PATH, b"base");

    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(service);
    let handle = open_workspace(&transport, &scratch, "ws-665-b", 1).await;
    wait_for_captured_head(&transport, &handle, PATH, "base", 1_000).await;

    let opened = call(
        &transport,
        &handle,
        2,
        "ydoc.open",
        json!({ "versionId": "main", "path": PATH, "contentKind": "plaintext" }),
    )
    .await;
    let session_id = opened["sessionId"].as_str().expect("session id").to_owned();
    call(
        &transport,
        &handle,
        3,
        "ydoc.recordUpdate",
        json!({ "expectedLineageClaimId": null, "sessionId": session_id, "updateBase64": plaintext_update("what the user typed") }),
    )
    .await;

    // The prune still refuses, and it must: the head holds "base" and the
    // document holds what the user typed, so pruning would discard the only
    // copy of it. Part A widened the guard's PROOF, not its verdict.
    let refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                4,
                "ydoc.close",
                Some(handle.clone()),
                json!({ "sessionId": session_id, "settle": false }),
            ),
        )
        .await
        .expect_err("a head holding other bytes cannot cover this prune");
    assert_eq!(refused.message, "ydoc-unsettled-close");

    // And the refused close reinserted the session, so the retry's open is
    // still locked out. Without an evict this is where the document stays.
    let busy = transport
        .call(
            RequestContext::unbounded(),
            request(
                5,
                "ydoc.open",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": PATH, "contentKind": "plaintext" }),
            ),
        )
        .await
        .expect_err("the refused close holds the lease");
    assert_eq!(busy.message, "ydoc-session-busy");

    let evicted = call(
        &transport,
        &handle,
        6,
        "ydoc.evict",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(evicted["evicted"], json!(true));

    // An id the daemon does not hold is still a refusal, so a caller can never
    // read "evicted" for a session that is somebody else's.
    let unknown = transport
        .call(
            RequestContext::unbounded(),
            request(
                7,
                "ydoc.evict",
                Some(handle.clone()),
                json!({ "sessionId": "no-such-session" }),
            ),
        )
        .await
        .expect_err("an unknown session id must refuse");
    assert_eq!(unknown.code, ErrorCode::InvalidParams);
    assert_eq!(unknown.message, "ydoc-session-not-found");

    let reopened = call(
        &transport,
        &handle,
        8,
        "ydoc.open",
        json!({ "versionId": "main", "path": PATH, "contentKind": "plaintext" }),
    )
    .await;
    assert_eq!(
        reopened["lineage"],
        json!("existing"),
        "the evicted lineage survives — an evict settles nothing and prunes nothing"
    );
    let settled = call(
        &transport,
        &handle,
        9,
        "ydoc.settle",
        json!({
            "sessionId": reopened["sessionId"].as_str().expect("session id"),
            "summary": "after the evict",
        }),
    )
    .await;
    assert_eq!(settled["content"], json!("what the user typed"));
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(PATH)).expect("on disk"),
        "what the user typed"
    );

    call(
        &transport,
        &handle,
        10,
        "ydoc.close",
        json!({
            "sessionId": reopened["sessionId"].as_str().expect("session id"),
            "settle": false,
        }),
    )
    .await;
    call(&transport, &handle, 11, "workspace.close", json!({})).await;
}

const CLOSE_WINNER_WORKSPACE_ID: &str = "ws-rpc-ydoc-close-winner";
const CLOSE_WINNER_PATH: &str = "notes/shared.md";

/// A settled note whose lineage another device replaced while its session
/// was open: that device's base and an edit on it wait behind the session.
struct QueuedWinner {
    scratch: ScratchDir,
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    session_id: String,
}

async fn queue_winning_lineage_behind_session(winner_seed: &str) -> QueuedWinner {
    const WORKSPACE_ID: &str = CLOSE_WINNER_WORKSPACE_ID;
    const PATH: &str = CLOSE_WINNER_PATH;

    let scratch = ScratchDir::new().expect("scratch");
    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(service);
    let handle = open_workspace(&transport, &scratch, WORKSPACE_ID, 1).await;
    let db_path = engine_db_path(&scratch).expect("engine database path");
    let connection = rusqlite::Connection::open(&db_path).expect("open engine database");
    connection
        .execute(
            "INSERT INTO sync_identity \
             (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
             VALUES (?1, 'local-origin', 'epoch', 'stream', 1)",
            [WORKSPACE_ID],
        )
        .expect("seed sync identity");
    connection
        .execute(
            "INSERT INTO sync_relay_push_state (workspace_id, origin_id, pushed_seq) \
             VALUES (?1, 'local-origin', 0)",
            [WORKSPACE_ID],
        )
        .expect("enable sync");

    let opened = call(
        &transport,
        &handle,
        2,
        "ydoc.open",
        json!({ "versionId": "main", "path": PATH, "contentKind": "plaintext" }),
    )
    .await;
    let session_id = opened["sessionId"].as_str().expect("session id");
    let object_id = opened["objectId"].as_str().expect("object id");
    call(
        &transport,
        &handle,
        3,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": session_id,
            "updateBase64": plaintext_update("loser from B"),
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        4,
        "ydoc.settle",
        json!({ "sessionId": session_id }),
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(scratch.path().join(PATH)).expect("loser on disk"),
        "loser from B"
    );

    let key = DocKey::new(WORKSPACE_ID, "main", object_id).expect("document key");
    let mut store = EngineStore::open(&db_path, 2).expect("open fixture store");
    let persisted = dohc_engine_collab::load_persisted(&store, &key)
        .expect("load losing lineage")
        .expect("losing lineage exists");
    let loser_base = persisted.doc.encode_full_state();
    let loser_origin = persisted.marker.base_origin_id.expect("local base origin");
    let loser_seq = persisted
        .marker
        .base_origin_seq
        .expect("local base sequence");
    assert!(matches!(
        dohc_engine_collab::claim_base_at_relay(
            &mut store,
            &key,
            ContentKind::Plaintext,
            &loser_base,
            &BaseRelayCoordinate::new(loser_origin, loser_seq, 20).expect("loser coordinate"),
            &NoFaults,
            20,
        ),
        Ok(TxnOutcome::Committed(ClaimOutcome::Resumed))
    ));

    let winner = Ydoc::wire();
    winner.plaintext_insert(0, winner_seed);
    let winner_base = winner.encode_full_state();
    let winner_claim = store.put_binary_blob(&winner_base).expect("winner blob");
    let foreign = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WORKSPACE_ID.to_owned(),
        origin_id: "winner-origin".to_owned(),
        origin_seq: 0,
        relay_seq: Some(10),
        op_kind: "ydoc.update".to_owned(),
        payload: json!({
            "versionId": "main",
            "objectId": object_id,
            "path": PATH,
            "contentKind": "plaintext",
            "updateBlobSha256": winner_claim.clone(),
            "lineageClaimId": winner_claim.clone(),
            "isBaseState": true,
        }),
        recorded_at_ms: 30,
    };
    let applied = apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &foreign,
        &NoFaults,
        &AlwaysLive,
    )
    .expect("queue winning base behind live session");
    assert!(
        matches!(applied, dohc_engine_sync::ApplyOutcome { primary: dohc_engine_sync::ApplyDisposition::Applied(result), refusals: ref outcome_refusals, sharing_declined: ref outcome_sharing_declined, } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() && (result.deferred)),
        "the winning base must start deferred behind the live session"
    );
    // Equal seeds can replace a lineage without a conflict. Its queued edit
    // must still change the file before close returns.
    let delta = winner.plaintext_insert(winner_seed.len() as u32, " plus remote edit");
    let delta_sha = store.put_binary_blob(&delta).expect("winner delta blob");
    let mut update = foreign.clone();
    update.origin_seq = 1;
    update.relay_seq = Some(11);
    update.payload["updateBlobSha256"] = json!(delta_sha);
    update.payload["isBaseState"] = json!(false);
    let applied = apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &update,
        &NoFaults,
        &AlwaysLive,
    )
    .expect("queue winning delta behind live session");
    assert!(matches!(
        applied,
        dohc_engine_sync::ApplyOutcome {
            primary: dohc_engine_sync::ApplyDisposition::Applied(result),
            ref refusals,
            ref sharing_declined,
        } if result.deferred && refusals.is_empty() && sharing_declined.is_empty()
    ));
    drop(store);
    QueuedWinner {
        scratch,
        transport,
        handle,
        session_id: session_id.to_owned(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_note_whose_write_met_an_outside_edit_keeps_its_text_as_a_copy_to_save() {
    let QueuedWinner {
        scratch,
        transport,
        handle,
        session_id,
    } = queue_winning_lineage_behind_session("loser from B").await;
    let file = scratch.path().join(CLOSE_WINNER_PATH);
    std::fs::write(&file, "changed outside dohc").expect("outside edit");
    let reply = |id: u64, method: &str, params: Value| {
        call_with_busy_retry(
            &transport,
            RequestContext::unbounded(),
            request(id, method, Some(handle.clone()), params),
        )
    };
    let close = json!({ "sessionId": session_id, "settle": false });
    let mut closed = None;
    for id in [5, 6, 7] {
        match reply(id, "ydoc.close", close.clone()).await {
            Ok(answer) => {
                closed = Some(answer.result);
                break;
            }
            Err(error) => assert_eq!(error.message, "file-write-incomplete"),
        }
    }
    assert_eq!(closed, Some(json!({ "closed": true })));
    assert_eq!(
        std::fs::read_to_string(&file).expect("file"),
        "changed outside dohc"
    );
    let siblings: Vec<_> = std::fs::read_dir(file.parent().expect("notes dir"))
        .expect("notes dir")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".conflict"))
        .collect();
    assert_eq!(siblings, Vec::<String>::new());

    let listed = reply(8, "keptCopies.list", json!({}))
        .await
        .expect("keptCopies.list")
        .result;
    let copies = listed["keptCopies"].as_array().expect("kept copies");
    assert_eq!(copies.len(), 1, "{listed}");
    assert_eq!(copies[0]["path"], CLOSE_WINNER_PATH);
    let saved = reply(9, "keptCopies.save", json!({ "id": copies[0]["id"] }))
        .await
        .expect("keptCopies.save")
        .result;
    assert_eq!(
        saved,
        json!({ "status": "saved", "path": "notes/shared (kept copy).md" })
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/shared (kept copy).md"))
            .expect("saved copy"),
        "loser from B plus remote edit"
    );

    reply(10, "capture.reconcile", json!({}))
        .await
        .expect("capture.reconcile");
    reply(11, "capture.flush", json!({}))
        .await
        .expect("capture.flush");
    let opened = reply(
        12,
        "ydoc.open",
        json!({ "versionId": "main", "path": CLOSE_WINNER_PATH, "contentKind": "plaintext" }),
    )
    .await
    .expect("ydoc.open")
    .result;
    reply(
        13,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": opened["lineageClaimId"],
            "sessionId": opened["sessionId"],
            "updateBase64": plaintext_update("later edit "),
        }),
    )
    .await
    .expect("ydoc.recordUpdate");
    reply(
        14,
        "ydoc.close",
        json!({ "sessionId": opened["sessionId"], "settle": true }),
    )
    .await
    .expect("ydoc.close");
    assert!(
        std::fs::read_to_string(&file)
            .expect("file")
            .contains("later edit"),
        "the note's later edit didn't reach the file"
    );
    call(&transport, &handle, 15, "workspace.close", json!({})).await;
}

/// A version change closes the open note first. When that close commits and
/// its file write then fails, the session stays closed, as after an ordinary
/// close, and the editor's own close reports the unwritten file until it
/// lands, instead of finding no session. The file is held open against
/// writes, which a settle that only reads it passes.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_change_whose_close_cannot_write_the_file_leaves_the_close_to_report_it() {
    use std::os::windows::fs::OpenOptionsExt as _;
    const FILE_SHARE_READ: u32 = 1;

    let QueuedWinner {
        scratch,
        transport,
        handle,
        session_id,
    } = queue_winning_lineage_behind_session("loser from B").await;
    let file = scratch.path().join(CLOSE_WINNER_PATH);
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&file)
        .expect("hold the note's file against writes");
    let reply = |id: u64, method: &str, params: Value| {
        call_with_busy_retry(
            &transport,
            RequestContext::unbounded(),
            request(id, method, Some(handle.clone()), params),
        )
    };

    let fenced = reply(
        5,
        "versions.createNamed",
        json!({
            "workspaceId": CLOSE_WINNER_WORKSPACE_ID,
            "name": "while the file is held",
            "fromVersionId": "main",
        }),
    )
    .await
    .expect("the version change names the close's unwritten file")
    .result;
    assert_eq!(
        fenced,
        json!({ "blocked": [
            { "reason": "open", "count": 1, "files": [{ "path": CLOSE_WINNER_PATH }] },
        ] })
    );

    let edit = reply(
        6,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": session_id,
            "updateBase64": plaintext_update("after the close"),
        }),
    )
    .await
    .expect_err("the closed session takes no more edits");
    assert_eq!(edit.message, "ydoc-session-not-found");

    let close = json!({ "sessionId": session_id, "settle": false });
    let owed = reply(7, "ydoc.close", close.clone())
        .await
        .expect_err("the editor's close reports the unwritten file");
    assert_eq!(owed.message, "file-write-incomplete");

    drop(held);
    let closed = reply(8, "ydoc.close", close)
        .await
        .expect("the close finishes once the file can be written")
        .result;
    assert_eq!(closed, json!({ "closed": true }));
    assert_eq!(
        std::fs::read_to_string(&file).expect("file"),
        "loser from B plus remote edit"
    );
    call(&transport, &handle, 9, "workspace.close", json!({})).await;
}
