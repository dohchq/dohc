use super::plaintext;
use dohc_engine_collab::{ContentKind, DocKey, Regime};
use dohc_engine_domain::{ChangeActorKind, ChangeAttribution};
use dohc_engine_runtime::{ActorHandle, CancellationToken, YdocOpenState};
use dohc_engine_storage::{FaultInjector, NoFaults};
use std::{path::Path, sync::Arc};

pub const FILE: &str = "authors.txt";

pub async fn open(actor: &ActorHandle, workspace: &str) -> YdocOpenState {
    plaintext::open(actor, workspace, FILE, 1).await
}

pub async fn append(actor: &ActorHandle, key: &DocKey, bytes: Vec<u8>, id: &str) {
    actor
        .ydoc_record_update(
            key.clone(),
            FILE.into(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            bytes,
            Some(id.into()),
            Some(ChangeAttribution {
                actor_kind: ChangeActorKind::Agent,
                on_behalf_of: Some("person".into()),
                depth: 0,
                run: None,
                agent_run_id: None,
            }),
            None,
            false,
            None,
            None,
            2,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("admit edit");
}

pub async fn settle(
    actor: &ActorHandle,
    root: &Path,
    state: &YdocOpenState,
    session: &str,
    faults: Arc<dyn FaultInjector>,
) -> Result<dohc_engine_runtime::YdocSettleOutcome, dohc_engine_runtime::RuntimeError> {
    plaintext::settle_with_faults(actor, root, state, FILE, session, 3, faults).await
}
