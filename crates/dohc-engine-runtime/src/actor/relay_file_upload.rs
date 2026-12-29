//! The upload of a push's files, which goes on when the push has to answer.
//! The next push finds it here.
use super::relay_file_downloads::{FileWindow, UNCLAIMED_FOR};
use super::*;
use std::collections::HashMap;
use std::pin::Pin;
use std::time::Duration;
use tokio::time::Instant;

/// A push waits for its files until this long after it began. The app gives it
/// 30 seconds, and what comes before the files must still be sent in them.
pub(super) const MAX_FILE_PUSH: Duration = Duration::from_secs(20);

/// A large-file call can run out of time even before the relay asks for a
/// part. Carry the outstanding manifest or presence check into the next call
/// along with the refusals it has already heard. Never carry file bytes.
#[derive(Default)]
pub(super) struct FileScan {
    resume: Option<(Option<RelayConfiguration>, String, Instant)>,
    progress: PushWorkspaceProgress,
    pending: Option<PendingCheck>,
    /// When we asked which parts were missing, even across calls.
    asked: Option<Instant>,
    /// The first batch's wait, for refusals throughout this scan.
    since: Option<Instant>,
    part: Option<PendingPart>,
}

struct PendingPart {
    reply: UploadReply,
    /// The lane may have been occupied by a different push's upload.
    covers_batch: bool,
}

struct PendingCheck {
    request: RelayIoRequest,
    answer: Pin<Box<dyn Future<Output = Result<RelayIoResponse, RelayError>> + Send>>,
    _stop: tokio_util::sync::DropGuard,
}

impl FileScan {
    pub(super) fn begin(
        &mut self,
        account: Option<&RelayConfiguration>,
        workspace: &str,
        transport: &DeferredRelayTransport,
    ) {
        if let Some((previous, home, at)) = self.resume.take()
            && previous.as_ref() == account
            && home == workspace
            && at.elapsed() < UNCLAIMED_FOR
        {
            transport
                .push_progress
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take_file_scan(&mut self.progress);
        } else {
            *self = Self::default();
        }
    }

    pub(super) fn pause(
        &mut self,
        account: Option<RelayConfiguration>,
        workspace: String,
        transport: &DeferredRelayTransport,
    ) {
        self.resume = Some((account, workspace, Instant::now()));
        let mut progress = transport
            .push_progress
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.progress.take_file_scan(&mut progress);
    }

    pub(super) fn check<F, Fut>(
        &mut self,
        request: RelayIoRequest,
        stop: CancellationToken,
        execute_io: &F,
    ) where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let token = stop.child_token();
        self.asked = Some(Instant::now());
        self.pending = Some(PendingCheck {
            answer: Box::pin(execute_io(request.clone(), token.clone())),
            request,
            _stop: token.drop_guard(),
        });
    }

    /// Consume a reply even if the file changed while the caller was away.
    /// A sign-in failure applies to the account. Every other answer is only
    /// available to a replay of the exact request, including the feed.
    pub(super) async fn ready(
        &mut self,
        started: Instant,
        transport: &DeferredRelayTransport,
    ) -> Result<bool, RuntimeError> {
        // Hear the last part before asking what's still missing. The file
        // may no longer need sending, or a regular push may have waited for
        // the same upload. Neither should swallow an expired sign-in.
        let by = started + MAX_FILE_PUSH;
        if let Some(part) = &mut self.part {
            let Some((_, sent)) = part.reply.wait(by).await else {
                return Ok(false);
            };
            if sent.is_ok() && part.covers_batch {
                transport
                    .push_progress
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .finish_file_batch();
            }
            self.part = None;
            if matches!(sent, Err(RelayError::Unauthorized)) {
                return Err(RuntimeError::Relay(RelayError::Unauthorized));
            }
        }
        let Some(mut check) = self.pending.take() else {
            return Ok(true);
        };
        let Ok(result) = tokio::time::timeout_at(by, &mut check.answer).await else {
            self.pending = Some(check);
            return Ok(false);
        };
        if matches!(result, Err(RelayError::Unauthorized)) {
            return Err(RuntimeError::Relay(RelayError::Unauthorized));
        }
        transport.complete(check.request, result);
        Ok(true)
    }
}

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
    began: Instant,
    reply: UploadReply,
    /// Cancelled once it must stop. What it answers then says nothing.
    stopped: CancellationToken,
    /// Stops it once nothing holds it here.
    _stops: tokio_util::sync::DropGuard,
}

type Sent = (Instant, Result<(), RelayError>);

/// The lane records arrivals and exact batch refusals. An interrupted
/// scan can also hear this one reply without keeping the request alive.
#[derive(Clone)]
struct UploadReply {
    asked_at: Arc<Mutex<Instant>>,
    sent: tokio::sync::watch::Receiver<Option<Sent>>,
}

impl UploadReply {
    async fn wait(&mut self, by: Instant) -> Option<Sent> {
        *self
            .asked_at
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
        let answer = tokio::time::timeout_at(by, self.sent.wait_for(Option::is_some))
            .await
            .ok()?;
        Some(
            answer
                .ok()
                .and_then(|sent| sent.clone())
                .unwrap_or_else(|| (Instant::now(), Err(relay_io_aborted()))),
        )
    }
}

