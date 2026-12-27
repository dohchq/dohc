use super::{request, service_call_with_busy_retry};
use base64::Engine as _;
use dohc_engine_protocol::{transport::RequestContext, wire::WorkspaceHandle};
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub async fn call_ydoc_with_blob(
    service: &EngineService,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
    params: Value,
    failure_context: &str,
) -> (Value, Vec<u8>) {
    let output = service_call_with_busy_retry(
        service,
        RequestContext::unbounded().with_capability("blobs"),
        request(id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_or_else(|error| panic!("{failure_context}: {method} failed: {error:?}"));
    assert_eq!(output.response.id, id);
    assert!(
        output.response.result.get("initialUpdateBase64").is_none(),
        "{failure_context}: {method} must not duplicate the Y.Doc state in JSON"
    );
    let egress = output
        .blob_egress
        .unwrap_or_else(|| panic!("{failure_context}: {method} did not return blob egress"));
    assert_eq!(egress.stream_id, id);
    assert_eq!(
        egress.sha256,
        dohc_engine_storage::hex_sha256(&egress.bytes),
        "{failure_context}: {method} blob digest"
    );
    (output.response.result, egress.bytes)
}

pub fn image_update(asset: &Value, element: &str) -> String {
    let id = asset["id"].as_str().expect("image id");
    let mime_type = asset["mimeType"].as_str().expect("image MIME type");
    let portable = json!({
        "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
        "elements": [{
            "id": element, "type": "image", "version": 1, "versionNonce": 1,
            "isDeleted": false, "index": "a0", "fileId": id
        }],
        "appState": {},
        "files": { (id): {
            "id": id, "mimeType": mime_type, "created": asset["created"],
            "dataURL": format!("data:{mime_type};base64,AQIDBA==")
        } }
    })
    .to_string();
    let scene = dohc_engine_collab::import_portable_scene(&portable).expect("scene import");
    let records = BTreeMap::from([(id.to_owned(), asset.to_string())]);
    let assets = dohc_engine_collab::encode_scene_asset_records(&records).expect("asset update");
    base64::engine::general_purpose::STANDARD.encode(
        dohc_engine_collab::merge_updates(&[scene.initial_update, assets])
            .expect("merged scene update"),
    )
}
