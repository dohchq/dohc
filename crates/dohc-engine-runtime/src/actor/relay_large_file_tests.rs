//! A large file that arrives in parts: its download, stopped and gone on with,
//! and the file it becomes on disk.
use super::*;
use dohc_engine_storage::Preimage;
use dohc_engine_storage::{FILE_PART_BYTES, hex_sha256, is_large_file, is_stored_in_parts};
use dohc_engine_sync::{FileParts, ReplicationEnvelope};
use std::time::Duration;

const PARTS: usize = 12;

/// `PARTS` parts that differ from each other, the first one by `cut`.
fn film(cut: u8) -> Vec<u8> {
    let mut bytes: Vec<u8> = (0..PARTS * FILE_PART_BYTES - 5)
        .map(|at| (at / FILE_PART_BYTES) as u8)
        .collect();
    bytes[0] = 100 + cut;
    bytes
}

/// A relay whose log writes the film, one version a page, and then deletes it
/// if `deleted`. Its every download takes `delay`.
struct Relay {
    films: Vec<Vec<u8>>,
    deleted: bool,
    delay: Duration,
    /// The parts asked for since the last fetch began.
    asked: Mutex<Vec<usize>>,
    /// How often a list of parts was asked for since the last fetch began.
    lists: Mutex<usize>,
    /// Fails the download that asks for this part, once.
    cut_off_at: Mutex<Option<usize>>,
    /// Records other work here during each download.
    busy: Mutex<Option<ActorHandle>>,
    /// How long the log takes to answer.
    log_takes: Mutex<Duration>,
    /// The parts it was sent, in order.
    taken: Mutex<Vec<String>>,
    /// How long it thinks before it says which parts it wants, once.
    thinks: Mutex<Duration>,
    /// How long the next parts take to arrive.
    parts_take: Mutex<Duration>,
}

impl Relay {
    fn new(delay: Duration) -> Arc<Self> {
        Self::with(vec![film(0)], false, delay)
    }

    fn with(films: Vec<Vec<u8>>, deleted: bool, delay: Duration) -> Arc<Self> {
        Arc::new(Self {
            films,
            deleted,
            delay,
            asked: Mutex::default(),
            lists: Mutex::default(),
            cut_off_at: Mutex::default(),
            busy: Mutex::default(),
            log_takes: Mutex::default(),
            taken: Mutex::default(),
            thinks: Mutex::default(),
            parts_take: Mutex::default(),
        })
    }

    fn asked(&self) -> Vec<usize> {
        std::mem::take(&mut *self.asked.lock().unwrap())
    }

    fn lists(&self) -> usize {
        std::mem::take(&mut *self.lists.lock().unwrap())
    }

    fn change(&self, at: usize) -> ReplicationEnvelope {
        let after = self.films.get(at).map(|film| hex_sha256(film));
        let before = at.checked_sub(1).map(|at| hex_sha256(&self.films[at]));
        let present = before.is_some();
        ReplicationEnvelope {
            workspace_id: "ws".into(),
            origin_id: "film-peer".into(),
            origin_seq: at as i64,
            op_kind: "moment.append".into(),
            recorded_at_ms: 1_000 + at as i64,
            relay_seq: Some(at as i64 + 1),
            settlement_admission: None,
            admitted_author_snapshot: None,
            payload: serde_json::json!({
                "momentId": format!("film-{at}"), "versionId": "main", "objectId": "film",
                "objectCreatedAtMs": 1, "path": "film.mov", "recordedAtMs": 1_000 + at,
                "operation": if after.is_some() { "write" } else { "delete" },
                "payloadAfterBlobSha256": after.clone().unwrap_or_else(|| hex_sha256(b"")),
                "payloadAfterPath": "film.mov",
                "payloadAfterContentKind": if after.is_some() { "binary" } else { "text" },
                "payloadBeforeBlobSha256": before,
                "payloadBeforePath": present.then_some("film.mov"),
                "payloadBeforeContentKind": present.then_some("binary"),
                "metadata": {"origin": "sync"},
                "beforePresent": if present { "present" } else { "absent" },
                "beforeObjectId": present.then_some("film"),
                "beforeVersionId": present.then_some("main"),
                "beforePath": present.then_some("film.mov"),
                "beforeContentKind": present.then_some("binary"),
                "beforeBlobSha256": before,
                "beforeUpdatedAtMs": present.then_some(999 + at),
                "beforeLatestMomentId": present.then(|| format!("film-{}", at - 1)),
                "beforeMetadata": present.then(|| serde_json::json!({"origin": "sync"})),
            }),
        }
    }

