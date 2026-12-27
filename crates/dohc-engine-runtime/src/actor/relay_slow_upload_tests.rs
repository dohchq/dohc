//! Files that cross a link too slow for one push, sent the way the app does:
//! 30 seconds a push, and the next one at once.
use super::super::relay_slow_link_tests::{a_second_passes, as_time_passes, hold_clock};
use super::*;
use crate::ActorHandle;
use std::time::Duration;
use tokio::time::Instant;

const KIB: usize = 1024;
/// The app's deadline for one push.
const DEADLINE: Duration = Duration::from_secs(30);

/// A relay behind a link that carries `bytes_a_second`, shared in turn by
/// whatever is being uploaded.
struct SlowLink {
    relay: Mutex<Relay>,
    bytes_a_second: usize,
    link: tokio::sync::Mutex<()>,
    carried: Mutex<usize>,
    /// What the next single upload answers, once its bytes are here.
    refusal: Mutex<Option<RelayError>>,
}

impl SlowLink {
    fn new(bytes_a_second: usize) -> Arc<Self> {
        Arc::new(Self {
            relay: Mutex::default(),
            bytes_a_second,
            link: tokio::sync::Mutex::default(),
            carried: Mutex::default(),
            refusal: Mutex::default(),
        })
    }

    async fn carry(&self, mut bytes: usize) {
        while bytes > 0 {
            let _turn = self.link.lock().await;
            let chunk = bytes.min(self.bytes_a_second / 4);
            let took = chunk as f64 / self.bytes_a_second as f64;
            tokio::time::sleep(Duration::from_secs_f64(took)).await;
            *self.carried.lock().unwrap() += chunk;
            bytes -= chunk;
        }
    }

    async fn answer(&self, request: RelayIoRequest) -> Result<RelayIoResponse, RelayError> {
        match &request {
            RelayIoRequest::UploadBlob(upload) => {
                self.carry(upload.bytes.len()).await;
                if let Some(refusal) = self.refusal.lock().unwrap().take() {
                    return Err(refusal);
                }
            }
            RelayIoRequest::UploadBlobs(uploads) => {
                let bytes = uploads.iter().map(|upload| upload.bytes.len()).sum();
                self.carry(bytes).await;
            }
            _ => {}
        }
        Ok(self.relay.lock().unwrap().answer(&request))
    }

    fn sent(&self) -> usize {
        self.relay.lock().unwrap().ops.len()
    }
}

struct Home {
    _scratch: ScratchDir,
    path: std::path::PathBuf,
    supervisor: WorkspaceSupervisor,
    actor: ActorHandle,
    link: Arc<SlowLink>,
}

/// The content of the file that change `at` writes.
fn content(at: usize, bytes: usize) -> Vec<u8> {
    let mut content = vec![at as u8; bytes];
    content[0] = 200;
    content
}

/// A home with one change for each of `files`, given by their sizes.
fn home(files: &[usize], bytes_a_second: usize) -> Home {
    let (scratch, path, mut store) = fixture_with_files(0);
    for (at, bytes) in files.iter().enumerate() {
        let content = content(at, *bytes);
        append_file_bytes(&mut store, at, &format!("moment-{at}"), content);
    }
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    Home {
        _scratch: scratch,
        path,
        supervisor,
        actor,
        link: SlowLink::new(bytes_a_second),
    }
}

type Pushed = Result<RelayOperationOutcome, RuntimeError>;

impl Home {
    /// Pushes for `account`, or for none that is named.
    async fn push_as(&self, account: Option<&str>) -> Pushed {
        let link = Arc::clone(&self.link);
        let account = account.map(|token| RelayConfiguration {
            base_url: "https://relay.example".into(),
            socket_path: None,
            bearer_token: token.into(),
            #[cfg(debug_assertions)]
            allow_insecure_loopback_for_tests: false,
        });
        let push = self.actor.relay_with_io(
            AnsweredBy {
                native_settlements: false,
                account,
            },
            push_operation(),
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            move |request, _token| {
                let link = Arc::clone(&link);
                async move { link.answer(request).await }
            },
        );
        let began = Instant::now();
        let pushed = as_time_passes(&self.actor, push).await;
        let took = began.elapsed();
        assert!(took < DEADLINE, "the app gave up long before {took:?}");
        pushed
    }

