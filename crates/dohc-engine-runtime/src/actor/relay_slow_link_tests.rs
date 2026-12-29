//! Ordinary files that arrive over a link too slow for one request, asked for
//! the way the app does: 30 seconds a request, and again after a failure.
use super::*;
use dohc_engine_storage::{FILE_PART_BYTES, hex_sha256};
use dohc_engine_sync::{FileParts, ReplicationEnvelope, SMALL_FILE_BYTES, SMALL_FILE_WINDOW};
use std::time::Duration;
use tokio::time::Instant;

#[path = "relay_slow_share_tests.rs"]
mod relay_slow_share_tests;

/// The app's deadline for one request, and its shortest wait after a failure.
const DEADLINE: Duration = Duration::from_secs(30);
const BACKOFF: Duration = Duration::from_secs(5);
const KIB: usize = 1024;

/// A relay with one page of new files behind a link that carries
/// `bytes_a_second`, shared in turn by whatever is being downloaded.
struct SlowLink {
    files: Vec<Vec<u8>>,
    bytes_a_second: usize,
    link: tokio::sync::Mutex<()>,
    carried: Mutex<usize>,
    /// Refuses this file once.
    refused: Mutex<Option<usize>>,
    /// The share's log calls this file text, which it is not.
    called_text: Mutex<Option<usize>>,
    /// The next file fails once its bytes are here.
    fails_at_end: Mutex<bool>,
    /// How many files download now, and the most that ever did.
    at_once: Mutex<(usize, usize)>,
    /// The same, of those over `SMALL_FILE_BYTES`.
    large_at_once: Mutex<(usize, usize)>,
    /// How many downloads stopped because their file was not small.
    not_small: Mutex<usize>,
    /// How long the log takes to answer.
    log_takes: Mutex<Duration>,
    /// How many fetches have asked for the log.
    log_asked: Mutex<usize>,
}

impl SlowLink {
    fn new(files: usize, bytes: usize, bytes_a_second: usize) -> Arc<Self> {
        let file = |file| {
            let mut content = vec![file as u8; bytes];
            content[0] = 200;
            content
        };
        Self::with((0..files).map(file).collect(), bytes_a_second)
    }

    fn with(files: Vec<Vec<u8>>, bytes_a_second: usize) -> Arc<Self> {
        Arc::new(Self {
            files,
            bytes_a_second,
            link: tokio::sync::Mutex::default(),
            carried: Mutex::default(),
            refused: Mutex::default(),
            called_text: Mutex::default(),
            fails_at_end: Mutex::default(),
            at_once: Mutex::default(),
            large_at_once: Mutex::default(),
            not_small: Mutex::default(),
            log_takes: Mutex::default(),
            log_asked: Mutex::default(),
        })
    }

    fn bytes(&self) -> usize {
        self.files.iter().map(Vec::len).sum()
    }

    /// How long the link needs for every file once.
    fn needs(&self) -> Duration {
        Duration::from_secs((self.bytes() / self.bytes_a_second) as u64)
    }

