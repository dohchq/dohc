//! The upload of a push's files, which goes on when the push has to answer.
//! The next push finds it here.
use super::relay_file_downloads::UNCLAIMED_FOR;
use super::*;
use std::collections::HashMap;
use std::time::Duration;
use tokio::time::Instant;

/// A push waits for its files until this long after it began. The app gives it
/// 30 seconds, and what comes before the files must still be sent in them.
const MAX_FILE_PUSH: Duration = Duration::from_secs(20);

/// Whose files these are, and the feed they go to.
#[derive(Clone, PartialEq, Eq)]
struct Destination {
    account: Option<RelayConfiguration>,
    workspace_id: String,
    replication_epoch: String,
    stream_identity: String,
}

struct Upload {
    sha256s: Vec<String>,
    /// When a push last waited for it.
    asked_at: Arc<Mutex<Instant>>,
    /// Cancelled once it must stop. What it answers then says nothing.
    stopped: CancellationToken,
    /// Its answer, and when that came.
    sent: tokio::task::JoinHandle<(Instant, Result<(), RelayError>)>,
    /// Stops it once nothing holds it here.
    _stops: tokio_util::sync::DropGuard,
}

#[derive(Default)]
struct Uploads {
    to: Option<Destination>,
    running: Option<Upload>,
    /// The files that arrived a short time ago, and when. A push that asked the
    /// server before then was told they are missing.
    arrived: HashMap<String, Instant>,
    /// Other pushes already waiting for the same upload hear its failure too.
    failed: Option<FailedUpload>,
}

struct FailedUpload {
    at: Instant,
    error: RelayError,
    sha256s: Vec<String>,
}

impl FailedUpload {
    fn applies_to(&self, missing: &[&BlobUploadRequest]) -> bool {
        // Two files can share some parts. Only the same batch can take the
        // refusal, but an ended sign-in stops every upload.
        !self.error.is_file_refusal()
            || self
                .sha256s
                .iter()
                .eq(missing.iter().map(|file| &file.sha256))
    }
}

/// The files that the pushes of one store are sending, one request at a time.
/// Two at once would share a slow link, and two pushes would send the same file.
#[derive(Clone, Default)]
pub(super) struct FileUploads(Arc<tokio::sync::Mutex<Uploads>>);

impl FileUploads {
    /// Sends `files` for the push that began at `began`, except those that are
    /// on their way or have arrived since. None if they are not all there when
    /// the push has to answer. They then go on until `stop`. `heard` is when the
    /// last failure came that this push heard. It hears each once, as it can go on
    /// with its other files.
    pub(super) async fn send<F, Fut>(
        &self,
        files: &[BlobUploadRequest],
        account: Option<&RelayConfiguration>,
        began: Instant,
        heard: &mut Option<Instant>,
        stop: &CancellationToken,
        execute_io: &F,
    ) -> Option<Result<(), RelayError>>
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let Some(first) = files.first() else {
            return Some(Err(RelayError::InvalidResponse));
        };
        let to = Destination {
            account: account.cloned(),
            workspace_id: first.workspace_id.clone(),
            replication_epoch: first.replication_epoch.clone(),
            stream_identity: first.stream_identity.clone(),
        };
        let answer_by = began + MAX_FILE_PUSH;
        // Another push of this store may be waiting.
        let mut uploads = tokio::time::timeout_at(answer_by, self.0.lock())
            .await
            .ok()?;
        if uploads.to.as_ref() != Some(&to) {
            *uploads = Uploads {
                to: Some(to),
                ..Uploads::default()
            };
        }
        uploads.arrived.retain(|_, at| at.elapsed() < UNCLAIMED_FOR);
        loop {
            let missing: Vec<_> = files
                .iter()
                .filter(|file| {
                    let arrived = uploads.arrived.get(&file.sha256);
                    arrived.is_none_or(|at| *at < began)
                })
                .collect();
            if missing.is_empty() {
                return Some(Ok(()));
            }
            if let Some(failed) = &uploads.failed
                && failed.at >= began
                && heard.is_none_or(|heard| failed.at > heard)
                && failed.applies_to(&missing)
            {
                *heard = Some(failed.at);
                return Some(Err(failed.error.clone()));
            }
            // One that was stopped starts over.
            let running = match &mut uploads.running {
                Some(running) if !running.stopped.is_cancelled() => running,
                running => running.insert(Upload::start(&missing, stop.child_token(), execute_io)),
            };
            *running
                .asked_at
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
            let sent = tokio::time::timeout_at(answer_by, &mut running.sent)
                .await
                .ok()?;
            let sha256s = std::mem::take(&mut running.sha256s);
            uploads.running = None;
            let (at, sent) = sent.unwrap_or_else(|_| (Instant::now(), Err(relay_io_aborted())));
            match sent {
                Ok(()) => uploads
                    .arrived
                    .extend(sha256s.into_iter().map(|sha256| (sha256, at))),
                Err(error) if at.elapsed() < UNCLAIMED_FOR => {
                    let failed = uploads.failed.insert(FailedUpload { at, error, sha256s });
                    if failed.applies_to(&missing) {
                        *heard = Some(at);
                        return Some(Err(failed.error.clone()));
                    }
                }
                Err(_) => {}
            }
        }
    }
}

impl Upload {
    fn start<F, Fut>(
        files: &[&BlobUploadRequest],
        stopped: CancellationToken,
        execute_io: &F,
    ) -> Self
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let request = match files {
            [file] => RelayIoRequest::UploadBlob((*file).clone()),
            files => RelayIoRequest::UploadBlobs(files.iter().copied().cloned().collect()),
        };
        let asked_at = Arc::new(Mutex::new(Instant::now()));
        let unclaimed = unclaimed(Arc::clone(&asked_at));
        let token = stopped.child_token();
        let sending = execute_io(request, token.clone());
        let stop = stopped.clone();
        let sent = tokio::spawn(async move {
            // Its threads stop with this task.
            let _stops = token.drop_guard();
            let answer = tokio::select! {
                biased;
                () = stop.cancelled() => Err(RelayError::Partitioned),
                () = unclaimed => {
                    stop.cancel();
                    Err(RelayError::Partitioned)
                }
                answer = sending => answer,
            };
            let sent = match answer {
                Ok(RelayIoResponse::UploadBlob) => Ok(()),
                Ok(_) => Err(RelayError::InvalidResponse),
                // The upload can hear the stop before this task does.
                Err(_) if stop.is_cancelled() => Err(RelayError::Partitioned),
                Err(error) => Err(error),
            };
            (Instant::now(), sent)
        });
        Self {
            sha256s: files.iter().map(|file| file.sha256.clone()).collect(),
            asked_at,
            sent,
            _stops: stopped.clone().drop_guard(),
            stopped,
        }
    }
}

/// Ends once no push has waited for the files in `UNCLAIMED_FOR`.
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
