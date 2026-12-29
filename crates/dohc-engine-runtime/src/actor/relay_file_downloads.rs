//! Downloads of whole files, which go on when the request that asked for them
//! has to answer. The next request takes them from here.
use super::*;
use dohc_engine_sync::{MAX_FILE_DOWNLOAD_BATCH, SMALL_FILE_BYTES, SMALL_FILE_WINDOW};
use std::collections::HashSet;
use std::time::Duration;
use tokio::task::JoinSet;
use tokio::time::Instant;

/// Files that no request asked for in this long are dropped: the app stopped
/// syncing. Between two fetches it may send its own changes first.
pub(super) const UNCLAIMED_FOR: Duration = Duration::from_secs(120);
/// A fetch stores what has arrived at least this often, while more is coming.
const STORE_EVERY: Duration = Duration::from_secs(4);
/// A file that took longer than this shares its link with no other.
const SLOW_FILE: Duration = Duration::from_secs(15);
/// A small file that takes longer waits for the link, not for the round trip.
const QUICK_FILE: Duration = Duration::from_secs(1);

struct FileDownload {
    /// Names one file.
    request: BlobDownloadBatchRequest,
    /// It stops if it turns out larger than `SMALL_FILE_BYTES`.
    only_small: bool,
    /// None while it is running.
    result: Option<Result<BlobDownloadResponse, RelayError>>,
}

impl FileDownload {
    /// Whether it holds, or may come to hold, more than `SMALL_FILE_BYTES`.
    fn may_be_large(&self) -> bool {
        !self.only_small && !self.result.as_ref().is_some_and(is_small)
    }
}

fn is_small(result: &Result<BlobDownloadResponse, RelayError>) -> bool {
    matches!(result, Ok(file) if file.bytes.len() <= SMALL_FILE_BYTES && file.parts.is_none())
}

struct Downloaded {
    request: BlobDownloadBatchRequest,
    took: Duration,
    result: Result<BlobDownloadResponse, RelayError>,
}

/// The downloads of one store, held by the pull that waits for them.
#[derive(Default)]
pub(super) struct FileDownloads {
    /// No more than `MAX_FILE_DOWNLOAD_BATCH`, of which `MAX_BLOB_DOWNLOAD_BATCH`
    /// may be large, but for a file that is needed first.
    files: Vec<FileDownload>,
    /// The files that turned out larger than `SMALL_FILE_BYTES`.
    large: HashSet<String>,
    running: JoinSet<Downloaded>,
    /// How many files may download at once, less one. A batch on a slow link
    /// would finish no file for minutes. Past `MAX_CONCURRENT_BLOB_DOWNLOADS`,
    /// which it reaches only while files are small and quick, files download
    /// `only_small`.
    wider: usize,
    /// How many small files arrived since the last large one.
    small_in_a_row: usize,
    /// The last fetch answered that files are arriving, so what fails until the
    /// next one is still news.
    arriving: bool,
    /// When a fetch last asked for files.
    asked_at: Option<Instant>,
    /// Something waits to drop what no fetch asks for.
    watched: bool,
    /// Whose downloads these are.
    pub(super) account: Option<RelayConfiguration>,
}

/// Whether the relay answered with the list of a file's parts, which the fetch
/// goes on with before any other file.
fn lists_parts(result: &Result<BlobDownloadResponse, RelayError>) -> bool {
    matches!(result, Ok(file) if file.parts.is_some())
}

fn single_files(
    batch: &BlobDownloadBatchRequest,
) -> impl Iterator<Item = BlobDownloadBatchRequest> + '_ {
    batch.blobs.iter().map(|blob| BlobDownloadBatchRequest {
        blobs: vec![blob.clone()],
        ..batch.clone()
    })
}

impl FileDownloads {
    /// Drops the downloads of another account or server.
    pub(super) fn of(&mut self, account: &RelayConfiguration) {
        if self.account.as_ref() != Some(account) {
            self.clear();
            self.account = Some(account.clone());
        }
    }

