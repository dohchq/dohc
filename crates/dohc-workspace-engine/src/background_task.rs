use dohc_engine_runtime::CancellationToken;
use tokio::task::JoinHandle;

/// A workspace worker that stops cooperatively and can be joined before actor close.
pub(crate) struct BackgroundTask {
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl BackgroundTask {
    pub(crate) fn spawn<F>(run: impl FnOnce(CancellationToken) -> F) -> Self
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let cancel = CancellationToken::new();
        let task = tokio::spawn(run(cancel.clone()));
        Self {
            cancel,
            task: Some(task),
        }
    }

    pub(crate) fn request_shutdown(&self) {
        self.cancel.cancel();
    }

    pub(crate) fn begin_shutdown(mut self) -> Option<JoinHandle<()>> {
        // Drop signals cancellation before the caller receives the handle.
        self.task.take()
    }
}

impl Drop for BackgroundTask {
    fn drop(&mut self) {
        self.request_shutdown();
    }
}
