use crate::EngineService;
use crate::rpc::{
    error::{map_owner_outbox, map_runtime},
    request::{OperationCancellation, now_ms, parse},
};
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::{
    error::{ErrorCode, WireError},
    wire::WorkspaceHandle,
};
use dohc_engine_runtime::{DocKey, actor::OutsideChangeTake};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    path: String,
}

impl EngineService {
    pub(super) async fn ydoc_take_outside_change(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: Params = parse(params)?;
        let open = self.open(handle.as_ref())?;
        if !open.is_local_owner() || open.projects_collections() {
            return Err(WireError::new(
                ErrorCode::Forbidden,
                "Only the owner on this computer can take in an outside change.",
            ));
        }
        let cancellation = OperationCancellation::new(ctx);
        let _capture = open.capture_apply_gate.clone().lock_owned().await;
        let _serial = open.session_ops.clone().lock_owned().await;
        let reservation = self.reserve_owner_delivery(&cancellation).await?;
        let version = open
            .actor
            .active_version_id(open.workspace_id.clone())
            .await
            .map_err(map_runtime)?;
        let Some(object) = open
            .actor
            .resolve_path_object(
                open.workspace_id.clone(),
                version.clone(),
                params.path.clone(),
            )
            .await
            .map_err(map_runtime)?
        else {
            return Ok(json!({ "status": OutsideChangeTake::Kept, "fileSha256": null }));
        };
        let key = DocKey::new(&open.workspace_id, version, object)
            .map_err(|error| map_runtime(error.into()))?;
        let (status, sha) = open
            .actor
            .take_outside_change(
                key.clone(),
                params.path.clone(),
                open.root.clone(),
                now_ms()?,
                reservation,
            )
            .await
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
        if status == OutsideChangeTake::Taken {
            for (id, _) in crate::lock(&self.sessions)
                .iter()
                .filter(|(_, session)| session.key == key && session.path == params.path)
            {
                self.events.emit(
                    "ydoc.remoteUpdate",
                    json!({"sessionId": id, "resyncRequired": true}),
                );
            }
        }
        Ok(json!({ "status": status, "fileSha256": sha }))
    }
}
