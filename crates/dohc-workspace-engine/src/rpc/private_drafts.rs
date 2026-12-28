//! Only the desktop owner can authorize an exact, short-lived export.
use crate::rpc::request::{now_ms, parse};
use crate::{EngineService, lock};
use dohc_engine_files::materialize::private_draft::{Action, PreparedDraft};
use dohc_engine_protocol::{
    error::{ErrorCode, WireError},
    wire::WorkspaceHandle,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Duration, Instant};

pub(super) struct Pending {
    ticket: String,
    proof: String,
    expires: Instant,
    draft: PreparedDraft,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    proof: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Select {
    proof: String,
    id: String,
    destination: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Finish {
    proof: String,
    ticket: String,
    commit: bool,
}

fn unavailable() -> WireError {
    WireError::new(ErrorCode::InvalidParams, "private draft unavailable")
}

impl EngineService {
    pub(super) async fn private_draft_request(
        &self,
        method: &str,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let open = self.open(handle.as_ref())?;
        self.private_draft_binding(handle.clone()).await?;
        if !std::sync::Arc::ptr_eq(&open, &self.open(handle.as_ref())?) {
            return Err(unavailable());
        }
        let root = open.root.clone();
        let workspace = open.workspace_id.clone();
        match method {
            "privateDrafts.list" => {
                let List { proof } = parse(params)?;
                let inventory = open
                    .actor
                    .private_drafts(root, workspace, proof, now_ms()?)
                    .await
                    .map_err(|_| unavailable())?;
                serde_json::to_value(inventory).map_err(|_| unavailable())
            }
            "privateDrafts.finish" => {
                let Finish {
                    proof,
                    ticket,
                    commit,
                } = parse(params)?;
                let pending = {
                    let mut slot = lock(&open.draft_export);
                    if !slot
                        .as_ref()
                        .is_some_and(|p| p.ticket == ticket && p.proof == proof)
                    {
                        return Err(unavailable());
                    }
                    slot.take().ok_or_else(unavailable)?
                };
                if commit {
                    if Instant::now() >= pending.expires {
                        return Err(unavailable());
                    }
                    pending.draft.commit().map_err(|_| unavailable())?;
                }
                Ok(json!({"done":true}))
            }
            "privateDrafts.prepare" => {
                let Select {
                    proof,
                    id,
                    destination,
                } = parse(params)?;
                let path = destination.ok_or_else(unavailable)?;
                let draft = open
                    .actor
                    .private_draft_action(
                        root,
                        workspace,
                        proof.clone(),
                        id,
                        Action::Prepare(path.into()),
                    )
                    .await
                    .map_err(|_| unavailable())?
                    .ok_or_else(unavailable)?;
                let mut bytes = [0u8; 32];
                getrandom::fill(&mut bytes).map_err(|_| unavailable())?;
                let ticket = dohc_engine_storage::hex(&bytes);
                let expires = Instant::now() + Duration::from_secs(60);
                let mut slot = lock(&open.draft_export);
                if slot.is_some() {
                    return Err(unavailable());
                }
                *slot = Some(Pending {
                    ticket: ticket.clone(),
                    proof,
                    expires,
                    draft,
                });
                let weak = std::sync::Arc::downgrade(&open);
                tokio::spawn(async move {
                    tokio::time::sleep_until(expires).await;
                    if let Some(open) = weak.upgrade() {
                        lock(&open.draft_export).take_if(|p| p.expires <= Instant::now());
                    }
                });
                Ok(json!({"ticket":ticket}))
            }
            "privateDrafts.discard" => {
                let Select {
                    proof,
                    id,
                    destination: None,
                } = parse(params)?
                else {
                    return Err(unavailable());
                };
                open.actor
                    .private_draft_action(root, workspace, proof, id, Action::Discard(now_ms()?))
                    .await
                    .map_err(|_| unavailable())?;
                Ok(json!({"done":true}))
            }
            _ => Err(unavailable()),
        }
    }
}