#[derive(Default)]
struct Uploads {
    to: Option<Destination>,
    running: Option<Upload>,
    window: FileWindow,
    /// The files that arrived a short time ago, and when. A push that asked the
    /// server before then was told they are missing.
    arrived: HashMap<String, Instant>,
    /// An ended sign-in or a link failure reaches every waiting push.
    failed: Option<(Instant, RelayError)>,
    /// A refusal applies only to the exact batch. Another file might share
    /// just one part with it, or hear the answer while waiting for the link.
    refused: HashMap<Vec<String>, Refusal>,
}

struct Refusal {
    at: Instant,
    error: RelayError,
    // Keep it while the same scan still needs it. A long series of slow
    // refusals can take longer than the idle timeout.
    last_claim: Option<Instant>,
}

/// The files that the pushes of one store are sending, one request at a time.
/// Two at once would share a slow link, and two pushes would send the same file.
#[derive(Clone, Default)]
pub(super) struct FileUploads(Arc<tokio::sync::Mutex<Uploads>>);

impl FileUploads {
    /// Sends `files` for the push that began at `began`, except those that are
    /// on their way or have arrived since. None if they are not all there when
    /// the push has to answer. They then go on until `stop`. A large-file scan
    /// can span several pushes. It needs earlier refusals as well as the one
    /// that took too long, or each new push can time out on an earlier file.
    pub(super) async fn send<F, Fut>(
        &self,
        files: &[BlobUploadRequest],
        account: Option<&RelayConfiguration>,
        began: Instant,
        mut scan: Option<&mut FileScan>,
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
        uploads
            .refused
            .retain(|_, r| r.last_claim.unwrap_or(r.at).elapsed() < UNCLAIMED_FOR);
        let asked = scan.as_ref().and_then(|scan| scan.asked).unwrap_or(began);
        let since = scan
            .as_deref_mut()
            .map_or(began, |scan| *scan.since.get_or_insert(began));
        loop {
            if let Some((at, error)) = &uploads.failed
                && *at >= began
            {
                return Some(Err(error.clone()));
            }
            let mut missing: Vec<_> = files
                .iter()
                .filter(|file| {
                    let arrived = uploads.arrived.get(&file.sha256);
                    arrived.is_none_or(|at| *at < asked)
                })
                .collect();
            if missing.is_empty() {
                return Some(Ok(()));
            }
            if !uploads.window.is_open() {
                missing.truncate(dohc_engine_sync::MAX_BLOB_UPLOAD_BATCH);
            }
            let batch: Vec<_> = missing.iter().map(|file| file.sha256.clone()).collect();
            if let Some(refusal) = uploads.refused.get_mut(&batch)
                && (refusal.last_claim.is_none() || refusal.at >= since)
            {
                refusal.last_claim = Some(Instant::now());
                return Some(Err(refusal.error.clone()));
            }
            // One that was stopped starts over.
            let running = match &mut uploads.running {
                Some(running) if !running.stopped.is_cancelled() => running,
                running => running.insert(Upload::start(&missing, stop.child_token(), execute_io)),
            };
            let Some((at, sent)) = running.reply.wait(answer_by).await else {
                if let Some(scan) = scan {
                    scan.part = Some(PendingPart {
                        reply: running.reply.clone(),
                        covers_batch: batch.iter().all(|part| running.sha256s.contains(part)),
                    });
                }
                return None;
            };
            let sha256s = std::mem::take(&mut running.sha256s);
            let took = at.duration_since(running.began);
            uploads.running = None;
            match &sent {
                Ok(()) => uploads.window.arrived(sha256s.len(), true, took),
                Err(_) => uploads.window.failed(),
            }
            match sent {
                Ok(()) => {
                    uploads.refused.remove(&sha256s);
                    uploads
                        .arrived
                        .extend(sha256s.into_iter().map(|sha256| (sha256, at)));
                }
                Err(error) if at.elapsed() < UNCLAIMED_FOR => {
                    if !error.is_file_refusal() {
                        uploads.failed = Some((at, error.clone()));
                        return Some(Err(error));
                    }
                    uploads.refused.insert(
                        sha256s,
                        Refusal {
                            at,
                            error,
                            last_claim: None,
                        },
                    );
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
        let (answer, sent) = tokio::sync::watch::channel(None);
        tokio::spawn(async move {
            // Its threads stop with this task.
            let _stops = token.drop_guard();
            let result = tokio::select! {
                biased;
                () = stop.cancelled() => Err(RelayError::Partitioned),
                () = unclaimed => {
                    stop.cancel();
                    Err(RelayError::Partitioned)
                }
                answer = sending => answer,
            };
            let sent = match result {
                Ok(RelayIoResponse::UploadBlob) => Ok(()),
                Ok(_) => Err(RelayError::InvalidResponse),
                // The upload can hear the stop before this task does.
                Err(_) if stop.is_cancelled() => Err(RelayError::Partitioned),
                Err(error) => Err(error),
            };
            let _ = answer.send(Some((Instant::now(), sent)));
        });
        Self {
            sha256s: files.iter().map(|file| file.sha256.clone()).collect(),
            began: Instant::now(),
            reply: UploadReply { asked_at, sent },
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
