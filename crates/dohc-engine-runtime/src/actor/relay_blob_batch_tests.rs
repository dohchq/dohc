use super::*;
use dohc_engine_sync::BlobDownloadSpec;
use std::sync::Condvar;
use std::time::Duration;

#[derive(Default)]
struct InFlight {
    now: usize,
    most: usize,
}

/// Runs one batch whose every download waits for `expected` of them to be in
/// flight, and returns the most that ever were.
async fn most_in_flight(likely_small: bool, expected: usize) -> usize {
    let in_flight = Arc::new((Mutex::new(InFlight::default()), Condvar::new()));
    let request = BlobDownloadBatchRequest {
        workspace_id: "ws".to_owned(),
        replication_epoch: "epoch".to_owned(),
        stream_identity: "stream".to_owned(),
        likely_small,
        blobs: (0..MAX_BLOB_DOWNLOAD_BATCH)
            .map(|index| BlobDownloadSpec {
                sha256: index.to_string(),
                limit_bytes: 1024,
                part: None,
            })
            .collect(),
    };
    let seen = Arc::clone(&in_flight);
    let response =
        execute_blob_download_batch(request, CancellationToken::new(), move |single, _| {
            assert_eq!(single.likely_small, likely_small);
            let (lock, wake) = &*seen;
            let mut state = lock.lock().unwrap();
            state.now += 1;
            state.most = state.most.max(state.now);
            wake.notify_all();
            let (state, waited) = wake
                .wait_timeout_while(state, Duration::from_secs(10), |state| {
                    state.most < expected
                })
                .unwrap();
            assert!(!waited.timed_out(), "{expected} downloads never overlapped");
            drop(state);
            // Time for one more than expected to start, if any would.
            std::thread::sleep(Duration::from_millis(50));
            lock.lock().unwrap().now -= 1;
            Ok(BlobDownloadBatchResponse {
                results: vec![Ok(BlobDownloadResponse {
                    bytes: single.blobs[0].sha256.clone().into_bytes(),
                    parts: None,
                })],
            })
        })
        .await
        .unwrap();
    let answers = response
        .results
        .into_iter()
        .map(|result| String::from_utf8(result.unwrap().bytes).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        answers,
        (0..MAX_BLOB_DOWNLOAD_BATCH)
            .map(|index| index.to_string())
            .collect::<Vec<_>>(),
        "answers keep the order they were asked in"
    );
    in_flight.0.lock().unwrap().most
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_a_batch_of_typed_updates_downloads_all_at_once() {
    assert_eq!(
        most_in_flight(true, MAX_BLOB_DOWNLOAD_BATCH).await,
        MAX_BLOB_DOWNLOAD_BATCH
    );
    assert_eq!(
        most_in_flight(false, MAX_CONCURRENT_BLOB_DOWNLOADS).await,
        MAX_CONCURRENT_BLOB_DOWNLOADS
    );
}
