use crate::EngineService;
use crate::live_application_ingress::LiveApplicationIngress;
use dohc_engine_collab::owner_outbox::draft::{
    ObservedOwnerBinding, install_observed_binding_in_tx,
};
use dohc_engine_collab::{ContentKind, DocKey, LiveObjectBinding, Ydoc};
use dohc_engine_domain::{VersionedTextStore, WriteText};
use dohc_engine_protocol::transport::{ConnectionOwner, RequestContext};
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_storage::{EngineStore, NoFaults, hex_sha256};
use dohc_engine_testkit::ScratchDir;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

pub(super) fn seed_text(
    store: &mut EngineStore,
    key: &DocKey,
    path: &str,
    text: &str,
    moment_id: impl Into<String>,
    now_ms: i64,
) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: key.workspace_id.clone(),
                version_id: key.version_id.clone(),
                object_id: key.object_id.clone(),
                path: path.into(),
                text: text.into(),
                moment_id: moment_id.into(),
                metadata_origin: "test".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

/// An editor opened on an observed owner binding before the first local edit.
pub(super) struct OwnerEditor {
    pub service: Arc<EngineService>,
    pub connection: ConnectionOwner,
    pub ingress: LiveApplicationIngress,
    pub handle: WorkspaceHandle,
    pub db: PathBuf,
    pub key: DocKey,
    pub binding: LiveObjectBinding,
    pub bytes: Vec<u8>,
    pub text: String,
    pub initial_moments: i64,
    pub open_params: Value,
    pub opened: Value,
    pub doc: Ydoc,
}

pub(super) async fn open_owner_editor(scratch: &ScratchDir) -> OwnerEditor {
    let config = serde_json::from_value(json!({
        "ingress":{"aggregateBytes":1_000_000_000,"applicationWorkingReserveBytes":1_000_000,"maxUploads":2,"uploadDeadlineMs":30_000},
        "maxRegistrations":2,"maxAdoptionBytes":1_000_000,"maxAdoptionEvents":100,
        "maxApplicationsPerSettlement":100,
        "ownerOutbox":{"maxPendingBytes":1_000_000,"maxPendingAgeMs":100_000},
        "sync":{"policy":{"maxClientVectorBytes":100_000,"maxHostVectorBytes":100_000,"maxOutputBytes":1_000_000,"maxReadBytes":4_000_000},"workingReserveBytes":4_000_000}
    })).unwrap();
    let (service, connection, ingress) = EngineService::ordinary_live_host(config).unwrap();
    let params = json!({"rootDir":scratch.path().to_string_lossy(),"workspaceId":"workspace","captureMode":"none"});
    let opened = service
        .workspace_open(&RequestContext::unbounded(), params.clone())
        .await
        .unwrap();
    let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
    service.workspace_close(Some(handle)).await.unwrap();
    let db = scratch.path().join(".dohc/engine/engine.db");
    let source: Value = serde_json::from_str(include_str!(
        "../../../dohc-engine-collab/tests/owner-source/owner-source-seed.json"
    ))
    .unwrap();
    let bytes: Vec<u8> = serde_json::from_value(source["formatTwoBytes"].clone()).unwrap();
    let text = source["markdown"].as_str().unwrap();
    let key = DocKey::new("workspace", "main", "object").unwrap();
    let binding = LiveObjectBinding {
        workspace_id: "workspace".into(),
        main_version_id: "main".into(),
        object_id: "object".into(),
        lineage_claim_id: hex_sha256(&bytes),
        current_path: "owner.md".into(),
        selector_paths: vec!["owner.md".into()],
        restore_fence_generation: 0,
    };
    let before;
    {
        let mut store = EngineStore::open(&db, 0).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version("workspace", "main", 0, &NoFaults)
            .unwrap();
        seed_text(&mut store, &key, "owner.md", text, "original", 1);
        dohc_engine_collab::claim_base(
            &mut store,
            &key,
            ContentKind::Richdoc,
            &bytes,
            &NoFaults,
            2,
        )
        .unwrap();
        let doc = Ydoc::wire();
        doc.apply(&bytes).unwrap();
        let checkpoint = doc.encode_full_state();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("UPDATE ydoc_docs SET path='owner.md'", [])
                    .unwrap();
                install_observed_binding_in_tx(
                    tx,
                    "workspace",
                    &ObservedOwnerBinding {
                        binding: binding.clone(),
                        relay_database_namespace: "relay".into(),
                        revision: 1,
                        accepted_cursor: 0,
                        native_head_sequence: 0,
                        checkpoint_digest: hex_sha256(&checkpoint),
                        limits: dohc_engine_collab::OwnerOutboxLimits {
                            max_pending_bytes: 1_000_000,
                            max_pending_age_ms: 100_000,
                        },
                    },
                    &checkpoint,
                )
            })
            .unwrap();
        before = store.table_row_count("moments").unwrap();
    }
    std::fs::write(scratch.path().join("owner.md"), text).unwrap();
    let opened = service
        .workspace_open(&RequestContext::unbounded(), params)
        .await
        .unwrap();
    let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
    let open_params = json!({"versionId":"main","path":"owner.md","contentKind":"richdoc"});
    let (opened, blob) = service
        .ydoc_open(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            open_params.clone(),
            1,
        )
        .await
        .unwrap();
    assert_eq!(opened["ownerDraft"]["pendingBytes"], 0);
    let doc = Ydoc::wire();
    doc.apply(&blob.bytes).unwrap();
    drop(blob);
    OwnerEditor {
        service,
        connection,
        ingress,
        handle,
        db,
        key,
        binding,
        bytes,
        text: text.to_owned(),
        initial_moments: before,
        open_params,
        opened,
        doc,
    }
}