    fn clear(&mut self) {
        // Dropping a download stops it.
        self.running = JoinSet::new();
        self.files.clear();
        self.large.clear();
    }

    pub(super) fn fetch_begins(&mut self) {
        if !self.arriving {
            self.finish_all();
            self.files
                .retain(|file| !matches!(file.result, Some(Err(_))));
        }
        self.arriving = false;
    }

    pub(super) fn fetch_ends(
        &mut self,
        answer: &Result<RelayOperationOutcome, RuntimeError>,
        transport: &DeferredRelayTransport,
    ) {
        self.arriving = matches!(answer, Ok(RelayOperationOutcome::FilesArriving));
        match answer {
            // Every file of the page is stored.
            Ok(RelayOperationOutcome::PullFetched(_)) => self.clear(),
            Err(error) if ends_access(error) => self.clear(),
            _ => self.take_back(transport),
        }
    }

    /// Takes back the files that `transport` was given and no step read, because
    /// the fetch was cancelled first or now asks for others.
    pub(super) fn take_back(&mut self, transport: &DeferredRelayTransport) {
        for (batch, received) in transport.unread_files() {
            for (request, result) in single_files(&batch).zip(received.results) {
                if !self.is_full(is_small(&result))
                    && self.files.iter().all(|file| file.request != request)
                {
                    self.files.push(FileDownload {
                        request,
                        only_small: false,
                        result: Some(result),
                    });
                }
            }
        }
    }

    fn finish_all(&mut self) {
        while let Some(done) = self.running.try_join_next() {
            self.finish(done);
        }
    }

    fn finish(&mut self, done: Result<Downloaded, tokio::task::JoinError>) {
        let Ok(done) = done else {
            // A download panicked, and does not say which.
            self.running = JoinSet::new();
            for file in &mut self.files {
                file.result.get_or_insert_with(|| Err(relay_io_aborted()));
            }
            return;
        };
        let at = self
            .files
            .iter()
            .position(|file| file.request == done.request);
        let turned_out_large = at.is_some_and(|at| self.files[at].only_small)
            && matches!(
                &done.result,
                Err(RelayError::BlobTooLarge { limit_bytes, .. }) if *limit_bytes == SMALL_FILE_BYTES
            );
        let small = is_small(&done.result);
        if small {
            self.small_in_a_row += 1;
        } else if done.result.is_ok() || turned_out_large {
            self.small_in_a_row = 0;
        }
        // What arrived of a file that turns out large is lost, so each such file
        // makes the next guess wait for longer.
        let likely_small =
            self.small_in_a_row >= SMALL_FILE_WINDOW * (1 + 4 * self.large.len().min(4)) / 2;
        if done.took >= SLOW_FILE {
            self.wider = 0;
        } else if done.took >= STORE_EVERY || turned_out_large {
            self.wider = self.wider.min(MAX_CONCURRENT_BLOB_DOWNLOADS - 1);
        } else if done.result.is_ok() && !lists_parts(&done.result) {
            let most = if likely_small && done.took < QUICK_FILE {
                SMALL_FILE_WINDOW
            } else {
                MAX_CONCURRENT_BLOB_DOWNLOADS
            };
            self.wider = (self.wider * 2 + 1).min(most - 1);
        }
        let Some(at) = at else {
            return;
        };
        if turned_out_large {
            // It starts again as large files do.
            let file = self.files.swap_remove(at);
            self.large.insert(file.request.blobs[0].sha256.clone());
        } else {
            self.files[at].result = Some(done.result);
        }
    }

