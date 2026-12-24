//! The upload of one file, which goes on when the push that sends it has to
//! answer. The next push finds it here.
use super::relay_file_downloads::UNCLAIMED_FOR;
use super::*;
use std::time::Duration;
use tokio::time::Instant;

/// A push waits for its file until this long after it began. The app gives it
/// 30 seconds, and what comes before the file must still be sent in them.
pub(super) const MAX_FILE_PUSH: Duration = Duration::from_secs(20);

struct FileUpload {
    /// Names the file, without its bytes.
    file: BlobUploadRequest,
    /// Whose file this is.
    account: Option<RelayConfiguration>,
    /// When a push last waited for it.
    asked_at: Arc<Mutex<Instant>>,
    sent: tokio::task::JoinHandle<Result<(), RelayError>>,
    /// Stops it once nothing holds it here.
    _stops: tokio_util::sync::DropGuard,
}

/// The file that the pushes of one store are sending. Two at once would share
/// a slow link, and two pushes would send the same one.
#[derive(Clone, Default)]
pub(super) struct FileUploads(Arc<tokio::sync::Mutex<Option<FileUpload>>>);

impl FileUploads {
    /// Sends `upload`, or waits for it if it is on its way. None if it still is
    /// at `answer_by`. It then goes on until `stop`.
    pub(super) async fn send<F, Fut>(
        &self,
        upload: &BlobUploadRequest,
        account: Option<&RelayConfiguration>,
        answer_by: Instant,
        stop: &CancellationToken,
        execute_io: &F,
    ) -> Option<Result<(), RelayError>>
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let file = BlobUploadRequest {
            workspace_id: upload.workspace_id.clone(),
            replication_epoch: upload.replication_epoch.clone(),
            stream_identity: upload.stream_identity.clone(),
            sha256: upload.sha256.clone(),
            bytes: Vec::new(),
        };
        // Another push of this store may be waiting.
        let mut held = tokio::time::timeout_at(answer_by, self.0.lock())
            .await
            .ok()?;
        loop {
            if let Some(running) = held
                .as_mut()
                .filter(|held| held.account.as_ref() == account)
            {
                *running
                    .asked_at
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
                let sent = tokio::time::timeout_at(answer_by, &mut running.sent)
                    .await
                    .ok()?;
                let is_this = running.file == file;
                *held = None;
                if is_this {
                    return Some(sent.unwrap_or_else(|_| Err(relay_io_aborted())));
                }
            }
            *held = Some(FileUpload::start(
                file.clone(),
                account.cloned(),
                stop.child_token(),
                |token| execute_io(RelayIoRequest::UploadBlob(upload.clone()), token),
            ));
        }
    }
}

impl FileUpload {
    fn start<Fut>(
        file: BlobUploadRequest,
        account: Option<RelayConfiguration>,
        token: CancellationToken,
        send: impl FnOnce(CancellationToken) -> Fut,
    ) -> Self
    where
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let asked_at = Arc::new(Mutex::new(Instant::now()));
        let sending = send(token.clone());
        let unclaimed = unclaimed(Arc::clone(&asked_at));
        let stops = token.clone().drop_guard();
        let sent = tokio::spawn(async move {
            // Its thread stops with this task.
            let _stops = token.clone().drop_guard();
            let answer = tokio::select! {
                biased;
                () = token.cancelled() => Err(RelayError::Partitioned),
                () = unclaimed => Err(RelayError::Partitioned),
                answer = sending => answer,
            };
            match answer {
                Ok(RelayIoResponse::UploadBlob) => Ok(()),
                Ok(_) => Err(RelayError::InvalidResponse),
                // The upload can hear the stop before this task does.
                Err(_) if token.is_cancelled() => Err(RelayError::Partitioned),
                Err(error) => Err(error),
            }
        });
        Self {
            file,
            account,
            asked_at,
            sent,
            _stops: stops,
        }
    }
}

/// Ends once no push has waited for the file in `UNCLAIMED_FOR`.
async fn unclaimed(asked_at: Arc<Mutex<Instant>>) {
    loop {
        let until = *asked_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            + UNCLAIMED_FOR;
        if until <= Instant::now() {
            return;
        }
        tokio::time::sleep_until(until).await;
    }
}