    fn pull(&self, after: i64) -> PullResponse {
        let at = usize::try_from(after).unwrap_or(0);
        let last = self.films.len() + usize::from(self.deleted);
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: (at < last).then(|| self.change(at)).into_iter().collect(),
            next_cursor: last.min(at + 1) as i64,
            has_more: at + 1 < last,
        }
    }

    fn download(
        &self,
        request: &BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        let asked: Vec<usize> = request.blobs.iter().filter_map(|blob| blob.part).collect();
        *self.lists.lock().unwrap() += usize::from(asked.is_empty());
        self.asked.lock().unwrap().extend(&asked);
        let mut cut_off_at = self.cut_off_at.lock().unwrap();
        if cut_off_at.is_some_and(|part| asked.contains(&part)) {
            *cut_off_at = None;
            return Err(RelayError::ServerBusy);
        }
        Ok(BlobDownloadBatchResponse {
            results: request
                .blobs
                .iter()
                .map(|blob| {
                    if blob.sha256 == hex_sha256(b"") {
                        return Ok(BlobDownloadResponse {
                            bytes: Vec::new(),
                            parts: None,
                        });
                    }
                    let film = self
                        .films
                        .iter()
                        .find(|film| hex_sha256(film) == blob.sha256)
                        .ok_or(RelayError::BlobMissing)?;
                    let parts: Vec<&[u8]> = film.chunks(FILE_PART_BYTES).collect();
                    Ok(match blob.part {
                        Some(part) => BlobDownloadResponse {
                            bytes: parts[part].to_vec(),
                            parts: None,
                        },
                        None => BlobDownloadResponse {
                            bytes: Vec::new(),
                            parts: Some(FileParts {
                                byte_length: film.len() as u64,
                                part_sha256s: parts.iter().map(|part| hex_sha256(part)).collect(),
                            }),
                        },
                    })
                })
                .collect(),
        })
    }

    async fn parts_arrive(&self) {
        let takes = std::mem::take(&mut *self.parts_take.lock().unwrap());
        tokio::time::sleep(takes).await;
    }

    async fn answer(&self, request: RelayIoRequest) -> Result<RelayIoResponse, RelayError> {
        match request {
            RelayIoRequest::Pull(request) => {
                let takes = *self.log_takes.lock().unwrap();
                tokio::time::advance(takes).await;
                Ok(RelayIoResponse::Pull(self.pull(request.cursor)))
            }
            RelayIoRequest::DownloadBlobs(request) | RelayIoRequest::DownloadFile(request) => {
                tokio::time::advance(self.delay).await;
                let busy = self.busy.lock().unwrap().clone();
                if let Some(actor) = busy {
                    write(
                        &actor,
                        "CREATE TEMP TABLE IF NOT EXISTS other_work (id);
                         INSERT INTO other_work VALUES (1);"
                            .to_owned(),
                    )
                    .await;
                }
                self.download(&request).map(RelayIoResponse::DownloadBlobs)
            }
            RelayIoRequest::UploadFile(request) => {
                std::thread::sleep(std::mem::take(&mut *self.thinks.lock().unwrap()));
                let taken = self.taken.lock().unwrap();
                let mut missing = request.parts.part_sha256s;
                missing.retain(|part| !taken.contains(part));
                Ok(RelayIoResponse::UploadFile(FileUploadResponse { missing }))
            }
            RelayIoRequest::UploadBlob(part) => {
                self.parts_arrive().await;
                self.taken.lock().unwrap().push(part.sha256);
                Ok(RelayIoResponse::UploadBlob)
            }
            RelayIoRequest::UploadBlobs(parts) => {
                self.parts_arrive().await;
                let parts = parts.into_iter().map(|part| part.sha256);
                self.taken.lock().unwrap().extend(parts);
                Ok(RelayIoResponse::UploadBlob)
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

async fn run(
    actor: &ActorHandle,
    relay: &Arc<Relay>,
    operation: RelayOperation,
) -> Result<RelayOperationOutcome, RuntimeError> {
    let _held = relay_slow_link_tests::hold_clock();
    let relay = Arc::clone(relay);
    actor
        .relay_with_io(
            AnsweredBy::default(),
            operation,
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            move |request, _token| {
                let relay = Arc::clone(&relay);
                async move { relay.answer(request).await }
            },
        )
        .await
}

/// Waits until the download that the last fetch left running has its answer. A
/// paused clock passes the time the download has, but gives it no turn to run.
async fn downloaded(relay: &Arc<Relay>) {
    // Each request on its way holds the relay too.
    while Arc::strong_count(relay) > 1 {
        tokio::task::yield_now().await;
    }
}

/// Waits until earlier large writes left the store's log. While it is full, the
/// store refuses work that a test then takes for a refusal of its own.
async fn log_written(actor: &ActorHandle) {
    for _ in 0..1_000 {
        let written = actor
            .run(|store, _cache| {
                let busy: Result<i64, rusqlite::Error> = store.read_with(|conn| {
                    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                });
                Ok(busy.is_ok_and(|busy| busy == 0))
            })
            .await;
        if matches!(written, Ok(true)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("the store's log stayed full");
}

async fn write(actor: &ActorHandle, sql: String) {
    actor
        .run(move |store, _cache| {
            store.write_with(&NoFaults, |tx| {
                tx.execute_batch(&sql)
                    .map_err(dohc_engine_storage::StorageError::persist_public)
            })?;
            Ok(())
        })
        .await
        .unwrap();
}

fn fetch() -> RelayOperation {
    RelayOperation::FetchPull {
        workspace_id: "ws".into(),
        settle_repairs: false,
    }
}

/// Applies a fetched page of `changes` changes and commits its cursor.
async fn apply(
    actor: &ActorHandle,
    relay: &Arc<Relay>,
    fetched: Result<RelayOperationOutcome, RuntimeError>,
    changes: usize,
) {
    let Ok(RelayOperationOutcome::PullFetched(page)) = fetched else {
        panic!("{fetched:?}");
    };
    let workspace_id = || "ws".to_owned();
    let now_ms = 2_000;
    let applying = RelayOperation::ApplyPull {
        workspace_id: workspace_id(),
        page,
        now_ms,
    };
    let outcome = run(actor, relay, applying).await;
    let Ok(RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
        applied,
        pending_cursor: Some(cursor),
        ..
    })) = outcome
    else {
        panic!("{outcome:?}");
    };
    assert_eq!(applied, changes);
    let committing = RelayOperation::CommitCursor {
        workspace_id: workspace_id(),
        cursor,
        now_ms,
    };
    run(actor, relay, committing).await.unwrap();
}

/// Applies the fetched page and checks the film is whole and tracked.
async fn arrives(
    actor: &ActorHandle,
    relay: &Arc<Relay>,
    fetched: Result<RelayOperationOutcome, RuntimeError>,
) {
    apply(actor, relay, fetched, relay.films.len()).await;
    let film = relay.films.last().unwrap();
    let sha256 = hex_sha256(film);
    let read = actor
        .run(move |store, _cache| {
            Ok(store.read_with(|conn| {
                assert!(is_large_file(conn, "ws", "film")?);
                assert!(is_stored_in_parts(conn, &sha256)?);
                let mut read = Vec::new();
                dohc_engine_storage::copy_binary_blob(conn, &sha256, &mut read)?;
                Ok::<_, dohc_engine_storage::StorageError>(read)
            })?)
        })
        .await
        .unwrap();
    assert!(read == *film);
}

/// Pulls what `films` and `deleted` add to the log.
async fn pull(actor: &ActorHandle, films: &[Vec<u8>], deleted: bool) {
    let relay = Relay::with(films.to_vec(), deleted, Duration::ZERO);
    log_written(actor).await;
    let fetched = run(actor, &relay, fetch()).await;
    apply(actor, &relay, fetched, 1).await;
}

/// Brings the film on disk to what was pulled.
async fn write_page(
    actor: &ActorHandle,
    root: &std::path::Path,
    operation: &'static str,
) -> Result<(), RuntimeError> {
    log_written(actor).await;
    actor
        .materialize_relay_page(
            "ws".into(),
            root.into(),
            vec![dohc_engine_sync::MomentMaterializationChange {
                version_id: "main".into(),
                path: "film.mov".into(),
                operation,
                content_kind: if operation == "write" {
                    "binary"
                } else {
                    "text"
                },
            }],
            Arc::new(()),
            3_000,
            CancellationToken::new(),
        )
        .await
}

#[tokio::test(start_paused = true)]
async fn a_long_download_answers_in_time_and_the_next_fetch_goes_on() {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let relay = Relay::new(Duration::from_secs(6));

    let mut fetches = 0;
    let mut asked = Vec::new();
    let fetched = loop {
        let started = tokio::time::Instant::now();
        let fetched = run(&actor, &relay, fetch()).await;
        assert!(started.elapsed() < MAX_FILES_FETCH + relay.delay);
        let parts = relay.asked();
        assert!(!parts.is_empty(), "every fetch gets further");
        asked.extend(parts);
        fetches += 1;
        if !matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)) {
            break fetched;
        }
    };
    assert!(fetches > 1);
    assert_eq!(
        asked,
        (0..PARTS).collect::<Vec<_>>(),
        "each part comes once"
    );
    arrives(&actor, &relay, fetched).await;
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_film_arrives_however_slow_the_list_of_its_parts() {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    // Even the list of parts takes longer than a fetch may.
    let relay = Relay::new(MAX_FILES_FETCH * 2);
    for part in 0..3 {
        // One fetch may answer with only the list on its way.
        let mut asked = Vec::new();
        for _ in 0..2 {
            let fetched = run(&actor, &relay, fetch()).await;
            assert!(
                matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)),
                "{fetched:?}"
            );
            asked = relay.asked();
            if !asked.is_empty() {
                break;
            }
        }
        assert_eq!(asked, [part]);
    }
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_film_arrives_however_slow_the_log_is() {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let relay = Relay::new(Duration::from_secs(1));
    // No time of a fetch is left for its files.
    *relay.log_takes.lock().unwrap() = MAX_FILES_FETCH;
    let mut fetched = run(&actor, &relay, fetch()).await;
    for _ in 0..PARTS * 2 {
        if !matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)) {
            break;
        }
        downloaded(&relay).await;
        fetched = run(&actor, &relay, fetch()).await;
    }
    arrives(&actor, &relay, fetched).await;
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_file_whose_parts_keep_going_missing_fails() {
    // The slower one stops after each part.
    for (delay, lost) in [(6, 3), (8, 3), (8, 0)] {
        parts_keep_going_missing(Duration::from_secs(delay), lost).await;
    }
}