    fn page(&self) -> PullResponse {
        let ops = self.files.iter().enumerate().map(|(at, file)| {
            let path = format!("photo-{at}.jpg");
            ReplicationEnvelope {
                workspace_id: "ws".into(),
                origin_id: "photo-peer".into(),
                origin_seq: at as i64,
                op_kind: "moment.append".into(),
                recorded_at_ms: 1_000 + at as i64,
                relay_seq: Some(at as i64 + 1),
                settlement_admission: None,
                admitted_author_snapshot: None,
                payload: serde_json::json!({
                    "momentId": format!("photo-{at}"), "versionId": "main",
                    "objectId": format!("photo-{at}"), "objectCreatedAtMs": 1,
                    "path": path, "recordedAtMs": 1_000 + at, "operation": "write",
                    "payloadAfterBlobSha256": hex_sha256(file),
                    "payloadAfterPath": path,
                    "payloadAfterContentKind": "binary",
                    "payloadBeforeBlobSha256": null, "payloadBeforePath": null,
                    "payloadBeforeContentKind": null,
                    "metadata": {"origin": "sync"}, "beforePresent": "absent",
                    "beforeObjectId": null, "beforeVersionId": null, "beforePath": null,
                    "beforeContentKind": null, "beforeBlobSha256": null,
                    "beforeUpdatedAtMs": null, "beforeLatestMomentId": null,
                    "beforeMetadata": null,
                }),
            }
        });
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: ops.collect(),
            next_cursor: self.files.len() as i64,
            has_more: false,
        }
    }

    fn share_page(&self) -> ShareViewResponse {
        let page = self.page();
        let ops = page.ops.into_iter().map(|mut op| {
            let path = format!("notes/photo-{}.jpg", op.origin_seq);
            op.payload["path"] = path.clone().into();
            op.payload["payloadAfterPath"] = path.into();
            if *self.called_text.lock().unwrap() == Some(op.origin_seq as usize) {
                op.payload["payloadAfterContentKind"] = "text".into();
            }
            dohc_engine_sync::ShareReplicationEnvelope {
                relay_seq: None,
                origin_id: op.origin_id,
                origin_seq: op.origin_seq,
                op_kind: op.op_kind,
                payload: op.payload,
                recorded_at_ms: op.recorded_at_ms,
            }
        });
        ShareViewResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: ops.collect(),
            next_cursor: page.next_cursor,
            has_more: false,
            reach_signatures: None,
        }
    }

    async fn download(
        &self,
        sha256: &str,
        part: Option<usize>,
    ) -> Result<BlobDownloadResponse, RelayError> {
        let files = &self.files;
        let at = files.iter().position(|file| hex_sha256(file) == sha256);
        let at = at.ok_or(RelayError::BlobMissing)?;
        let refused = self
            .refused
            .lock()
            .unwrap()
            .take_if(|refused| *refused == at);
        if refused.is_some() {
            // The files after it can arrive first.
            tokio::time::sleep(Duration::from_secs(2)).await;
            return Err(RelayError::ServerBusy);
        }
        let mut file = files[at].as_slice();
        if let Some(part) = part {
            file = file.chunks(FILE_PART_BYTES).nth(part).unwrap();
        } else if file.len() > dohc_engine_domain::MAX_CAPTURE_BINARY_FILE_BYTES {
            let parts = file.chunks(FILE_PART_BYTES);
            return Ok(BlobDownloadResponse {
                bytes: Vec::new(),
                parts: Some(FileParts {
                    byte_length: file.len() as u64,
                    part_sha256s: parts.map(hex_sha256).collect(),
                }),
            });
        }
        let mut counts = vec![&self.at_once];
        if file.len() > SMALL_FILE_BYTES {
            counts.push(&self.large_at_once);
        }
        for count in &counts {
            let mut at_once = count.lock().unwrap();
            at_once.0 += 1;
            at_once.1 = at_once.1.max(at_once.0);
        }
        for chunk in file.chunks(self.bytes_a_second / 4) {
            let _turn = self.link.lock().await;
            let took = chunk.len() as f64 / self.bytes_a_second as f64;
            tokio::time::sleep(Duration::from_secs_f64(took)).await;
            *self.carried.lock().unwrap() += chunk.len();
        }
        for count in counts {
            count.lock().unwrap().0 -= 1;
        }
        if std::mem::take(&mut *self.fails_at_end.lock().unwrap()) {
            return Err(RelayError::ServerBusy);
        }
        Ok(BlobDownloadResponse {
            bytes: file.to_vec(),
            parts: None,
        })
    }

    async fn answer(&self, request: RelayIoRequest) -> Result<RelayIoResponse, RelayError> {
        match request {
            RelayIoRequest::Pull(_) => {
                *self.log_asked.lock().unwrap() += 1;
                let takes = *self.log_takes.lock().unwrap();
                tokio::time::sleep(takes).await;
                Ok(RelayIoResponse::Pull(self.page()))
            }
            RelayIoRequest::DownloadBlobs(request) | RelayIoRequest::DownloadFile(request) => {
                let mut results = Vec::new();
                for blob in &request.blobs {
                    let too_large = |file: &Vec<u8>| {
                        file.len() > SMALL_FILE_BYTES && hex_sha256(file) == blob.sha256
                    };
                    if request.likely_small && self.files.iter().any(too_large) {
                        *self.not_small.lock().unwrap() += 1;
                        results.push(Err(RelayError::BlobTooLarge {
                            constraint: "MAX_INGEST_BLOB_BYTES",
                            limit_bytes: SMALL_FILE_BYTES,
                            observed: dohc_engine_sync::ObservedBytes::AtLeast(
                                SMALL_FILE_BYTES + 1,
                            ),
                        }));
                        continue;
                    }
                    results.push(self.download(&blob.sha256, blob.part).await);
                }
                Ok(RelayIoResponse::DownloadBlobs(BlobDownloadBatchResponse {
                    results,
                }))
            }
            RelayIoRequest::ShareViewPull(_) => {
                Ok(RelayIoResponse::ShareViewPull(self.share_page()))
            }
            RelayIoRequest::ShareBlobs(requests) => {
                // As many as the client downloads together.
                let together = (KIB * KIB / self.files[0].len()).max(1);
                let mut results = Vec::new();
                for request in requests.iter().take(together) {
                    results.push(self.download(&request.sha256, None).await);
                }
                Ok(RelayIoResponse::ShareBlobs(results))
            }
            other => panic!("unexpected request: {other:?}"),
        }
    }
}

