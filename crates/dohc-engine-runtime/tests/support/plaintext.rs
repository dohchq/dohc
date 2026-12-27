use dohc_engine_collab::{ContentKind, DocKey, Regime};
use dohc_engine_runtime::{ActorHandle, CancellationToken, NoFaults, YdocOpenState};
use dohc_engine_storage::FaultInjector;
use std::{path::Path, sync::Arc};

pub async fn open(handle: &ActorHandle, workspace: &str, path: &str, now_ms: i64) -> YdocOpenState {
    handle
        .ydoc_open_state(
            workspace.to_owned(),
            now_ms,
            true,
            None,
            "main".to_owned(),
            path.to_owned(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open")
}

pub async fn record(
    handle: &ActorHandle,
    path: &str,
    key: &DocKey,
    update: Vec<u8>,
    now_ms: i64,
    first: bool,
) {
    handle
        .ydoc_record_update(
            key.clone(),
            path.to_owned(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            update,
            None,
            None,
            None,
            first,
            None,
            None,
            now_ms,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("record");
}

pub async fn settle(
    handle: &ActorHandle,
    root: &Path,
    state: &YdocOpenState,
    path: &str,
    session: &str,
    now_ms: i64,
) {
    settle_with_faults(
        handle,
        root,
        state,
        path,
        session,
        now_ms,
        Arc::new(NoFaults),
    )
    .await
    .expect("settle")
    .settled()
    .expect("settled");
}

pub async fn settle_with_faults(
    handle: &ActorHandle,
    root: &Path,
    state: &YdocOpenState,
    path: &str,
    session: &str,
    now_ms: i64,
    faults: Arc<dyn FaultInjector>,
) -> Result<dohc_engine_runtime::YdocSettleOutcome, dohc_engine_runtime::RuntimeError> {
    handle
        .ydoc_settle(
            root.to_path_buf(),
            state.key.clone(),
            path.to_owned(),
            ContentKind::Plaintext,
            state.lineage_claim_id.clone(),
            state.head_blob_sha256.clone(),
            session.to_owned(),
            Arc::new(()),
            now_ms,
            faults,
            CancellationToken::new(),
            None,
            None,
        )
        .await
}
