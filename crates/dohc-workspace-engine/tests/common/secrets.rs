use super::{TOKEN, call, call_with_busy_retry, reconcile_until_settled, request};
use dohc_engine_protocol::{
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use std::sync::Arc;

pub struct Workspace {
    pub scratch: ScratchDir,
    transport: InProcessTransport<EngineService>,
    id: &'static str,
    handle: Option<WorkspaceHandle>,
}

impl Workspace {
    pub async fn open_new(id: &'static str, open_id: u64, ensure_main_id: u64) -> Self {
        let scratch = ScratchDir::new().expect("scratch");
        write_root_binding(scratch.path(), TOKEN).expect("root binding");
        let mut workspace = Self {
            scratch,
            transport: InProcessTransport::new(Arc::new(EngineService::new())),
            id,
            handle: None,
        };
        workspace.open(open_id, "open").await;
        workspace
            .call(ensure_main_id, "versions.ensureMain", json!({}))
            .await;
        workspace
    }

    pub async fn open(&mut self, id: u64, context: &str) {
        let opened = call_with_busy_retry(
            &self.transport,
            RequestContext::unbounded(),
            request(
                id,
                "workspace.open",
                None,
                json!({
                    "rootDir": self.scratch.path().to_string_lossy(),
                    "workspaceId": self.id,
                }),
            ),
        )
        .await
        .expect(context);
        self.handle =
            Some(serde_json::from_value(opened.result["workspace"].clone()).expect("handle"));
    }

    fn handle(&self) -> &WorkspaceHandle {
        self.handle.as_ref().expect("open workspace")
    }

    pub async fn close(&mut self, id: u64) {
        call(
            &self.transport,
            self.handle(),
            id,
            "workspace.close",
            json!({}),
        )
        .await;
        self.handle = None;
    }

    pub async fn reopen(&mut self, close_id: u64, context: &str) {
        self.close(close_id).await;
        self.open(close_id + 1, context).await;
    }

    pub async fn call(&self, id: u64, method: &str, mut params: Value) -> Value {
        params["workspaceId"] = json!(self.id);
        call(&self.transport, self.handle(), id, method, params).await
    }

    pub async fn reconcile(&self, id_base: u64) {
        reconcile_until_settled(&self.transport, self.handle(), id_base).await;
    }

    pub async fn write_main(&self, id: u64, path: &str, text: &str, moment_id: &str) {
        self.call(
            id,
            "secrets.write",
            json!({
                "versionId": "main",
                "path": path,
                "text": text,
                "origin": "api",
                "momentId": moment_id,
            }),
        )
        .await;
    }

    pub fn env(&self) -> std::io::Result<String> {
        std::fs::read_to_string(self.scratch.path().join(".env"))
    }

    pub fn job_status(&self, moment_id: &str) -> rusqlite::Result<String> {
        rusqlite::Connection::open(self.scratch.path().join(".dohc/engine/engine.db"))
            .expect("sqlite")
            .query_row(
                "SELECT status FROM materialization_jobs WHERE job_id = ?1",
                [format!("secret-mat_{moment_id}")],
                |row| row.get(0),
            )
    }
}