fn home() -> (dohc_engine_testkit::ScratchDir, std::path::PathBuf) {
    let (scratch, path, mut store) = dohc_engine_testkit::open_store();
    dohc_engine_domain::VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    adopt_join_identity(
        &mut store, "ws", "local", "epoch", "stream", 1_000, &NoFaults,
    )
    .unwrap();
    (scratch, path)
}

/// Until this is dropped, a paused clock moves only when a test moves it. It
/// would else jump to the next timer whenever a test waits for the actor.
pub(super) fn hold_clock() -> std::sync::mpsc::Sender<()> {
    let (held, released) = std::sync::mpsc::channel();
    tokio::task::spawn_blocking(move || released.recv());
    held
}

/// Runs `work` while virtual time passes, but only once the actor has done
/// what it was given.
pub(super) async fn as_time_passes<T>(actor: &ActorHandle, work: impl Future<Output = T>) -> T {
    let mut work = std::pin::pin!(work);
    loop {
        let tick = async {
            for _ in 0..4 {
                actor.run(|_store, _cache| Ok(())).await.unwrap();
                tokio::task::yield_now().await;
            }
            tokio::time::advance(Duration::from_millis(100)).await;
        };
        tokio::select! {
            biased;
            done = &mut work => return done,
            () = tick => {}
        }
    }
}

async fn fetch(
    actor: &ActorHandle,
    link: &Arc<SlowLink>,
) -> Result<RelayOperationOutcome, RuntimeError> {
    let token = CancellationToken::new();
    let fetch = fetch_until(actor, link, token.clone());
    as_time_passes(actor, async {
        let mut fetch = std::pin::pin!(fetch);
        tokio::select! {
            biased;
            fetched = &mut fetch => return fetched,
            () = tokio::time::sleep(DEADLINE) => token.cancel(),
        }
        fetch.await
    })
    .await
}

async fn fetch_until(
    actor: &ActorHandle,
    link: &Arc<SlowLink>,
    token: CancellationToken,
) -> Result<RelayOperationOutcome, RuntimeError> {
    let link = Arc::clone(link);
    let fetch = actor.relay_with_io(
        AnsweredBy::default(),
        RelayOperation::FetchPull {
            workspace_id: "ws".into(),
            settle_repairs: false,
        },
        LeaseRegistry::default(),
        token,
        None,
        move |request, _token| {
            let link = Arc::clone(&link);
            async move { link.answer(request).await }
        },
    );
    fetch.await
}

/// Fetches until every file is here, once each, for at most `within`. Returns
/// what the fetches before the last one answered.
async fn all_arrive(link: &Arc<SlowLink>, within: Duration) -> Vec<String> {
    let _held = hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let started = Instant::now();
    let mut answers = Vec::new();
    loop {
        match fetch(&actor, link).await {
            Ok(RelayOperationOutcome::PullFetched(_)) => break,
            Ok(RelayOperationOutcome::FilesArriving) => answers.push("arriving".to_owned()),
            Err(error) => {
                answers.push(format!("{error:?}"));
                as_time_passes(&actor, tokio::time::sleep(BACKOFF)).await;
            }
            Ok(other) => panic!("{other:?}"),
        }
        assert!(
            started.elapsed() < within,
            "not here after {:?}, {} KiB sent of {}: {answers:?}",
            started.elapsed(),
            *link.carried.lock().unwrap() / KIB,
            link.bytes() / KIB,
        );
    }
    all_here(&actor, link).await;
    supervisor.close(&path).unwrap();
    answers
}

