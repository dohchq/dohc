//! Ordinary files that arrive over a link too slow for one request, asked for
//! the way the app does: 30 seconds a request, and again after a failure.
use super::*;
use dohc_engine_storage::hex_sha256;
use dohc_engine_sync::ReplicationEnvelope;
use std::time::Duration;
use tokio::time::Instant;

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
    /// How many files download now, and the most that ever did.
    at_once: Mutex<(usize, usize)>,
}

impl SlowLink {
    fn new(files: usize, bytes: usize, bytes_a_second: usize) -> Arc<Self> {
        Arc::new(Self {
            files: (0..files)
                .map(|file| {
                    let mut content = vec![file as u8; bytes];
                    content[0] = 200;
                    content
                })
                .collect(),
            bytes_a_second,
            link: tokio::sync::Mutex::default(),
            carried: Mutex::default(),
            refused: Mutex::default(),
            at_once: Mutex::default(),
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

    async fn download(&self, sha256: &str) -> Result<BlobDownloadResponse, RelayError> {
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
        let file = &files[at];
        {
            let mut at_once = self.at_once.lock().unwrap();
            at_once.0 += 1;
            at_once.1 = at_once.1.max(at_once.0);
        }
        for chunk in file.chunks(self.bytes_a_second / 4) {
            let _turn = self.link.lock().await;
            let took = chunk.len() as f64 / self.bytes_a_second as f64;
            tokio::time::sleep(Duration::from_secs_f64(took)).await;
            *self.carried.lock().unwrap() += chunk.len();
        }
        self.at_once.lock().unwrap().0 -= 1;
        Ok(BlobDownloadResponse {
            bytes: file.clone(),
            parts: None,
        })
    }

    async fn answer(&self, request: RelayIoRequest) -> Result<RelayIoResponse, RelayError> {
        match request {
            RelayIoRequest::Pull(_) => Ok(RelayIoResponse::Pull(self.page())),
            RelayIoRequest::DownloadBlobs(request) | RelayIoRequest::DownloadFile(request) => {
                let mut results = Vec::new();
                for blob in &request.blobs {
                    results.push(self.download(&blob.sha256).await);
                }
                Ok(RelayIoResponse::DownloadBlobs(BlobDownloadBatchResponse {
                    results,
                }))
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
async fn as_time_passes<T>(actor: &ActorHandle, work: impl Future<Output = T>) -> T {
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
    let link = Arc::clone(link);
    let token = CancellationToken::new();
    let fetch = actor.relay_with_io(
        false,
        RelayOperation::FetchPull {
            workspace_id: "ws".into(),
            settle_repairs: false,
        },
        LeaseRegistry::default(),
        token.clone(),
        None,
        move |request, _token| {
            let link = Arc::clone(&link);
            async move { link.answer(request).await }
        },
    );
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
    let hashes: Vec<String> = link.files.iter().map(|file| hex_sha256(file)).collect();
    let stored = actor
        .run(move |store, _cache| {
            Ok(store.read_with(|conn| {
                let mut stored = 0;
                for sha256 in &hashes {
                    stored += usize::from(dohc_engine_storage::has_binary_blob(conn, sha256)?);
                }
                Ok::<_, dohc_engine_storage::StorageError>(stored)
            })?)
        })
        .await
        .unwrap();
    assert_eq!(stored, link.files.len());
    assert_eq!(*link.carried.lock().unwrap(), link.bytes());
    supervisor.close(&path).unwrap();
    answers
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
}

/// Whether a file still downloads after `then` ran, once one fetch began it.
async fn goes_on_after(then: impl AsyncFnOnce(&ActorHandle)) -> bool {
    let _held = hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let link = SlowLink::new(1, 64 * KIB * KIB, 64 * KIB);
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
