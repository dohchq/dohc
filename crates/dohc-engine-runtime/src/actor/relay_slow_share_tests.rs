//! Files of a received share that cross a link too slow for one pull, asked for
//! the way the app does: 30 seconds a pull.
use super::super::relay_share_blob_tests::{pull_the_share, receiving_workspace};
use super::super::relay_share_files::ShareFiles;
use super::*;

struct Receiver {
    _scratch: dohc_engine_testkit::ScratchDir,
    path: std::path::PathBuf,
    supervisor: crate::WorkspaceSupervisor,
    actor: ActorHandle,
    link: Arc<SlowLink>,
}

type Pulled = Result<RelayOperationOutcome, RuntimeError>;

fn receiver(link: Arc<SlowLink>) -> Receiver {
    let (scratch, path) = receiving_workspace();
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    Receiver {
        _scratch: scratch,
        path,
        supervisor,
        actor,
        link,
    }
}

impl Receiver {
    /// Pulls for `account`, or for none that is named.
    async fn pull_as(&self, account: Option<&str>) -> Pulled {
        let link = Arc::clone(&self.link);
        let token = CancellationToken::new();
        let pull = self.actor.relay_with_io(
            AnsweredBy {
                native_settlements: false,
                account: account.map(|token| RelayConfiguration {
                    base_url: "https://relay.example".into(),
                    socket_path: None,
                    bearer_token: token.into(),
                    #[cfg(debug_assertions)]
                    allow_insecure_loopback_for_tests: false,
                }),
            },
            pull_the_share(),
            LeaseRegistry::default(),
            token.clone(),
            None,
            move |request, _token| {
                let link = Arc::clone(&link);
                async move { link.answer(request).await }
            },
        );
        as_time_passes(&self.actor, async {
            let mut pull = std::pin::pin!(pull);
            tokio::select! {
                biased;
                pulled = &mut pull => return pulled,
                () = tokio::time::sleep(DEADLINE) => token.cancel(),
            }
            pull.await
        })
        .await
    }

    async fn pull(&self) -> Pulled {
        self.pull_as(None).await
    }

    /// Pulls every `between` until the whole page is stored, for at most `within`.
    async fn pull_all(&self, between: Duration, within: Duration) {
        let began = Instant::now();
        let mut answers = Vec::new();
        loop {
            match self.pull().await {
                Ok(RelayOperationOutcome::ShareViewPulled(pulled)) => {
                    // The last pull names every file, whichever pull stored it.
                    assert_eq!(pulled.changed_paths.len(), self.link.files.len());
                    break;
                }
                other => answers.push(format!("{other:?}")),
            }
            self.wait(between).await;
            assert!(
                began.elapsed() < within,
                "not here after {:?}, {} KiB sent of {}: {answers:?}",
                began.elapsed(),
                *self.link.carried.lock().unwrap() / KIB,
                self.link.bytes() / KIB,
            );
        }
        all_here(&self.actor, &self.link).await;
    }

    async fn wait(&self, time: Duration) {
        as_time_passes(&self.actor, tokio::time::sleep(time)).await;
    }

    /// Whether a file still downloads.
    async fn receives(&self) -> bool {
        self.wait(Duration::from_secs(1)).await;
        let before = *self.link.carried.lock().unwrap();
        self.wait(Duration::from_secs(5)).await;
        *self.link.carried.lock().unwrap() > before
    }

    fn close(&self) {
        self.supervisor.close(&self.path).unwrap();
    }
}

fn arriving(pulled: &Pulled) -> bool {
    matches!(pulled, Ok(RelayOperationOutcome::FilesArriving))
}

#[tokio::test(start_paused = true)]
async fn a_shared_file_that_needs_minutes_arrives() {
    let _held = hold_clock();
    // The app asks again at once while it opens a share, and later every 30 seconds.
    for between in [Duration::ZERO, Duration::from_secs(30)] {
        let link = SlowLink::new(1, 8 * KIB * KIB, 64 * KIB);
        let within = link.needs() * 3 / 2;
        let receiver = receiver(link);
        receiver.pull_all(between, within).await;
        receiver.close();
    }
}

#[tokio::test(start_paused = true)]
async fn shared_files_that_need_many_pulls_arrive_once_each() {
    let _held = hold_clock();
    for (files, bytes) in [(5, 2 * KIB * KIB), (40, 200 * KIB)] {
        let link = SlowLink::new(files, bytes, 64 * KIB);
        let within = link.needs() * 3 / 2;
        let receiver = receiver(link);
        receiver.pull_all(Duration::ZERO, within).await;
        receiver.close();
    }
}

