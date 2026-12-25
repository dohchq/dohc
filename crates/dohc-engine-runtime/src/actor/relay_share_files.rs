//! The files of a received share's page, which go on arriving when the pull that
//! waits for them has to answer. The next pull takes them from here.
use super::relay_file_downloads::ends_access;
use super::*;
use dohc_engine_sync::ShareRefusals;
use std::time::Duration;
use tokio::time::Instant;

/// How long they stay with no pull coming for them. The shares added to one home
/// are pulled in turn, and each may wait half a minute for its files.
const UNCLAIMED_FOR: Duration = Duration::from_secs(600);

type SharedFile = Result<BlobDownloadResponse, RelayError>;

struct Batch {
    files: Vec<ShareBlobRequest>,
    /// Cancelled once it must stop. What it answers then says nothing.
    stopped: CancellationToken,
    /// The first of `files`, as many as were downloaded together.
    arrives: tokio::task::JoinHandle<Result<Vec<SharedFile>, RelayError>>,
    /// Stops it once nothing holds it here.
    _stops: tokio_util::sync::DropGuard,
}

#[derive(Default)]
struct Arriving {
    /// Whose files these are.
    account: Option<RelayConfiguration>,
    running: Option<Batch>,
    /// What has arrived and no pull has taken.
    here: Vec<(ShareBlobRequest, SharedFile)>,
    /// When a pull last asked for files.
    asked_at: Option<Instant>,
    /// Something waits to drop what no pull asks for.
    watched: bool,
}

/// The files that the pulls of one received share wait for, one batch at a time.
#[derive(Clone, Default)]
pub(super) struct ShareFiles {
    arriving: Arc<tokio::sync::Mutex<Arriving>>,
    /// What the pulls of the page have refused so far.
    refused: ShareRefusals,
}

impl ShareFiles {
    pub(super) fn refused(&self) -> &ShareRefusals {
        &self.refused
    }

    /// The first files of `asked`, once at least one is here. None if none is by
    /// `answer_by`. Whatever is on its way goes on until `stop`.
    pub(super) async fn receive<F, Fut>(
        &self,
        asked: &[ShareBlobRequest],
        account: Option<&RelayConfiguration>,
        answer_by: Instant,
        stop: &CancellationToken,
        closed: &CancellationToken,
        execute_io: &F,
    ) -> Option<Result<Vec<SharedFile>, RelayError>>
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        // Another pull of this share may be waiting.
        let mut arriving = tokio::time::timeout_at(answer_by, self.arriving.lock())
            .await
            .ok()?;
        if arriving.account.as_ref() != account {
            arriving.clear();
            arriving.account = account.cloned();
        }
        self.watch(&mut arriving, closed);
        loop {
            arriving.asked_at = Some(Instant::now());
            let files = arriving.take(asked);
            if !files.is_empty() {
                return Some(Ok(files));
            }
            let running = match arriving.running.take() {
                // One that was stopped, or brings nothing this page still names,
                // makes room.
                Some(running)
                    if !running.stopped.is_cancelled()
                        && running.files.iter().any(|file| asked.contains(file)) =>
                {
                    running
                }
                _ => {
                    arriving.here.retain(|(file, _)| asked.contains(file));
                    let missing = asked
                        .iter()
                        .filter(|file| arriving.here.iter().all(|(here, _)| here != *file));
                    Batch::start(missing.cloned().collect(), stop.child_token(), execute_io)
                }
            };
            let running = arriving.running.insert(running);
            let arrived = tokio::time::timeout_at(answer_by, &mut running.arrives)
                .await
                .ok()?;
            let files = std::mem::take(&mut running.files);
            arriving.running = None;
            match arrived.unwrap_or_else(|_| Err(relay_io_aborted())) {
                Ok(arrived) if (1..=files.len()).contains(&arrived.len()) => {
                    arriving.here.extend(files.into_iter().zip(arrived));
                }
                Ok(_) => return Some(Err(RelayError::InvalidResponse)),
                Err(error) => return Some(Err(error)),
            }
        }
    }

    /// Drops what is left once a pull has stored its whole page, or this account
    /// may read nothing more here.
    pub(super) fn pull_ends(&self, answer: &Result<RelayOperationOutcome, RuntimeError>) {
        let done = match answer {
            Ok(outcome) => matches!(outcome, RelayOperationOutcome::ShareViewPulled(_)),
            Err(RuntimeError::Relay(RelayError::ShareUnavailable)) => true,
            Err(error) => ends_access(error),
        };
        // Another pull that waits here still wants them.
        if done && let Ok(mut arriving) = self.arriving.try_lock() {
            arriving.clear();
            self.refused.clear();
        }
    }

    /// Drops everything once no pull comes for it any more, or the store closes.
    fn watch(&self, arriving: &mut Arriving, closed: &CancellationToken) {
        if std::mem::replace(&mut arriving.watched, true) {
            return;
        }
        let mut until = Instant::now() + UNCLAIMED_FOR;
        let held = Arc::downgrade(&self.arriving);
        let closed = closed.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = closed.cancelled() => {}
                    () = tokio::time::sleep_until(until) => {}
                }
                let Some(held) = held.upgrade() else {
                    return;
                };
                let mut arriving = held.lock().await;
                until = arriving
                    .asked_at
                    .map_or(until, |asked_at| asked_at + UNCLAIMED_FOR);
                if closed.is_cancelled() || until <= Instant::now() {
                    arriving.clear();
                    arriving.watched = false;
                    return;
                }
            }
        });
    }
}

impl Arriving {
    fn clear(&mut self) {
        // Dropping a batch stops it.
        self.running = None;
        self.here.clear();
    }

    /// The first files of `asked` that are here.
    fn take(&mut self, asked: &[ShareBlobRequest]) -> Vec<SharedFile> {
        asked
            .iter()
            .map_while(|file| {
                let at = self.here.iter().position(|(here, _)| here == file)?;
                Some(self.here.swap_remove(at).1)
            })
            .collect()
    }
}

impl Batch {
    fn start<F, Fut>(
        files: Vec<ShareBlobRequest>,
        stopped: CancellationToken,
        execute_io: &F,
    ) -> Self
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let token = stopped.child_token();
        let download = execute_io(RelayIoRequest::ShareBlobs(files.clone()), token.clone());
        let stop = stopped.clone();
        let arrives = tokio::spawn(async move {
            // Its threads stop with this task.
            let _stops = token.drop_guard();
            let answer = tokio::select! {
                biased;
                () = stop.cancelled() => Err(RelayError::Partitioned),
                answer = download => answer,
            };
            match answer {
                Ok(RelayIoResponse::ShareBlobs(files)) => Ok(files),
                Ok(_) => Err(RelayError::InvalidResponse),
                // The download can hear the stop before this task does.
                Err(_) if stop.is_cancelled() => Err(RelayError::Partitioned),
                Err(error) => Err(error),
            }
        });
        Self {
            files,
            arrives,
            _stops: stopped.clone().drop_guard(),
            stopped,
        }
    }
}