async fn parts_keep_going_missing(delay: Duration, lost: usize) {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    actor
        .run(|store, _cache| Ok(store.enable_large_files(1_100)?))
        .await
        .unwrap();
    let lost = hex_sha256(film(0).chunks(FILE_PART_BYTES).nth(lost).unwrap());
    write(
        &actor,
        format!(
            "CREATE TEMP TRIGGER lose_a_part AFTER INSERT ON main.file_parts \
             WHEN NEW.sha256 = '{lost}' \
             BEGIN DELETE FROM file_parts WHERE sha256 = '{lost}'; END"
        ),
    )
    .await;
    let relay = Relay::new(delay);
    let mut fetched = run(&actor, &relay, fetch()).await;
    for _ in 0..PARTS + 3 {
        if !matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)) {
            break;
        }
        fetched = run(&actor, &relay, fetch()).await;
    }
    assert!(
        matches!(fetched, Err(RuntimeError::Relay(RelayError::BlobInvalid))),
        "{fetched:?}"
    );
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_fetches_of_one_page_read_a_stored_file_once() {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let stored = film(0);
    // No part of it is stored yet.
    let new: Vec<u8> = stored.iter().map(|byte| byte ^ 0x80).collect();
    let films = [stored.clone(), new, stored.clone()];
    pull(&actor, &films[..1], false).await;

    let relay = Relay::with(films[..2].to_vec(), false, MAX_FILES_FETCH * 2);
    let mut fetched = run(&actor, &relay, fetch()).await;
    // Only another read could find this.
    write(
        &actor,
        format!(
            "UPDATE file_parts SET bytes = zeroblob(length(bytes)) WHERE sha256 = '{}'",
            hex_sha256(&stored[..FILE_PART_BYTES])
        ),
    )
    .await;
    while matches!(fetched, Ok(RelayOperationOutcome::FilesArriving)) {
        fetched = run(&actor, &relay, fetch()).await;
    }
    assert_eq!(relay.asked(), (0..PARTS).collect::<Vec<_>>());
    apply(&actor, &relay, fetched, 1).await;

    // The next page needs it, and reads it again.
    let relay = Relay::with(films.to_vec(), false, Duration::ZERO);
    let fetched = run(&actor, &relay, fetch()).await;
    assert_eq!(relay.asked(), [0]);
    apply(&actor, &relay, fetched, 1).await;
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn other_work_during_a_download_does_not_repeat_it() {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let relay = Relay::new(Duration::ZERO);
    *relay.busy.lock().unwrap() = Some(actor.clone());
    let fetched = run(&actor, &relay, fetch()).await;
    assert_eq!(relay.asked(), (0..PARTS).collect::<Vec<_>>());
    assert_eq!(relay.lists(), 1);
    arrives(&actor, &relay, fetched).await;
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_cut_off_fetch_leaves_its_parts_for_the_next() {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let relay = Relay::new(Duration::ZERO);
    *relay.cut_off_at.lock().unwrap() = Some(5);

    let fetched = run(&actor, &relay, fetch()).await;
    assert!(
        matches!(fetched, Err(RuntimeError::Relay(RelayError::ServerBusy))),
        "{fetched:?}"
    );
    let first = *relay.asked().first().unwrap();
    assert_eq!(first, 0);
    supervisor.close(&path).unwrap();

    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_200).unwrap().actor;
    let fetched = run(&actor, &relay, fetch()).await;
    let asked = relay.asked();
    assert!(asked.contains(&5) && !asked.contains(&0), "{asked:?}");
    arrives(&actor, &relay, fetched).await;
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_received_film_is_written_replaced_and_deleted_on_disk() {
    let (scratch, path) = home();
    let root = scratch.path();
    let disk = root.join("film.mov");
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let films = [film(0), film(1)];
    for (at, film) in films.iter().enumerate() {
        pull(&actor, &films[..=at], false).await;
        write_page(&actor, root, "write").await.unwrap();
        assert!(std::fs::read(&disk).unwrap() == *film);
    }
    pull(&actor, &films, true).await;
    write_page(&actor, root, "delete").await.unwrap();
    assert!(!disk.exists());
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_page_never_replaces_or_deletes_large_content_only_the_disk_has() {
    let (scratch, path) = home();
    let root = scratch.path();
    let disk = root.join("film.mov");
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let films = [film(0)];
    let only_here = film(9);
    std::fs::write(&disk, &only_here).unwrap();

    pull(&actor, &films, false).await;
    assert!(write_page(&actor, root, "write").await.is_err());
    assert!(std::fs::read(&disk).unwrap() == only_here);

    // Not even for a caller that read the file.
    let approve = |sha256: String| {
        actor.materialize_approved_heads(
            "ws".into(),
            root.into(),
            std::collections::HashMap::from([("film.mov".into(), Preimage::Present(sha256))]),
            Arc::new(()),
            4_000,
        )
    };
    log_written(&actor).await;
    assert!(approve(hex_sha256(&only_here)).await.is_err());
    assert!(std::fs::read(&disk).unwrap() == only_here);

    // Nor for a copy in the store that is damaged.
    write(
        &actor,
        format!(
            "INSERT INTO binary_blobs (sha256, byte_length, bytes) VALUES ('{}', {1}, zeroblob({1}))",
            hex_sha256(&only_here),
            only_here.len()
        ),
    )
    .await;
    assert!(write_page(&actor, root, "write").await.is_err());
    assert!(std::fs::read(&disk).unwrap() == only_here);
    let shortened = "UPDATE binary_blobs SET byte_length=3, bytes=zeroblob(3) WHERE sha256='";
    write(&actor, format!("{shortened}{}'", hex_sha256(&only_here))).await;
    assert!(write_page(&actor, root, "write").await.is_err());
    assert!(std::fs::read(&disk).unwrap() == only_here);

    pull(&actor, &films, true).await;
    assert!(write_page(&actor, root, "delete").await.is_err());
    assert!(std::fs::read(&disk).unwrap() == only_here);
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_approved_write_replaces_only_the_version_the_caller_read() {
    let (scratch, path) = home();
    let root = scratch.path();
    let disk = root.join("film.mov");
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let films = [film(0), film(1)];
    pull(&actor, &films[..1], false).await;
    write_page(&actor, root, "write").await.unwrap();
    pull(&actor, &films, false).await;
    let approve = |sha256: String| {
        actor.materialize_approved_heads(
            "ws".into(),
            root.into(),
            std::collections::HashMap::from([("film.mov".into(), Preimage::Present(sha256))]),
            Arc::new(()),
            4_000,
        )
    };
    assert!(approve(hex_sha256(b"something else")).await.is_err());
    assert!(std::fs::read(&disk).unwrap() == films[0]);
    approve(hex_sha256(&films[0])).await.unwrap();
    assert!(std::fs::read(&disk).unwrap() == films[1]);

    // The same for a version of it that is stored whole.
    let whole = [0xff, 1, 2];
    actor
        .run(move |store, _cache| {
            store.write_with(&NoFaults, |tx| {
                let sha256 = dohc_engine_storage::put_binary_blob(tx, &whole)?;
                tx.execute("UPDATE snapshots SET binary_sha256 = ?1", [sha256])
                    .map_err(dohc_engine_storage::StorageError::persist_public)
            })?;
            Ok(())
        })
        .await
        .unwrap();
    approve(hex_sha256(&films[1])).await.unwrap();
    assert!(std::fs::read(&disk).unwrap() == whole);
    supervisor.close(&path).unwrap();
}

/// A server that is slow to answer, or a slow connection to it, still gets a
/// part in each call, and no part twice.
#[tokio::test(start_paused = true)]
async fn a_long_upload_answers_in_time_and_the_next_call_goes_on() {
    // The first is longer than one call goes on for, the second longer than
    // one can wait.
    let (long, longer) = (Duration::from_millis(5_100), Duration::from_secs(25));
    for (thinks, parts_take, arrived) in [(long, Duration::ZERO, 1), (Duration::ZERO, longer, 0)] {
        sends_the_rest_in_the_next_call(thinks, parts_take, arrived).await;
    }
}

async fn change_film(actor: &ActorHandle) -> Vec<String> {
    // A home sends large files once it has synced.
    pull(actor, &[film(1)], false).await;
    save_film(actor, "film.mov", 0).await
}

async fn save_film(actor: &ActorHandle, name: &str, cut: u8) -> Vec<String> {
    let film = film(cut);
    let parts: Vec<String> = film.chunks(FILE_PART_BYTES).map(hex_sha256).collect();
    let capture = dohc_engine_domain::CaptureIngestBinary {
        workspace_id: "ws".into(),
        version_id: "main".into(),
        path: name.into(),
        bytes: film,
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 1_200 + i64::from(cut),
        request_id: None,
        claim_foreign_head: true,
        track_large: true,
    };
    actor
        .capture_ingest_binary(
            capture,
            LeaseRegistry::default(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap();

    parts
}

#[tokio::test(start_paused = true)]
async fn a_new_edit_during_manifest_staging_cannot_hide_an_expired_sign_in() {
    let _held = relay_slow_link_tests::hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    change_film(&actor).await;
    let relay = Relay::new(Duration::ZERO);
    let first = std::cell::Cell::new(true);
    let sent = actor.relay_with_io(
        AnsweredBy::default(),
        RelayOperation::SendLargeFiles {
            workspace_id: "ws".into(),
        },
        LeaseRegistry::default(),
        CancellationToken::new(),
        None,
        |request, _| {
            let stage = matches!(request, RelayIoRequest::UploadFile(_)) && first.replace(false);
            let actor = actor.clone();
            let relay = Arc::clone(&relay);
            async move {
                if stage {
                    save_film(&actor, "film.mov", 2).await;
                    return Err(RelayError::Unauthorized);
                }
                relay.answer(request).await
            }
        },
    );
    let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
    assert!(
        matches!(sent, Err(RuntimeError::Relay(RelayError::Unauthorized))),
        "{sent:?}"
    );
    assert!(relay.taken.lock().unwrap().is_empty());
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_interrupted_manifest_checks_the_account_and_the_current_file() {
    for (switch, refusal) in [
        (false, RelayError::Unauthorized),
        (true, RelayError::Unauthorized),
        (false, RelayError::QuotaExceeded),
    ] {
        let _held = relay_slow_link_tests::hold_clock();
        let (_scratch, path) = home();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&path, 1_100).unwrap().actor;
        change_film(&actor).await;
        let relay = Relay::new(Duration::ZERO);
        let send = |account: &str, delay: bool| {
            let relay = Arc::clone(&relay);
            let refusal = refusal.clone();
            actor.relay_with_io(
                AnsweredBy {
                    account: Some(RelayConfiguration {
                        base_url: "https://relay.example".into(),
                        socket_path: None,
                        bearer_token: account.into(),
                        #[cfg(debug_assertions)]
                        allow_insecure_loopback_for_tests: false,
                    }),
                    native_settlements: false,
                },
                RelayOperation::SendLargeFiles {
                    workspace_id: "ws".into(),
                },
                LeaseRegistry::default(),
                CancellationToken::new(),
                None,
                move |request, _| {
                    let relay = Arc::clone(&relay);
                    let refusal = refusal.clone();
                    async move {
                        if delay {
                            assert!(matches!(request, RelayIoRequest::UploadFile(_)));
                            tokio::time::sleep(Duration::from_secs(25)).await;
                            return Err(refusal);
                        }
                        relay.answer(request).await
                    }
                },
            )
        };
        let first = relay_slow_link_tests::as_time_passes(&actor, send("one", true)).await;
        assert!(
            matches!(first, Ok(RelayOperationOutcome::LargeFilesSent(Some(ref sent))) if sent.has_more)
        );
        if !switch {
            save_film(&actor, "film.mov", 2).await;
        }
        let second = send(if switch { "two" } else { "one" }, false);
        let sent = relay_slow_link_tests::as_time_passes(&actor, second).await;
        if !switch && refusal == RelayError::Unauthorized {
            assert!(matches!(
                sent,
                Err(RuntimeError::Relay(RelayError::Unauthorized))
            ));
            assert!(relay.taken.lock().unwrap().is_empty());
        } else {
            let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
                panic!("{sent:?}")
            };
            assert!(
                sent.has_changes && !sent.has_more && sent.refused.is_empty(),
                "{sent:?}"
            );
            assert_eq!(relay.taken.lock().unwrap().len(), PARTS);
        }
        supervisor.close(&path).unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn a_slow_second_file_still_reports_the_first_files_result() {
    for refused in [true, false] {
        let _held = relay_slow_link_tests::hold_clock();
        let (_scratch, path) = home();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&path, 1_100).unwrap().actor;
        change_film(&actor).await;
        save_film(&actor, "second.mov", 2).await;
        let relay = Relay::new(Duration::ZERO);
        *relay.parts_take.lock().unwrap() = Duration::from_secs(25);
        let first = std::cell::Cell::new(true);
        let sent = actor.relay_with_io(
            AnsweredBy::default(),
            RelayOperation::SendLargeFiles {
                workspace_id: "ws".into(),
            },
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            |request, _| {
                let stage =
                    matches!(request, RelayIoRequest::UploadFile(_)) && first.replace(false);
                let relay = Arc::clone(&relay);
                async move {
                    if stage {
                        if refused {
                            return Err(RelayError::QuotaExceeded);
                        }
                        return Ok(RelayIoResponse::UploadFile(FileUploadResponse {
                            missing: vec![],
                        }));
                    }
                    relay.answer(request).await
                }
            },
        );
        let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
        let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
            panic!("{sent:?}");
        };
        assert!(sent.has_more, "{sent:?}");
        assert_eq!(sent.has_changes, !refused, "{sent:?}");
        assert_eq!(sent.refused.len(), usize::from(refused), "{sent:?}");
        supervisor.close(&path).unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn a_late_part_reply_is_heard_even_after_the_file_was_restored() {
    check_late_part(true).await;
}

#[tokio::test(start_paused = true)]
async fn a_late_part_is_not_sent_twice_after_a_slow_manifest() {
    check_late_part(false).await;
}

async fn check_late_part(restore: bool) {
    let _held = relay_slow_link_tests::hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let parts = change_film(&actor).await;
    let relay = Relay::new(Duration::ZERO);
    // Exactly one part is missing. Its reply comes after the first call.
    relay
        .taken
        .lock()
        .unwrap()
        .extend(parts.into_iter().skip(1));
    let mut finished = false;
    for call in 0..4 {
        let sent = actor.relay_with_io(
            AnsweredBy::default(),
            RelayOperation::SendLargeFiles {
                workspace_id: "ws".into(),
            },
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            |request, _| {
                let relay = Arc::clone(&relay);
                async move {
                    if call == 0 && !request.uploads().is_empty() {
                        tokio::time::sleep(Duration::from_secs(25)).await;
                        if restore {
                            return Err(RelayError::Unauthorized);
                        }
                    }
                    // A snapshot taken before the part arrives can outlive
                    // another call. Its missing list is then out of date.
                    let delayed = call == 1 && matches!(request, RelayIoRequest::UploadFile(_));
                    let result = relay.answer(request).await;
                    if delayed {
                        tokio::time::sleep(Duration::from_secs(25)).await;
                    }
                    result
                }
            },
        );
        let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
        if call == 0 {
            assert!(
                matches!(sent, Ok(RelayOperationOutcome::LargeFilesSent(Some(ref sent))) if sent.has_more)
            );
            if restore {
                save_film(&actor, "film.mov", 1).await;
            }
        } else if restore {
            assert!(
                matches!(sent, Err(RuntimeError::Relay(RelayError::Unauthorized))),
                "{sent:?}"
            );
            finished = true;
            break;
        } else if let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent
            && !sent.has_more
        {
            assert!(sent.has_changes && sent.refused.is_empty(), "{sent:?}");
            assert_eq!(
                relay.taken.lock().unwrap().len(),
                PARTS,
                "each part goes once"
            );
            finished = true;
            break;
        }
    }
    assert!(finished);
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_relay_that_slowly_loses_a_part_cannot_block_the_next_file() {
    // A slow fourth manifest, then a slow part with one or two still missing.
    for (slow_parts, count) in [(false, 1), (true, 1), (true, 2)] {
        let _held = relay_slow_link_tests::hold_clock();
        let (_scratch, path) = home();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&path, 1_100).unwrap().actor;
        let parts = change_film(&actor).await;
        save_film(&actor, "second.mov", 2).await;
        let relay = Relay::new(Duration::ZERO);
        // Only the first part differs. Keep losing it for the first file.
        relay
            .taken
            .lock()
            .unwrap()
            .extend(parts.into_iter().skip(1));
        let first = std::cell::OnceCell::new();
        let asks = std::cell::Cell::new(0);
        let mut finished = false;
        for _ in 0..7 {
            let sent = actor.relay_with_io(
                AnsweredBy::default(),
                RelayOperation::SendLargeFiles {
                    workspace_id: "ws".into(),
                },
                LeaseRegistry::default(),
                CancellationToken::new(),
                None,
                |request, _| {
                    let losing = if let RelayIoRequest::UploadFile(file) = &request {
                        let part = &file.parts.part_sha256s[0];
                        if first.get_or_init(|| part.clone()) == part {
                            asks.set(asks.get() + 1);
                            Some((file.parts.part_sha256s[..count].to_vec(), asks.get()))
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    let slow_part = slow_parts && !request.uploads().is_empty();
                    let relay = Arc::clone(&relay);
                    async move {
                        if let Some((missing, attempt)) = losing {
                            // Force a fresh observation after the last acknowledgement.
                            tokio::time::sleep(if !slow_parts && attempt >= 4 {
                                Duration::from_secs(25)
                            } else {
                                Duration::from_millis(50)
                            })
                            .await;
                            return Ok(RelayIoResponse::UploadFile(FileUploadResponse { missing }));
                        }
                        if slow_part {
                            tokio::time::sleep(Duration::from_secs(25)).await;
                        }
                        relay.answer(request).await
                    }
                },
            );
            let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
            let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
                panic!("{sent:?}");
            };
            if !sent.has_more {
                assert!(sent.has_changes, "{sent:?}");
                assert_eq!(sent.refused.len(), 1);
                assert_eq!(sent.refused[0].error, RelayError::InvalidResponse);
                assert_eq!(asks.get(), 4);
                finished = true;
                break;
            }
        }
        assert!(
            finished,
            "first file asked {} times, slow parts: {slow_parts}, missing: {count}",
            asks.get()
        );
        supervisor.close(&path).unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn a_file_with_a_slow_reply_for_each_part_still_arrives() {
    let _held = relay_slow_link_tests::hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    change_film(&actor).await;
    let relay = Relay::new(Duration::ZERO);
    let mut finished = false;
    for _ in 0..(2 * PARTS) {
        *relay.parts_take.lock().unwrap() = Duration::from_secs(25);
        let sent = relay_slow_link_tests::as_time_passes(
            &actor,
            run(
                &actor,
                &relay,
                RelayOperation::SendLargeFiles {
                    workspace_id: "ws".into(),
                },
            ),
        )
        .await;
        let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
            panic!("{sent:?}");
        };
        assert!(sent.refused.is_empty(), "{sent:?}");
        if !sent.has_more {
            assert!(sent.has_changes);
            assert_eq!(relay.taken.lock().unwrap().len(), PARTS);
            finished = true;
            break;
        }
    }
    assert!(finished);
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn slow_manifest_refusals_leave_time_for_a_file_that_fits() {
    let _held = relay_slow_link_tests::hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    change_film(&actor).await;
    for cut in 2..=4 {
        save_film(&actor, &format!("film-{cut}.mov"), cut).await;
    }
    let relay = Relay::new(Duration::ZERO);
    let order = std::cell::RefCell::new(Vec::new());
    let mut finished = false;
    for _ in 0..4 {
        let began = tokio::time::Instant::now();
        let sent = actor.relay_with_io(
            AnsweredBy::default(),
            RelayOperation::SendLargeFiles {
                workspace_id: "ws".into(),
            },
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            |request, _| {
                let refuse = if let RelayIoRequest::UploadFile(file) = &request {
                    let mut order = order.borrow_mut();
                    if !order.contains(&file.sha256) {
                        order.push(file.sha256.clone());
                    }
                    order.iter().take(3).any(|sha| sha == &file.sha256)
                } else {
                    false
                };
                let relay = Arc::clone(&relay);
                async move {
                    if refuse {
                        tokio::time::sleep(Duration::from_secs(12)).await;
                        return Err(RelayError::QuotaExceeded);
                    }
                    relay.answer(request).await
                }
            },
        );
        let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
        assert!(
            began.elapsed() < Duration::from_secs(30),
            "the desktop gave up after {:?}",
            began.elapsed()
        );
        let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
            panic!("{sent:?}");
        };
        if !sent.has_more {
            assert!(sent.has_changes, "{sent:?}");
            assert_eq!(sent.refused.len(), 3);
            finished = true;
            break;
        }
    }
    assert!(finished, "the last file never got a turn");
    assert_eq!(relay.taken.lock().unwrap().len(), PARTS);
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_third_file_arrives_after_both_a_fast_and_a_slow_refusal() {
    for slow_first in [false, true] {
        send_past_two_refusals(slow_first).await;
    }
}

async fn send_past_two_refusals(slow_first: bool) {
    let _held = relay_slow_link_tests::hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let first = change_film(&actor).await;
    save_film(&actor, "second.mov", 2).await;
    save_film(&actor, "third.mov", 3).await;
    let relay = Relay::new(Duration::ZERO);
    // The files differ in just their first part. Refuse the first two in
    // scan order, with the second answer coming after the caller's deadline.
    relay
        .taken
        .lock()
        .unwrap()
        .extend(first.into_iter().skip(1));
    let order = std::cell::RefCell::new(Vec::new());
    let mut finished = false;
    for _ in 0..4 {
        let sent = actor.relay_with_io(
            AnsweredBy::default(),
            RelayOperation::SendLargeFiles {
                workspace_id: "ws".into(),
            },
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            |request, _| {
                let index = request.uploads().first().map(|part| {
                    let mut order = order.borrow_mut();
                    if !order.contains(&part.sha256) {
                        order.push(part.sha256.clone());
                    }
                    order.iter().position(|sha| *sha == part.sha256).unwrap()
                });
                let relay = Arc::clone(&relay);
                async move {
                    if index == Some(1) || (slow_first && index == Some(0)) {
                        tokio::time::sleep(Duration::from_secs(25)).await;
                    }
                    if matches!(index, Some(0 | 1)) {
                        return Err(RelayError::QuotaExceeded);
                    }
                    relay.answer(request).await
                }
            },
        );
        let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
        let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
            panic!("{sent:?}");
        };
        if !sent.has_more {
            assert!(sent.has_changes, "{sent:?}");
            assert_eq!(sent.refused.len(), 2, "{sent:?}");
            finished = true;
            break;
        }
    }
    assert_eq!(order.borrow().len(), 3, "the last file never got a turn");
    assert!(finished);
    assert_eq!(relay.taken.lock().unwrap().len(), PARTS);
    supervisor.close(&path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_quick_refusal_is_heard_before_the_next_batch_can_grow() {
    for refusal in [RelayError::Unauthorized, RelayError::QuotaExceeded] {
        let _held = relay_slow_link_tests::hold_clock();
        let (_scratch, path) = home();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&path, 1_100).unwrap().actor;
        change_film(&actor).await;
        let relay = Relay::new(Duration::ZERO);
        let attempts = std::cell::Cell::new(0);
        let sent = actor.relay_with_io(
            AnsweredBy::default(),
            RelayOperation::SendLargeFiles {
                workspace_id: "ws".into(),
            },
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            |request, _| {
                let relay = Arc::clone(&relay);
                let refused = if request.uploads().is_empty() {
                    None
                } else {
                    attempts.set(attempts.get() + 1);
                    (attempts.get() == 1).then(|| refusal.clone())
                };
                async move {
                    match refused {
                        Some(error) => Err(error),
                        None => relay.answer(request).await,
                    }
                }
            },
        );
        let sent = relay_slow_link_tests::as_time_passes(&actor, sent).await;
        assert_eq!(attempts.get(), 1, "{refusal:?}: {sent:?}");
        match (refusal, sent) {
            (RelayError::Unauthorized, Err(RuntimeError::Relay(RelayError::Unauthorized))) => {}
            (
                RelayError::QuotaExceeded,
                Ok(RelayOperationOutcome::LargeFilesSent(Some(result))),
            ) => {
                assert_eq!(result.refused.len(), 1);
                assert_eq!(result.refused[0].error, RelayError::QuotaExceeded);
            }
            other => panic!("{other:?}"),
        }
        supervisor.close(&path).unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn the_caller_can_stop_waiting_for_parts_after_the_manifest() {
    let _held = relay_slow_link_tests::hold_clock();
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    change_film(&actor).await;
    let relay = Relay::new(Duration::ZERO);
    *relay.parts_take.lock().unwrap() = Duration::from_secs(15);
    let token = CancellationToken::new();
    let send = actor.relay_with_io(
        AnsweredBy::default(),
        RelayOperation::SendLargeFiles {
            workspace_id: "ws".into(),
        },
        LeaseRegistry::default(),
        token.clone(),
        None,
        |request, _| {
            let relay = Arc::clone(&relay);
            if !request.uploads().is_empty() {
                token.cancel();
            }
            async move { relay.answer(request).await }
        },
    );
    let sent = relay_slow_link_tests::as_time_passes(&actor, send).await;
    assert!(matches!(sent, Err(RuntimeError::Cancelled)), "{sent:?}");
    assert!(relay.taken.lock().unwrap().is_empty());
    supervisor.close(&path).unwrap();
}

async fn sends_the_rest_in_the_next_call(thinks: Duration, parts_take: Duration, arrived: usize) {
    let (_scratch, path) = home();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let parts = change_film(&actor).await;
    let relay = Relay::new(Duration::ZERO);
    let send = || RelayOperation::SendLargeFiles {
        workspace_id: "ws".into(),
    };
    *relay.thinks.lock().unwrap() = thinks;
    *relay.parts_take.lock().unwrap() = parts_take;
    let sent = relay_slow_link_tests::as_time_passes(&actor, run(&actor, &relay, send())).await;
    let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
        panic!("{sent:?}");
    };
    assert!(sent.has_more && !sent.has_changes, "{sent:?}");
    assert_eq!(relay.taken.lock().unwrap().len(), arrived);

    let sent = relay_slow_link_tests::as_time_passes(&actor, run(&actor, &relay, send())).await;
    let Ok(RelayOperationOutcome::LargeFilesSent(Some(sent))) = sent else {
        panic!("{sent:?}");
    };
    assert!(!sent.has_more && sent.has_changes, "{sent:?}");
    assert!(sent.refused.is_empty());
    let mut taken = relay.taken.lock().unwrap().clone();
    assert_eq!(taken.len(), PARTS, "each part goes once");
    taken.sort_unstable();
    let mut parts = parts;
    parts.sort_unstable();
    assert_eq!(taken, parts);
    supervisor.close(&path).unwrap();
}