#[tokio::test(start_paused = true)]
async fn a_shared_file_stops_once_no_pull_comes_for_it() {
    let _held = hold_clock();
    let receiver = receiver(SlowLink::new(1, 10 * KIB * KIB, 8 * KIB));
    assert!(arriving(&receiver.pull().await));
    // Many shares can come before this one is asked about again.
    receiver.wait(Duration::from_secs(500)).await;
    assert!(receiver.receives().await);
    receiver.wait(Duration::from_secs(100)).await;
    assert!(!receiver.receives().await);
    // The next pull starts it over.
    assert!(arriving(&receiver.pull().await));
    assert!(receiver.receives().await);
    receiver.close();
    a_second_passes().await;
    let before = *receiver.link.carried.lock().unwrap();
    a_second_passes().await;
    assert_eq!(*receiver.link.carried.lock().unwrap(), before);
}

#[tokio::test(start_paused = true)]
async fn another_account_receives_a_shared_file_from_its_start() {
    let _held = hold_clock();
    let receiver = receiver(SlowLink::new(1, 2 * KIB * KIB, 64 * KIB));
    assert!(arriving(&receiver.pull_as(Some("one")).await));
    receiver.wait(Duration::from_secs(30)).await;
    assert!(arriving(&receiver.pull_as(Some("two")).await));
    receiver.close();
}

#[tokio::test(start_paused = true)]
async fn a_shared_file_that_fails_between_two_pulls_fails_the_next_and_starts_over() {
    let _held = hold_clock();
    let receiver = receiver(SlowLink::new(1, 2 * KIB * KIB, 64 * KIB));
    *receiver.link.fails_at_end.lock().unwrap() = true;
    assert!(arriving(&receiver.pull().await));
    receiver.wait(Duration::from_secs(30)).await;
    let pulled = receiver.pull().await;
    assert!(
        matches!(pulled, Err(RuntimeError::Relay(RelayError::ServerBusy))),
        "{pulled:?}"
    );
    assert!(arriving(&receiver.pull().await));
    receiver.close();
}

#[tokio::test(start_paused = true)]
async fn a_shared_file_arrives_behind_one_that_is_refused() {
    let _held = hold_clock();
    // The large file is asked for after the eight before it.
    let mut files: Vec<_> = (0..8).map(|file| vec![200 + file; KIB]).collect();
    files.push(vec![208; 2 * KIB * KIB]);
    let link = SlowLink::with(files, 64 * KIB);
    *link.called_text.lock().unwrap() = Some(0);
    let within = link.needs() * 3 / 2;
    let receiver = receiver(link);
    let began = Instant::now();
    let pulled = loop {
        match receiver.pull().await {
            Ok(RelayOperationOutcome::ShareViewPulled(pulled)) => break pulled,
            other => assert!(arriving(&other), "{other:?}"),
        }
        assert!(began.elapsed() < within, "not here after {within:?}");
    };
    assert_eq!((pulled.changed_paths.len(), pulled.skipped), (8, 1));
    // Every file crossed the link once.
    let carried = *receiver.link.carried.lock().unwrap();
    assert_eq!(carried, receiver.link.bytes());
    receiver.close();
}

#[tokio::test(start_paused = true)]
async fn a_sign_in_refused_earlier_does_not_stop_a_shared_file() {
    let link = SlowLink::new(1, 2 * KIB * KIB, 64 * KIB);
    let asked = [ShareBlobRequest {
        share_id: "share".into(),
        sha256: hex_sha256(&link.files[0]),
    }];
    let files = ShareFiles::default();
    let closed = CancellationToken::new();
    let receive = async |stop: &CancellationToken| {
        let link = Arc::clone(&link);
        let answer_by = Instant::now() + Duration::from_secs(15);
        let answer = move |request, _token| {
            let link = Arc::clone(&link);
            async move { link.answer(request).await }
        };
        files
            .receive(&asked, None, answer_by, stop, &closed, &answer)
            .await
    };
    let refused = CancellationToken::new();
    assert!(receive(&refused).await.is_none());
    let carried = *link.carried.lock().unwrap();
    // The next pull comes before anything else hears of it.
    refused.cancel();
    let stop = CancellationToken::new();
    assert!(receive(&stop).await.is_none());
    assert!(receive(&stop).await.is_none());
    assert!(receive(&stop).await.is_some_and(|files| files.is_ok()));
    assert!(*link.carried.lock().unwrap() <= carried + link.bytes() + KIB * KIB / 16);
}