/// Every file is stored, and the link carried each once.
async fn all_here(actor: &ActorHandle, link: &SlowLink) {
    let hashes: Vec<String> = link.files.iter().map(|file| hex_sha256(file)).collect();
    let stored = actor
        .run(move |store, _cache| {
            Ok(store.read_with(|conn| {
                let mut stored = 0;
                for sha256 in &hashes {
                    stored += usize::from(
                        dohc_engine_storage::has_binary_blob(conn, sha256)?
                            || dohc_engine_storage::is_stored_in_parts(conn, sha256)?,
                    );
                }
                Ok::<_, dohc_engine_storage::StorageError>(stored)
            })?)
        })
        .await
        .unwrap();
    assert_eq!(stored, link.files.len());
    assert_eq!(*link.carried.lock().unwrap(), link.bytes());
}

#[tokio::test(start_paused = true)]
async fn many_files_arrive_over_a_slow_link() {
    // Eight files need 64 seconds.
    let link = SlowLink::new(20, 512 * KIB, 64 * KIB);
    let answers = all_arrive(&link, link.needs() * 3 / 2).await;
    assert!(
        answers.iter().all(|answer| answer == "arriving"),
        "{answers:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_refused_file_costs_the_others_nothing() {
    for bytes_a_second in [64 * KIB, 64 * KIB * KIB] {
        let link = SlowLink::new(20, 512 * KIB, bytes_a_second);
        *link.refused.lock().unwrap() = Some(3);
        let answers = all_arrive(&link, link.needs() * 3 / 2 + DEADLINE).await;
        let refused = answers.iter().filter(|answer| **answer != "arriving");
        assert_eq!(refused.collect::<Vec<_>>(), ["Relay(ServerBusy)"]);
    }
}

#[tokio::test(start_paused = true)]
async fn files_download_together_over_a_fast_link() {
    let link = SlowLink::new(20, 512 * KIB, 64 * KIB * KIB);
    let answers = all_arrive(&link, DEADLINE).await;
    assert_eq!(answers, Vec::<String>::new(), "one fetch brings them");
    let most = link.at_once.lock().unwrap().1;
    assert_eq!(most, MAX_CONCURRENT_BLOB_DOWNLOADS);
    assert_eq!(*link.not_small.lock().unwrap(), 0);
}

#[tokio::test(start_paused = true)]
async fn small_files_fill_the_window_and_large_ones_do_not() {
    let small = SlowLink::new(100, 2 * KIB, 4 * KIB * KIB);
    let large = SlowLink::new(20, 512 * KIB, KIB).files.clone();
    let mixed = SlowLink::with([small.files.clone(), large].concat(), 4 * KIB * KIB);
    for link in [&small, &mixed] {
        let answers = all_arrive(link, DEADLINE).await;
        assert_eq!(answers, Vec::<String>::new(), "one fetch brings them");
    }
    assert_eq!(small.at_once.lock().unwrap().1, SMALL_FILE_WINDOW);
    let most = mixed.large_at_once.lock().unwrap().1;
    assert!(most <= MAX_CONCURRENT_BLOB_DOWNLOADS, "{most}");
}

/// What arrived of such a file is lost, which a slow link can't make up for.
#[tokio::test(start_paused = true)]
async fn only_the_first_large_files_among_small_ones_start_twice() {
    let small = SlowLink::new(90, 2 * KIB, KIB).files.clone();
    let large = SlowLink::new(10, 300 * KIB, KIB).files.clone();
    let link = SlowLink::with([small, large].concat(), 128 * KIB);
    all_arrive(&link, link.needs() * 3 / 2).await;
    let not_small = *link.not_small.lock().unwrap();
    assert!(not_small <= 2, "{not_small} started twice");
}

/// Whether a file still downloads after `then` ran, once one fetch began it.
async fn goes_on_after(then: impl AsyncFnOnce(&ActorHandle)) -> bool {
    let _held = hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let link = SlowLink::new(1, 10 * KIB * KIB, 32 * KIB);
    let fetched = fetch(&actor, &link).await;
    assert!(
        matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)),
        "{fetched:?}"
    );
    then(&actor).await;
    let before = *link.carried.lock().unwrap();
    as_time_passes(&actor, tokio::time::sleep(Duration::from_secs(5))).await;
    supervisor.close(&path).unwrap();
    *link.carried.lock().unwrap() > before
}

#[tokio::test(start_paused = true)]
async fn a_download_stops_once_no_fetch_comes_for_it() {
    let waiting = |seconds| {
        async move |actor: &ActorHandle| {
            as_time_passes(actor, tokio::time::sleep(Duration::from_secs(seconds))).await;
        }
    };
    assert!(goes_on_after(waiting(60)).await);
    assert!(!goes_on_after(waiting(150)).await);
}