    async fn push(&self) -> Pushed {
        self.push_as(None).await
    }

    async fn push_until_sent(&self, account: Option<&str>) {
        let began = Instant::now();
        loop {
            match self.push_as(account).await.unwrap() {
                RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
                    has_more: false, ..
                }) => return,
                RelayOperationOutcome::FileSending | RelayOperationOutcome::Sync(_) => {}
                other => panic!("{other:?}"),
            }
            assert!(began.elapsed() < Duration::from_secs(200));
        }
    }

    async fn wait(&self, seconds: u64) {
        let slept = tokio::time::sleep(Duration::from_secs(seconds));
        as_time_passes(&self.actor, slept).await;
    }

    /// Whether the file is still on its way.
    async fn sends(&self) -> bool {
        a_second_passes().await;
        let before = *self.link.carried.lock().unwrap();
        a_second_passes().await;
        *self.link.carried.lock().unwrap() > before
    }
}

fn still_sending(pushed: &Pushed) -> bool {
    matches!(pushed, Ok(RelayOperationOutcome::FileSending))
}

#[tokio::test(start_paused = true)]
async fn a_file_that_needs_minutes_is_sent_once_and_changes_before_it_go_first() {
    let _held = hold_clock();
    let large = 8 * KIB * KIB;
    let mut files = [KIB, KIB, KIB, large, KIB];
    // The large file's name sorts first. Only the order of the changes counts.
    let first = hex_sha256(&content(3, large));
    for (at, bytes) in files.iter_mut().enumerate().take(3) {
        while hex_sha256(&content(at, *bytes)) < first {
            *bytes += 1;
        }
    }
    let home = home(&files, 64 * KIB);
    let began = Instant::now();
    let mut sent = Vec::new();
    loop {
        let more = match home.push().await {
            Ok(RelayOperationOutcome::FileSending) => true,
            Ok(RelayOperationOutcome::Sync(SyncPassOutcome::Complete { has_more, .. })) => has_more,
            other => panic!("{other:?}"),
        };
        sent.push(home.link.sent());
        if !more {
            break;
        }
        assert!(began.elapsed() < Duration::from_secs(200), "{sent:?}");
    }
    assert_eq!(sent.first(), Some(&3), "{sent:?}");
    assert_eq!(sent.last(), Some(&5), "{sent:?}");
    let bytes: usize = files.iter().sum();
    assert_eq!(*home.link.carried.lock().unwrap(), bytes);
    home.supervisor.close(&home.path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_upload_that_failed_between_two_pushes_fails_the_next_and_starts_over() {
    let _held = hold_clock();
    let home = home(&[2 * KIB * KIB], 64 * KIB);
    *home.link.refusal.lock().unwrap() = Some(RelayError::ServerBusy);
    assert!(still_sending(&home.push().await));
    home.wait(30).await;
    let pushed = home.push().await;
    assert!(
        matches!(pushed, Err(RuntimeError::Relay(RelayError::ServerBusy))),
        "{pushed:?}"
    );
    assert!(still_sending(&home.push().await));
    home.push_until_sent(None).await;
    assert_eq!(home.link.sent(), 1);
    home.supervisor.close(&home.path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn two_pushes_at_once_send_a_file_once() {
    let _held = hold_clock();
    let home = home(&[2 * KIB * KIB], 64 * KIB);
    let (one, two) = tokio::join!(home.push(), home.push());
    assert!(
        still_sending(&one) && still_sending(&two),
        "{one:?} {two:?}"
    );
    home.push_until_sent(None).await;
    assert_eq!(home.link.sent(), 1);
    assert_eq!(*home.link.carried.lock().unwrap(), 2 * KIB * KIB);
    home.supervisor.close(&home.path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_file_that_two_pushes_wait_for_is_sent_once_for_both() {
    let _held = hold_clock();
    let bytes = 640 * KIB;
    let home = home(&[bytes], 64 * KIB);
    let (one, two) = tokio::join!(home.push(), home.push());
    for pushed in [one, two] {
        assert!(
            matches!(pushed, Ok(RelayOperationOutcome::Sync(_))),
            "{pushed:?}"
        );
    }
    assert_eq!(home.link.sent(), 1);
    assert_eq!(*home.link.carried.lock().unwrap(), bytes);
    home.supervisor.close(&home.path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn small_files_that_need_many_pushes_together_are_sent_once() {
    let _held = hold_clock();
    let home = home(&[200 * KIB; 4], 16 * KIB);
    assert!(still_sending(&home.push().await));
    home.push_until_sent(None).await;
    assert_eq!(home.link.sent(), 4);
    assert_eq!(*home.link.carried.lock().unwrap(), 800 * KIB);
    home.supervisor.close(&home.path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_file_that_the_server_no_longer_has_is_sent_again() {
    let _held = hold_clock();
    let home = home(&[2 * KIB * KIB], 64 * KIB);
    assert!(still_sending(&home.push().await));
    home.wait(30).await;
    assert!(!std::mem::take(&mut home.link.relay.lock().unwrap().blobs).is_empty());
    home.push_until_sent(None).await;
    assert_eq!(home.link.sent(), 1);
    assert_eq!(*home.link.carried.lock().unwrap(), 4 * KIB * KIB);
    home.supervisor.close(&home.path).unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_push_after_an_upload_stopped_starts_it_over() {
    let _held = hold_clock();
    let home = home(&[8 * KIB * KIB], 32 * KIB);
    assert!(still_sending(&home.push().await));
    home.wait(150).await;
    let pushed = home.push().await;
    assert!(still_sending(&pushed), "{pushed:?}");
    assert!(home.sends().await);
    home.supervisor.close(&home.path).unwrap();
}

/// The uploads of one store, over a link that takes `SENDING` for each request.
#[derive(Default)]
struct Lane {
    uploads: FileUploads,
    stop: CancellationToken,
    /// The files of each request, and whether it was answered.
    requests: Arc<Mutex<Vec<(String, bool)>>>,
    refusal: Arc<Mutex<Option<RelayError>>>,
}

const SENDING: Duration = Duration::from_secs(25);

impl Lane {
    /// Waits for files named by one letter each, as a push that begins now.
    async fn send(&self, files: &str, epoch: &str) -> Option<Result<(), RelayError>> {
        self.send_for(files, epoch, Instant::now()).await
    }

    async fn send_for(
        &self,
        files: &str,
        epoch: &str,
        began: Instant,
    ) -> Option<Result<(), RelayError>> {
        self.send_on(files, epoch, began, None).await
    }

    /// For an ordinary push or a large-file scan that can span pushes.
    async fn send_on(
        &self,
        files: &str,
        epoch: &str,
        began: Instant,
        scan: Option<&mut relay_file_upload::FileScan>,
    ) -> Option<Result<(), RelayError>> {
        let files: Vec<_> = files
            .chars()
            .map(|name| BlobUploadRequest {
                workspace_id: WORKSPACE.into(),
                replication_epoch: epoch.into(),
                stream_identity: "stream".into(),
                sha256: name.into(),
                bytes: Vec::new(),
            })
            .collect();
        let execute_io = |request: RelayIoRequest, _token| {
            let names = request.uploads().iter().map(|file| file.sha256.as_str());
            let mut requests = self.requests.lock().unwrap();
            let at = requests.len();
            requests.push((names.collect(), false));
            let (requests, refusal) = (Arc::clone(&self.requests), Arc::clone(&self.refusal));
            async move {
                tokio::time::sleep(SENDING).await;
                requests.lock().unwrap()[at].1 = true;
                match refusal.lock().unwrap().take() {
                    Some(refusal) => Err(refusal),
                    None => Ok(RelayIoResponse::UploadBlob),
                }
            }
        };
        self.uploads
            .send(&files, None, began, scan, &self.stop, &execute_io)
            .await
    }

    fn requests(&self) -> Vec<(String, bool)> {
        self.requests.lock().unwrap().clone()
    }
}

fn answered(files: &str) -> (String, bool) {
    (files.to_owned(), true)
}

#[tokio::test(start_paused = true)]
async fn a_push_that_wants_other_files_waits_and_sends_only_those() {
    let lane = Lane::default();
    assert_eq!(lane.send("ab", "epoch").await, None);
    // Five seconds for the first two, and 15 of the 25 that the other needs.
    assert_eq!(lane.send("bc", "epoch").await, None);
    assert_eq!(lane.send("c", "epoch").await, Some(Ok(())));
    assert_eq!(lane.requests(), [answered("ab"), answered("c")]);
}

#[tokio::test(start_paused = true)]
async fn a_push_that_learns_late_what_was_missing_does_not_send_it_again() {
    let lane = Lane::default();
    assert_eq!(lane.send("a", "epoch").await, None);
    // This one asked the server just before the file arrived.
    let began = Instant::now();
    assert_eq!(lane.send("a", "epoch").await, Some(Ok(())));
    // The answer took longer than a push waits for its files.
    tokio::time::sleep(Duration::from_secs(29)).await;
    assert_eq!(lane.send_for("a", "epoch", began).await, Some(Ok(())));
    assert_eq!(lane.requests(), [answered("a")]);
}

#[tokio::test(start_paused = true)]
async fn a_push_hears_an_ended_sign_in_whichever_files_it_wants() {
    let lane = Lane::default();
    *lane.refusal.lock().unwrap() = Some(RelayError::Unauthorized);
    assert_eq!(lane.send("a", "epoch").await, None);
    let refused = Some(Err(RelayError::Unauthorized));
    assert_eq!(lane.send("b", "epoch").await, refused);
    assert_eq!(lane.requests(), [answered("a")]);
}

#[tokio::test(start_paused = true)]
async fn an_interrupted_scan_hears_a_sign_in_failure_even_when_a_push_heard_it_first() {
    for same_home in [true, false] {
        let lane = Lane::default();
        let mut scan = relay_file_upload::FileScan::default();
        let transport = DeferredRelayTransport::default();
        *lane.refusal.lock().unwrap() = Some(RelayError::Unauthorized);
        assert_eq!(
            lane.send_on("a", "epoch", Instant::now(), Some(&mut scan))
                .await,
            None
        );
        scan.pause(None, WORKSPACE.into(), &transport);
        assert_eq!(
            lane.send("b", "epoch").await,
            Some(Err(RelayError::Unauthorized))
        );
        let workspace = if same_home { WORKSPACE } else { "other" };
        scan.begin(None, workspace, &transport);
        let heard = scan.ready(Instant::now(), &transport).await;
        if same_home {
            assert!(matches!(
                heard,
                Err(RuntimeError::Relay(RelayError::Unauthorized))
            ));
        } else {
            assert!(matches!(heard, Ok(true)));
        }
        assert_eq!(lane.requests(), [answered("a")]);
    }
}

#[tokio::test(start_paused = true)]
async fn a_late_file_refusal_only_reaches_pushes_waiting_for_that_batch() {
    for (first, next) in [("a", "b"), ("ab", "bc")] {
        let lane = Lane::default();
        *lane.refusal.lock().unwrap() = Some(RelayError::QuotaExceeded);
        assert_eq!(lane.send(first, "epoch").await, None);
        let began = Instant::now();
        // The refusal comes while another request waits for the link.
        assert_eq!(lane.send(next, "epoch").await, None);
        let refused = Some(Err(RelayError::QuotaExceeded));
        assert_eq!(lane.send_for(first, "epoch", began).await, refused);
        assert_eq!(lane.send_for(next, "epoch", began).await, None);
        assert_eq!(lane.send(next, "epoch").await, Some(Ok(())));
        assert_eq!(lane.requests(), [answered(first), answered(next)]);
    }
}

/// As when the server has no room for one large file, but has for the next.
#[tokio::test(start_paused = true)]
async fn an_operation_that_heard_of_a_refusal_goes_on_with_its_other_files() {
    let lane = Lane::default();
    *lane.refusal.lock().unwrap() = Some(RelayError::QuotaExceeded);
    assert_eq!(lane.send("a", "epoch").await, None);
    let began = Instant::now();
    let mut scan = relay_file_upload::FileScan::default();
    let refused = Some(Err(RelayError::QuotaExceeded));
    let first = lane.send_on("a", "epoch", began, Some(&mut scan)).await;
    assert_eq!(first, refused);
    let next = lane.send_on("b", "epoch", began, Some(&mut scan)).await;
    assert_eq!(next, None);
    assert_eq!(lane.send("b", "epoch").await, Some(Ok(())));
    assert_eq!(lane.requests(), [answered("a"), answered("b")]);
}

#[tokio::test(start_paused = true)]
async fn a_scan_longer_than_two_minutes_still_reaches_its_last_file() {
    let lane = Lane::default();
    // Every reply takes 25 seconds. The first six are refusals and the
    // seventh succeeds. Each new call asks about all seven in order.
    let mut finished = false;
    let mut scan = relay_file_upload::FileScan::default();
    for _ in 0..10 {
        let began = Instant::now();
        for file in ["a", "b", "c", "d", "e", "f", "g"] {
            let expected = (file != "g").then_some(RelayError::QuotaExceeded);
            *lane.refusal.lock().unwrap() = expected.clone();
            let Some(sent) = lane.send_on(file, "epoch", began, Some(&mut scan)).await else {
                break;
            };
            assert_eq!(sent, expected.map_or(Ok(()), Err));
            finished = file == "g";
        }
        if finished {
            break;
        }
    }
    assert!(finished, "{:?}", lane.requests());
    assert_eq!(lane.requests().len(), 7);
    // An independent new scan can retry straight away.
    assert_eq!(lane.send("a", "epoch").await, None);
    assert_eq!(lane.send("a", "epoch").await, Some(Ok(())));
}

#[tokio::test(start_paused = true)]
async fn a_scan_forgets_an_unclaimed_file_refusal_after_two_idle_minutes() {
    let lane = Lane::default();
    *lane.refusal.lock().unwrap() = Some(RelayError::QuotaExceeded);
    assert_eq!(lane.send("a", "epoch").await, None);
    // The refusal arrives while the second file waits for the link.
    assert_eq!(lane.send("b", "epoch").await, None);
    tokio::time::sleep(Duration::from_secs(121)).await;
    assert_eq!(lane.send("a", "epoch").await, None);
    assert_eq!(lane.send("a", "epoch").await, Some(Ok(())));
    assert_eq!(
        lane.requests(),
        [answered("a"), answered("b"), answered("a")]
    );
}

#[tokio::test(start_paused = true)]
async fn two_pushes_that_wait_for_files_both_hear_that_they_failed() {
    let lane = Lane::default();
    assert_eq!(lane.send("ab", "epoch").await, None);
    *lane.refusal.lock().unwrap() = Some(RelayError::ServerBusy);
    let refused = Some(Err(RelayError::ServerBusy));
    let both = tokio::join!(lane.send("ab", "epoch"), lane.send("ab", "epoch"));
    assert_eq!(both, (refused.clone(), refused));
    assert_eq!(lane.requests(), [answered("ab")]);
    // One that begins later asks the server what arrived, and goes on.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(lane.send("b", "epoch").await, None);
    assert_eq!(lane.send("b", "epoch").await, Some(Ok(())));
}

#[tokio::test(start_paused = true)]
async fn a_push_ignores_a_refusal_from_long_ago() {
    let lane = Lane::default();
    *lane.refusal.lock().unwrap() = Some(RelayError::ServerBusy);
    assert_eq!(lane.send("a", "epoch").await, None);
    tokio::time::sleep(Duration::from_secs(300)).await;
    assert_eq!(lane.send("a", "epoch").await, None);
    assert_eq!(lane.send("a", "epoch").await, Some(Ok(())));
    assert_eq!(lane.requests(), [answered("a"), answered("a")]);
}

#[tokio::test(start_paused = true)]
async fn an_upload_for_an_outdated_identity_stops_for_the_current_one() {
    let lane = Lane::default();
    assert_eq!(lane.send("a", "epoch").await, None);
    assert_eq!(lane.send("a", "next").await, None);
    assert_eq!(lane.send("a", "next").await, Some(Ok(())));
    assert_eq!(lane.requests(), [("a".to_owned(), false), answered("a")]);
}

#[tokio::test(start_paused = true)]
async fn a_push_whose_upload_is_stopped_fails_at_once() {
    let lane = Lane::default();
    let stops = async {
        tokio::time::sleep(Duration::from_secs(5)).await;
        lane.stop.cancel();
    };
    let (sent, ()) = tokio::join!(lane.send("a", "epoch"), stops);
    assert_eq!(sent, Some(Err(RelayError::Partitioned)));
}

/// Whether the file is still on its way after `then` ran, once one push began it.
async fn goes_on_after(then: impl AsyncFnOnce(&Home)) -> bool {
    let _held = hold_clock();
    let home = home(&[10 * KIB * KIB], 32 * KIB);
    let pushed = home.push_as(Some("one")).await;
    assert!(still_sending(&pushed), "{pushed:?}");
    then(&home).await;
    home.sends().await
}

#[tokio::test(start_paused = true)]
async fn an_upload_stops_once_no_push_comes_for_it() {
    assert!(goes_on_after(async |home| home.wait(60).await).await);
    assert!(!goes_on_after(async |home| home.wait(150).await).await);
}

#[tokio::test(start_paused = true)]
async fn an_upload_stops_when_the_home_closes() {
    let closes = async |home: &Home| {
        home.supervisor.close(&home.path).unwrap();
    };
    assert!(!goes_on_after(closes).await);
}

#[tokio::test(start_paused = true)]
async fn an_upload_starts_over_for_another_account() {
    for (token, uploads) in [("one", 1), ("two", 2)] {
        let _held = hold_clock();
        let home = home(&[2 * KIB * KIB], 64 * KIB);
        assert!(still_sending(&home.push_as(Some("one")).await));
        let before = *home.link.carried.lock().unwrap();
        home.push_until_sent(Some(token)).await;
        let first = if uploads == 1 { 0 } else { before };
        assert_eq!(
            *home.link.carried.lock().unwrap(),
            first + 2 * KIB * KIB,
            "{token}"
        );
        home.supervisor.close(&home.path).unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn an_upload_stops_when_the_server_refuses_the_sign_in() {
    let refused = async |home: &Home| {
        let fetch = home.actor.relay_with_io(
            AnsweredBy::default(),
            RelayOperation::FetchPull {
                workspace_id: WORKSPACE.into(),
                settle_repairs: false,
            },
            LeaseRegistry::default(),
            CancellationToken::new(),
            None,
            |_request, _token| async { Err(RelayError::Unauthorized) },
        );
        let fetched = as_time_passes(&home.actor, fetch).await;
        assert!(
            matches!(fetched, Err(RuntimeError::Relay(RelayError::Unauthorized))),
            "{fetched:?}"
        );
    };
    assert!(!goes_on_after(refused).await);
}
