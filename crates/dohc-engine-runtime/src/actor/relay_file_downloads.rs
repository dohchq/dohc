//! Downloads of whole files, which go on when the request that asked for them
//! has to answer. The next request takes them from here.
use super::*;
use dohc_engine_sync::{FILE_WINDOW, SMALL_BLOB_BYTES};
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

/// Lets a home move `FILE_WINDOW` files at once one way, after enough small ones
/// in a row arrived quickly.
pub(super) struct FileWindow {
    in_a_row: usize,
    needed: usize,
}

impl Default for FileWindow {
    fn default() -> Self {
        Self {
            in_a_row: 0,
            needed: FILE_WINDOW,
        }
    }
}

impl FileWindow {
    pub(super) fn is_open(&self) -> bool {
        self.in_a_row >= self.needed
    }

    pub(super) fn arrived(&mut self, files: usize, small: bool, took: Duration) {
        self.in_a_row = if small && took < STORE_EVERY {
            self.in_a_row + files
        } else {
            0
        };
    }

    /// The relay may allow fewer at once, so each failure while this is open
    /// keeps it shut for longer.
    pub(super) fn failed(&mut self) {
        if self.is_open() {
            self.needed = (self.needed * 16).min(2048);
        }
        self.in_a_row = 0;
    }
}

struct FileDownload {
    /// Names one file.
    request: BlobDownloadBatchRequest,
    /// It is past `MAX_CONCURRENT_BLOB_DOWNLOADS`, for small files only.
    extra: bool,
    /// None while it is running.
    result: Option<Result<BlobDownloadResponse, RelayError>>,
}

struct Downloaded {
    request: BlobDownloadBatchRequest,
    took: Duration,
    result: Result<BlobDownloadResponse, RelayError>,
}

/// The downloads of one store, held by the pull that waits for them.
#[derive(Default)]
pub(super) struct FileDownloads {
    /// No more than `MAX_BLOB_DOWNLOAD_BATCH`, but for a file that is needed first.
    files: Vec<FileDownload>,
    running: JoinSet<Downloaded>,
    /// How many files may download at once, less one. A batch on a slow link
    /// would finish no file for minutes.
    wider: usize,
    window: FileWindow,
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
            self.window = FileWindow::default();
            self.account = Some(account.clone());
        }
    }

    fn clear(&mut self) {
        // Dropping a download stops it.
        self.running = JoinSet::new();
        self.files.clear();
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
                if self.files.len() < MAX_BLOB_DOWNLOAD_BATCH
                    && self.files.iter().all(|file| file.request != request)
                {
                    self.files.push(FileDownload {
                        request,
                        extra: false,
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
        match &done.result {
            Ok(file) => {
                let small = file.parts.is_none() && file.bytes.len() <= SMALL_BLOB_BYTES;
                self.window.arrived(1, small, done.took);
            }
            Err(_) => self.window.failed(),
        }
        if done.took >= SLOW_FILE {
            self.wider = 0;
        } else if done.took < STORE_EVERY && done.result.is_ok() && !lists_parts(&done.result) {
            self.wider = (self.wider * 2 + 1).min(FILE_WINDOW - 1);
        }
        // A hosted replica reads through a socket, with few threads.
        let is_replica = |account: &RelayConfiguration| account.socket_path.is_some();
        if !self.window.is_open() || self.account.as_ref().is_some_and(is_replica) {
            self.wider = self.wider.min(MAX_CONCURRENT_BLOB_DOWNLOADS - 1);
        }
        if let Some(file) = self
            .files
            .iter_mut()
            .find(|file| file.request == done.request)
        {
            file.result = Some(done.result);
        }
    }

    fn has_failed(&self, file: &BlobDownloadBatchRequest) -> bool {
        self.files
            .iter()
            .any(|held| held.request == *file && matches!(held.result, Some(Err(_))))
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
            if here == asked.len() || at_once || here > 0 && Instant::now() >= store_by {
                return Some(self.take(&asked[..here]));
            }
            // The fetch ends with the first file that failed.
            let failed = asked.iter().position(|file| self.has_failed(file));
            for file in &asked[..failed.unwrap_or(asked.len())] {
                if self.running.len() > self.wider {
                    break;
                }
                if self.files.iter().all(|started| started.request != *file)
                    && self.make_room(file, &asked)
                {
                    self.start(file.clone(), stop, execute_io);
                }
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

    /// Room for one more file, if need be instead of one that this fetch does
    /// not ask for next. The first file always has room, or the files after it
    /// could keep it out.
    fn make_room(
        &mut self,
        file: &BlobDownloadBatchRequest,
        asked: &[BlobDownloadBatchRequest],
    ) -> bool {
        while self.files.len() >= MAX_BLOB_DOWNLOAD_BATCH
            && let Some(unasked) = self
                .files
                .iter()
                .position(|file| file.result.is_some() && !asked.contains(&file.request))
        {
            self.files.swap_remove(unasked);
        }
        self.files.len() < MAX_BLOB_DOWNLOAD_BATCH || *file == asked[0]
    }

    fn start<F, Fut>(
        &mut self,
        request: BlobDownloadBatchRequest,
        stop: &CancellationToken,
        execute_io: &F,
    ) where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let token = stop.child_token();
        let ordinary = self
            .files
            .iter()
            .filter(|file| file.result.is_none() && !file.extra);
        let extra = ordinary.count() >= MAX_CONCURRENT_BLOB_DOWNLOADS;
        let asked = BlobDownloadBatchRequest {
            likely_small: extra,
            ..request.clone()
        };
        let download = execute_io(RelayIoRequest::DownloadFile(asked), token.clone());
        self.files.push(FileDownload {
            request: request.clone(),
            extra,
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