    /// How many of the first files are here, and whether the fetch must have
    /// them now, because the last one failed or arrives in parts. What is here
    /// after that one stays for later.
    fn here(&self, asked: &[BlobDownloadBatchRequest]) -> (usize, bool) {
        for (at, request) in asked.iter().enumerate() {
            let file = self.files.iter().find(|file| file.request == *request);
            match file.and_then(|file| file.result.as_ref()) {
                Some(result) if result.is_err() || lists_parts(result) => return (at + 1, true),
                Some(_) => {}
                None => return (at, false),
            }
        }
        (asked.len(), false)
    }

    /// The first files of `batch` that are here, up to one that failed, or None
    /// if none is by `answer_by`. Whatever is still running goes on until `stop`.
    pub(super) async fn receive<F, Fut>(
        &mut self,
        batch: &BlobDownloadBatchRequest,
        answer_by: Instant,
        stop: &CancellationToken,
        execute_io: &F,
    ) -> Option<BlobDownloadBatchResponse>
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        self.asked_at = Some(Instant::now());
        let asked: Vec<BlobDownloadBatchRequest> = single_files(batch).collect();
        let store_by = answer_by.min(Instant::now() + STORE_EVERY);
        loop {
            self.finish_all();
            let (here, at_once) = self.here(&asked);
            if here == asked.len()
                || at_once
                || here >= SMALL_FILE_WINDOW
                || here > 0 && Instant::now() >= store_by
            {
                return Some(self.take(&asked[..here]));
            }
            for file in &asked {
                if self.running.len() > self.wider {
                    break;
                }
                if self.files.iter().all(|started| started.request != *file)
                    && let Some(only_small) = self.make_room(file, &asked)
                {
                    self.start(file.clone(), only_small, stop, execute_io);
                }
            }
            // The next file has no room until these are stored.
            if here > 0
                && self.running.len() <= self.wider
                && self.files.iter().all(|file| file.request != asked[here])
            {
                return Some(self.take(&asked[..here]));
            }
            let now = Instant::now();
            if now >= answer_by {
                return None;
            }
            let wait_until = if here > 0 { store_by } else { answer_by };
            tokio::select! {
                biased;
                Some(done) = self.running.join_next() => self.finish(done),
                () = tokio::time::sleep_until(wait_until) => {}
            }
        }
    }

    /// Whether no file downloads any more, by `answer_by`. A part of a large file
    /// waits for this: it has one request to arrive whole.
    pub(super) async fn all_done(&mut self, answer_by: Instant) -> bool {
        self.asked_at = Some(Instant::now());
        let done = async {
            while let Some(done) = self.running.join_next().await {
                self.finish(done);
            }
        };
        tokio::time::timeout_at(answer_by, done).await.is_ok()
    }

    /// Whether one more file is too many.
    fn is_full(&self, small: bool) -> bool {
        self.files.len() >= MAX_FILE_DOWNLOAD_BATCH
            || !small
                && self.files.iter().filter(|file| file.may_be_large()).count()
                    >= MAX_BLOB_DOWNLOAD_BATCH
    }

    /// Whether `file` may start, and then whether it must be small.
    fn make_room(
        &mut self,
        file: &BlobDownloadBatchRequest,
        asked: &[BlobDownloadBatchRequest],
    ) -> Option<bool> {
        let any_size = self
            .files
            .iter()
            .filter(|file| file.result.is_none() && !file.only_small)
            .count();
        if any_size < MAX_CONCURRENT_BLOB_DOWNLOADS && self.make_room_for(file, false, asked) {
            return Some(false);
        }
        let blob = &file.blobs[0];
        (self.wider >= MAX_CONCURRENT_BLOB_DOWNLOADS
            && blob.limit_bytes > SMALL_FILE_BYTES
            && !self.large.contains(&blob.sha256)
            && self.make_room_for(file, true, asked))
        .then_some(true)
    }

    /// Room for one more file, if need be instead of one that this fetch does
    /// not ask for next. The first file always has room, or the files after it
    /// could keep it out.
    fn make_room_for(
        &mut self,
        file: &BlobDownloadBatchRequest,
        small: bool,
        asked: &[BlobDownloadBatchRequest],
    ) -> bool {
        while self.is_full(small)
            && let Some(unasked) = self
                .files
                .iter()
                .position(|file| file.result.is_some() && !asked.contains(&file.request))
        {
            self.files.swap_remove(unasked);
        }
        !self.is_full(small) || *file == asked[0]
    }

    fn start<F, Fut>(
        &mut self,
        request: BlobDownloadBatchRequest,
        only_small: bool,
        stop: &CancellationToken,
        execute_io: &F,
    ) where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let token = stop.child_token();
        let asked = BlobDownloadBatchRequest {
            likely_small: only_small,
            ..request.clone()
        };
        let download = execute_io(RelayIoRequest::DownloadFile(asked), token.clone());
        self.files.push(FileDownload {
            request: request.clone(),
            only_small,
            result: None,
        });
        let started = Instant::now();
        self.running.spawn(async move {
            // Its thread stops with this task.
            let _stops = token.clone().drop_guard();
            let answer = tokio::select! {
                biased;
                () = token.cancelled() => Err(RelayError::Partitioned),
                answer = download => answer,
            };
            let result = match answer {
                Ok(RelayIoResponse::DownloadBlobs(mut response)) if response.results.len() == 1 => {
                    response.results.remove(0)
                }
                Ok(_) => Err(RelayError::InvalidResponse),
                // The download can hear the stop before this task does.
                Err(_) if token.is_cancelled() => Err(RelayError::Partitioned),
                Err(error) => Err(error),
            };
            Downloaded {
                request,
                took: started.elapsed(),
                result,
            }
        });
    }

    fn take(&mut self, files: &[BlobDownloadBatchRequest]) -> BlobDownloadBatchResponse {
        let results = files
            .iter()
            .filter_map(|request| {
                let at = self
                    .files
                    .iter()
                    .position(|file| file.request == *request)?;
                self.files.swap_remove(at).result
            })
            .collect();
        BlobDownloadBatchResponse { results }
    }
}