#[tokio::test(start_paused = true)]
async fn a_download_stops_when_the_account_changes() {
    let signed_in = |tokens: [&'static str; 2]| {
        async move |actor: &ActorHandle| {
            for token in tokens {
                let configuration = RelayConfiguration {
                    base_url: "https://relay.example".into(),
                    socket_path: None,
                    bearer_token: token.into(),
                    #[cfg(debug_assertions)]
                    allow_insecure_loopback_for_tests: false,
                };
                let mut downloads = actor
                    .pulls
                    .acquire(&CancellationToken::new())
                    .await
                    .unwrap();
                if token == tokens[0] {
                    downloads.account = Some(configuration);
                } else {
                    downloads.of(&configuration);
                }
            }
        }
    };
    assert!(goes_on_after(signed_in(["one", "one"])).await);
    assert!(!goes_on_after(signed_in(["one", "two"])).await);
}

#[tokio::test(start_paused = true)]
async fn one_file_that_needs_minutes_arrives() {
    let link = SlowLink::new(1, 8 * KIB * KIB, 64 * KIB);
    all_arrive(&link, link.needs() * 3 / 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_film_and_photos_arrive_over_a_slow_link() {
    let photos = SlowLink::new(16, 2 * KIB * KIB, 64 * KIB).files.clone();
    // The relay is asked for files in the order of their hashes.
    let first = photos.iter().map(|photo| hex_sha256(photo)).min().unwrap();
    let film = (0..=u8::MAX)
        .map(|cut| {
            let parts = (0..11_u8).map(|part| vec![cut ^ part; FILE_PART_BYTES]);
            parts.collect::<Vec<_>>().concat()
        })
        .find(|film| hex_sha256(film) < first)
        .unwrap();
    let link = SlowLink::with([photos, vec![film]].concat(), 64 * KIB);
    let answers = all_arrive(&link, link.needs() * 3 / 2).await;
    assert!(
        answers.iter().all(|answer| answer == "arriving"),
        "{answers:?}"
    );
}

/// Lets a second pass without asking the actor for anything.
pub(super) async fn a_second_passes() {
    for _ in 0..20 {
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(Duration::from_millis(50)).await;
    }
}

/// A fetch in the background, once its first file is on its way.
async fn begun(
    actor: &ActorHandle,
    link: &Arc<SlowLink>,
    token: &CancellationToken,
) -> tokio::task::JoinHandle<Result<RelayOperationOutcome, RuntimeError>> {
    let fetching = tokio::spawn({
        let (actor, link, token) = (actor.clone(), Arc::clone(link), token.clone());
        async move { fetch_until(&actor, &link, token).await }
    });
    as_time_passes(actor, async {
        while link.at_once.lock().unwrap().0 == 0 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await;
    fetching
}

/// `other_work` holds the store until the first files are here, which the
/// fetch reads after it, or never if it is `cancelled` first. Each file must
/// still come over the link only once.
async fn files_arrive_at_a_busy_store(
    link: Arc<SlowLink>,
    cancelled: bool,
    other_work: impl FnOnce(&mut EngineStore) + Send + 'static,
) {
    let _held = hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let token = CancellationToken::new();
    let fetching = begun(&actor, &link, &token).await;
    let (release, released) = std::sync::mpsc::channel::<()>();
    let working = tokio::spawn({
        let actor = actor.clone();
        async move {
            actor
                .run(move |store, _cache| {
                    let _ = released.recv();
                    other_work(store);
                    Ok(())
                })
                .await
        }
    });
    for _ in 0..3 {
        a_second_passes().await;
    }
    if cancelled {
        token.cancel();
    }
    release.send(()).unwrap();
    working.await.unwrap().unwrap();
    let mut fetched = as_time_passes(&actor, fetching).await.unwrap();
    if cancelled {
        assert!(
            matches!(fetched, Err(RuntimeError::Cancelled)),
            "{fetched:?}"
        );
        fetched = fetch(&actor, &link).await;
    }
    assert!(
        matches!(fetched, Ok(RelayOperationOutcome::PullFetched(_))),
        "{fetched:?}"
    );
    all_here(&actor, &link).await;
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_fetch_cancelled_before_it_stored_a_file_leaves_it_for_the_next() {
    let link = SlowLink::new(1, 512 * KIB, 512 * KIB);
    files_arrive_at_a_busy_store(link, true, |_store| {}).await;
}

#[tokio::test(start_paused = true)]
async fn files_that_arrived_stay_when_other_work_stores_one_of_them() {
    let link = SlowLink::new(12, 64 * KIB, 1024 * KIB);
    let mut files = link.files.clone();
    files.sort_by_key(|file| hex_sha256(file));
    let last_of_the_batch = files.swap_remove(MAX_BLOB_DOWNLOAD_BATCH - 1);
    files_arrive_at_a_busy_store(link, false, move |store| {
        store.put_binary_blob(&last_of_the_batch).unwrap();
    })
    .await;
}

/// When something happens that must stop a download.
#[derive(Clone, Copy, Debug)]
enum During {
    /// No fetch runs.
    BetweenFetches,
    /// A fetch waits for the file.
    ItsFetch,
    /// The next fetch waits for the log.
    TheNextLog,
}

/// Whether a file still downloads after `then` ran.
async fn goes_on_during(during: During, then: impl AsyncFnOnce(&ActorHandle, &dyn Fn())) -> bool {
    let _held = hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    // This handle outlives a close.
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let link = SlowLink::new(1, 10 * KIB * KIB, 32 * KIB);
    let token = CancellationToken::new();
    if !matches!(during, During::ItsFetch) {
        let fetched = fetch(&actor, &link).await;
        assert!(
            matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)),
            "{fetched:?}"
        );
    }
    if !matches!(during, During::BetweenFetches) {
        *link.log_takes.lock().unwrap() = match during {
            During::TheNextLog => DEADLINE,
            _ => Duration::ZERO,
        };
        let asked = *link.log_asked.lock().unwrap();
        begun(&actor, &link, &token).await;
        as_time_passes(&actor, async {
            while *link.log_asked.lock().unwrap() == asked {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        })
        .await;
    }
    let close = || {
        supervisor.close(&path).unwrap();
    };
    then(&actor, &close).await;
    a_second_passes().await;
    let before = *link.carried.lock().unwrap();
    a_second_passes().await;
    *link.carried.lock().unwrap() > before
}

const DURING: [During; 3] = [During::BetweenFetches, During::ItsFetch, During::TheNextLog];

#[tokio::test(start_paused = true)]
async fn a_download_stops_when_the_server_refuses_a_push() {
    for during in DURING {
        let refused = async |actor: &ActorHandle, _close: &dyn Fn()| {
            let push = actor.relay_with_io(
                AnsweredBy::default(),
                RelayOperation::Push {
                    workspace_id: "ws".into(),
                    now_ms: 1_200,
                    max_read_bytes: 0,
                },
                LeaseRegistry::default(),
                CancellationToken::new(),
                None,
                |_request, _token| async { Err(RelayError::Unauthorized) },
            );
            let pushed = as_time_passes(actor, push).await;
            assert!(
                matches!(pushed, Err(RuntimeError::Relay(RelayError::Unauthorized))),
                "{pushed:?}"
            );
        };
        assert!(!goes_on_during(during, refused).await, "{during:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_download_stops_when_the_home_closes() {
    for during in DURING {
        let closes = async |_actor: &ActorHandle, close: &dyn Fn()| close();
        assert!(!goes_on_during(during, closes).await, "{during:?}");
    }
}

/// The app fetches again later after this answer, not after an internal error.
#[tokio::test(start_paused = true)]
async fn a_download_that_hears_the_stop_first_answers_that_the_server_is_away() {
    let _held = hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let link = SlowLink::new(1, KIB, KIB);
    let pulls = actor.pulls.clone();
    let fetch = actor.relay_with_io(
        AnsweredBy::default(),
        RelayOperation::FetchPull {
            workspace_id: "ws".into(),
            settle_repairs: false,
        },
        LeaseRegistry::default(),
        CancellationToken::new(),
        None,
        move |request, token| {
            let (link, pulls) = (Arc::clone(&link), pulls.clone());
            async move {
                if matches!(request, RelayIoRequest::DownloadFile(_)) {
                    pulls.stop_files();
                    assert!(token.is_cancelled());
                    return Err(relay_io_cancelled());
                }
                link.answer(request).await
            }
        },
    );
    let fetched = as_time_passes(&actor, fetch).await;
    assert!(
        matches!(fetched, Err(RuntimeError::Relay(RelayError::Partitioned))),
        "{fetched:?}"
    );
}
