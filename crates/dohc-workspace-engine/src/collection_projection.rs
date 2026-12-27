use crate::background_task::BackgroundTask;
use crate::{COLLECTIONS_PROJECTED_EVENT, EngineEvents};
use dohc_engine_domain::CollectionProjection;
use dohc_engine_runtime::ActorHandle;
use std::sync::Arc;

/// One coalescing worker per received-share binding, drained before actor close.
pub(crate) struct CollectionProjectionWorker {
    pub(crate) task: BackgroundTask,
    wake: Arc<tokio::sync::Notify>,
}

impl CollectionProjectionWorker {
    pub(crate) fn spawn(actor: ActorHandle, workspace_id: String, events: EngineEvents) -> Self {
        let wake = Arc::new(tokio::sync::Notify::new());
        let task = BackgroundTask::spawn(|cancel| {
            let wake = Arc::clone(&wake);
            async move {
                let mut previous = CollectionProjection::default();
                let mut busy_delay = std::time::Duration::from_millis(100);
                let mut busy_streak = false;
                loop {
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => break,
                        () = wake.notified() => {}
                    }
                    match actor
                        .project_collections(workspace_id.clone(), previous.clone())
                        .await
                    {
                        Ok((next, paths)) => {
                            previous = next;
                            busy_delay = std::time::Duration::from_millis(100);
                            busy_streak = false;
                            if !paths.is_empty() {
                                let count = paths.len();
                                let paths = (count <= 32).then_some(paths);
                                events.emit(COLLECTIONS_PROJECTED_EVENT,
                                    serde_json::json!({ "workspaceId": workspace_id, "projectedCount": count, "paths": paths }));
                            }
                        }
                        Err(error) => {
                            if error.code() == "file-locked" {
                                if !busy_streak {
                                    eprintln!(
                                        "engine: received Collection projection waiting for store: {error}"
                                    );
                                    busy_streak = true;
                                }
                                tokio::select! {
                                    biased;
                                    () = cancel.cancelled() => break,
                                    () = tokio::time::sleep(busy_delay) => {}
                                }
                                busy_delay =
                                    (busy_delay * 2).min(std::time::Duration::from_secs(3));
                                wake.notify_one();
                            } else {
                                previous = CollectionProjection::default();
                                busy_delay = std::time::Duration::from_millis(100);
                                busy_streak = false;
                                eprintln!("engine: received Collection projection failed: {error}");
                            }
                        }
                    }
                }
            }
        });
        wake.notify_one();
        Self { task, wake }
    }

    pub(crate) fn request(&self) {
        self.wake.notify_one();
    }
}