/// Whether the server lets this account read nothing more here.
pub(super) fn ends_access(error: &RuntimeError) -> bool {
    matches!(
        error,
        RuntimeError::Relay(
            RelayError::Unauthorized
                | RelayError::Forbidden
                | RelayError::IdentityRequired
                | RelayError::IdentityNotRecognized
                | RelayError::WorkspaceUnavailable
                | RelayError::EpochSuperseded
                | RelayError::StreamIdentityMismatch
        )
    )
}

impl PullPermit {
    /// Stops every file. A handle to the store may outlive it.
    pub(in crate::actor) fn close(&self) {
        self.closed.cancel();
        self.stop_files();
    }

    /// Cancelled when the files that begin now must stop.
    pub(super) fn stop(&self) -> CancellationToken {
        let stop = self.stop.lock();
        stop.unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(super) fn stop_files(&self) {
        let stop = self.stop.lock();
        std::mem::take(&mut *stop.unwrap_or_else(std::sync::PoisonError::into_inner)).cancel();
    }

    /// Drops what `downloads` holds once no fetch comes for it any more, or the
    /// store closes.
    pub(super) fn watch(&self, downloads: &mut FileDownloads) {
        if std::mem::replace(&mut downloads.watched, true) {
            return;
        }
        let mut until = Instant::now() + UNCLAIMED_FOR;
        let held = Arc::downgrade(&self.held);
        let closed = self.closed.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = closed.cancelled() => {}
                    () = tokio::time::sleep_until(until) => {}
                }
                let Some(held) = held.upgrade() else {
                    return;
                };
                let mut downloads = held.lock().await;
                until = downloads
                    .asked_at
                    .map_or(until, |asked_at| asked_at + UNCLAIMED_FOR);
                if closed.is_cancelled() || until <= Instant::now() {
                    downloads.clear();
                    downloads.watched = false;
                    return;
                }
            }
        });
    }
}
