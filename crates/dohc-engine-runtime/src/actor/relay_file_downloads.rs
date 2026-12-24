//! Downloads of whole files, which go on when the request that asked for them
//! has to answer. The next request takes them from here.
use super::*;
use std::time::Duration;
use tokio::task::JoinSet;
use tokio::time::Instant;

/// Downloads that no fetch asked for in this long are dropped: the app stopped
/// syncing. Between two fetches it may send its own changes first.
const UNCLAIMED_FOR: Duration = Duration::from_secs(120);
/// A fetch stores what has arrived at least this often, while more is coming.
const STORE_EVERY: Duration = Duration::from_secs(4);
/// A file that took longer than this shares its link with no other.
const SLOW_FILE: Duration = Duration::from_secs(15);

struct FileDownload {
    /// Names one file.
    request: BlobDownloadBatchRequest,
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
    /// At most `MAX_BLOB_DOWNLOAD_BATCH`, so no more is held than a batch.
    files: Vec<FileDownload>,
    running: JoinSet<Downloaded>,
    /// How many files may download at once, less one. A batch on a slow link
    /// would finish no file for minutes.
    wider: usize,
    /// The last fetch answered that files are arriving, so what fails until the
    /// next one is still news.
    arriving: bool,
    fetches: u64,
    /// Something waits to drop what no fetch asks for.
    watched: bool,
    /// Whose downloads these are.
    pub(super) account: Option<RelayConfiguration>,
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
    }

    pub(super) fn fetch_begins(&mut self) {
        self.fetches += 1;
        if !self.arriving {
            self.finish_all();
            self.files
                .retain(|file| !matches!(file.result, Some(Err(_))));
        }
        self.arriving = false;
    }

    pub(super) fn fetch_ends(&mut self, arriving: bool) {
        self.arriving = arriving;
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
        self.wider = if done.took < STORE_EVERY {
            (self.wider * 2 + 1).min(MAX_CONCURRENT_BLOB_DOWNLOADS - 1)
        } else if done.took < SLOW_FILE {
            self.wider
        } else {
            0
        };
        if let Some(file) = self
            .files
            .iter_mut()
            .find(|file| file.request == done.request)
        {
            file.result = Some(done.result);
        }
    }

    /// How many of the first files are here, and whether the last one failed.
    /// What arrived after a failed one stays for the next fetch.
    fn here(&self, asked: &[BlobDownloadBatchRequest]) -> (usize, bool) {
        for (at, request) in asked.iter().enumerate() {
            let file = self.files.iter().find(|file| file.request == *request);
            match file.and_then(|file| file.result.as_ref()) {
                Some(Ok(_)) => {}
                Some(Err(_)) => return (at + 1, true),
                None => return (at, false),
            }
        }
        (asked.len(), false)
    }

    /// The first files of `batch` that are here, up to one that failed, or None
    /// if none is by `answer_by`. Whatever is still running goes on.
    pub(super) async fn receive<F, Fut>(
        &mut self,
        batch: &BlobDownloadBatchRequest,
        answer_by: Instant,
        execute_io: &F,
    ) -> Option<BlobDownloadBatchResponse>
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let asked: Vec<BlobDownloadBatchRequest> = batch
            .blobs
            .iter()
            .map(|blob| BlobDownloadBatchRequest {
                blobs: vec![blob.clone()],
                ..batch.clone()
            })
            .collect();
        let store_by = answer_by.min(Instant::now() + STORE_EVERY);
        loop {
            self.finish_all();
            let (here, failed) = self.here(&asked);
            if here == asked.len() || failed || here > 0 && Instant::now() >= store_by {
                return Some(self.take(&asked[..here]));
            }
            for file in &asked {
                if self.running.len() > self.wider {
                    break;
                }
                if self.files.iter().all(|started| started.request != *file)
                    && self.make_room(&asked)
                {
                    self.start(file.clone(), execute_io);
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

    /// Room for one more file, if need be instead of one that this fetch does
    /// not ask for next.
    fn make_room(&mut self, asked: &[BlobDownloadBatchRequest]) -> bool {
        if self.files.len() >= MAX_BLOB_DOWNLOAD_BATCH
            && let Some(unasked) = self
                .files
                .iter()
                .position(|file| file.result.is_some() && !asked.contains(&file.request))
        {
            self.files.swap_remove(unasked);
        }
        self.files.len() < MAX_BLOB_DOWNLOAD_BATCH
    }

    fn start<F, Fut>(&mut self, request: BlobDownloadBatchRequest, execute_io: &F)
    where
        F: Fn(RelayIoRequest, CancellationToken) -> Fut,
        Fut: Future<Output = Result<RelayIoResponse, RelayError>> + Send + 'static,
    {
        let token = CancellationToken::new();
        let download = execute_io(RelayIoRequest::DownloadFile(request.clone()), token.clone());
        self.files.push(FileDownload {
            request: request.clone(),
            result: None,
        });
        let started = Instant::now();
        self.running.spawn(async move {
            // Its thread stops with this task.
            let _stops = token.drop_guard();
            let result = match download.await {
                Ok(RelayIoResponse::DownloadBlobs(mut response)) if response.results.len() == 1 => {
                    response.results.remove(0)
                }
                Ok(_) => Err(RelayError::InvalidResponse),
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

impl PullPermit {
    /// Drops what `downloads` holds once no fetch comes for it any more.
    pub(super) fn watch(&self, downloads: &mut FileDownloads) {
        if std::mem::replace(&mut downloads.watched, true) {
            return;
        }
        let mut fetches = downloads.fetches;
        let held = Arc::downgrade(&self.held);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(UNCLAIMED_FOR).await;
                let Some(held) = held.upgrade() else {
                    return;
                };
                let mut downloads = held.lock().await;
                if downloads.fetches == fetches || downloads.files.is_empty() {
                    downloads.clear();
                    downloads.watched = false;
                    return;
                }
                fetches = downloads.fetches;
            }
        });
    }
}
