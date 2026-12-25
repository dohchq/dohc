use super::*;
use crate::WorkspaceSupervisor;
use dohc_engine_storage::hex_sha256;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const NOTE_PATH: &str = "notes/note.md";
const SAVED_VERSIONS: usize = 25;
const ROWS_IN_A_LOG_PAGE: usize = 10_000;
const ROUND_TRIP: Duration = Duration::from_millis(270);
const TCP_AND_TLS_HANDSHAKE: Duration = Duration::from_millis(540);

#[derive(Clone, Copy)]
struct Pace {
    new_connection: Duration,
    round_trip: Duration,
}

#[derive(Clone, Copy)]
struct SharedNote {
    versions: usize,
    empty_log_pages_before_it: usize,
}

const NOTE_SAVED_25_TIMES: SharedNote = SharedNote {
    versions: SAVED_VERSIONS,
    empty_log_pages_before_it: 0,
};

const NOTE_BEHIND_4_EMPTY_LOG_PAGES: SharedNote = SharedNote {
    versions: 1,
    empty_log_pages_before_it: 4,
};

#[derive(Default)]
struct Served {
    connections: usize,
    log_requests: usize,
    blob_requests: usize,
    blobs_in_flight: usize,
    most_blobs_in_flight: usize,
}

struct ShareRelay {
    address: SocketAddr,
    served: Arc<Mutex<Served>>,
    stop: Arc<AtomicBool>,
    accept: Option<std::thread::JoinHandle<()>>,
}

fn saved_version(index: usize) -> Vec<u8> {
    format!("# Note\n\nSaved version {index}.\n").into_bytes()
}

fn share_log_page(note: SharedNote, since: usize) -> String {
    let first = note.empty_log_pages_before_it * ROWS_IN_A_LOG_PAGE;
    if since < first {
        let next = (since / ROWS_IN_A_LOG_PAGE + 1) * ROWS_IN_A_LOG_PAGE;
        return serde_json::json!({ "ops": [], "nextCursor": next, "hasMore": true }).to_string();
    }
    let versions = if since == first { note.versions } else { 0 };
    let ops = (0..versions)
        .map(|index| {
            serde_json::json!({
                "relaySeq": first + index + 1,
                "originId": "granter",
                "originSeq": index,
                "opKind": "moment.append",
                "recordedAtMs": 1_000 + index,
                "payload": {
                    "versionId": "main",
                    "operation": "write",
                    "path": NOTE_PATH,
                    "payloadAfterPath": NOTE_PATH,
                    "payloadAfterBlobSha256": hex_sha256(&saved_version(index)),
                    "payloadAfterContentKind": "text",
                },
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({ "ops": ops, "nextCursor": first + note.versions, "hasMore": false })
        .to_string()
}

fn since(path: &str) -> usize {
    path.split_once("since=")
        .and_then(|(_, rest)| rest.split('&').next())
        .and_then(|since| since.parse().ok())
        .expect("a share log request names its cursor")
}

fn read_request_path(stream: &mut TcpStream) -> Option<String> {
    let mut request = Vec::new();
    let mut bytes = [0; 4096];
    while !request.windows(4).any(|part| part == b"\r\n\r\n") {
        let read = stream.read(&mut bytes).ok()?;
        if read == 0 {
            return None;
        }
        request.extend_from_slice(&bytes[..read]);
    }
    let request = String::from_utf8(request).ok()?;
    request.split_whitespace().nth(1).map(str::to_owned)
}

fn answer_blob(served: &Mutex<Served>, pace: Pace, note: SharedNote, sha256: &str) -> Vec<u8> {
    let index = (0..note.versions)
        .find(|index| hex_sha256(&saved_version(*index)) == sha256)
        .expect("a blob of the shared note");
    {
        let mut state = served.lock().unwrap();
        state.blob_requests += 1;
        state.blobs_in_flight += 1;
        state.most_blobs_in_flight = state.most_blobs_in_flight.max(state.blobs_in_flight);
    }
    std::thread::sleep(pace.round_trip);
    served.lock().unwrap().blobs_in_flight -= 1;
    saved_version(index)
}

fn serve_connection(mut stream: TcpStream, served: &Mutex<Served>, pace: Pace, note: SharedNote) {
    std::thread::sleep(pace.new_connection);
    while let Some(path) = read_request_path(&mut stream) {
        let (content_type, body) = match path.split_once("/blobs/") {
            Some((_, sha256)) => (
                "application/octet-stream",
                answer_blob(served, pace, note, sha256),
            ),
            None => {
                std::thread::sleep(pace.round_trip);
                served.lock().unwrap().log_requests += 1;
                let page = share_log_page(note, since(&path));
                ("application/json", page.into_bytes())
            }
        };
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\n\r\n",
            body.len()
        );
        if stream.write_all(head.as_bytes()).is_err() || stream.write_all(&body).is_err() {
            return;
        }
    }
}

impl ShareRelay {
    fn start(pace: Pace, note: SharedNote) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let served = Arc::new(Mutex::new(Served::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (accept_served, accept_stop) = (Arc::clone(&served), Arc::clone(&stop));
        let accept = std::thread::spawn(move || {
            let mut connections = Vec::new();
            loop {
                let (stream, _) = listener.accept().unwrap();
                if accept_stop.load(Ordering::SeqCst) {
                    break;
                }
                accept_served.lock().unwrap().connections += 1;
                let served = Arc::clone(&accept_served);
                connections.push(std::thread::spawn(move || {
                    serve_connection(stream, &served, pace, note);
                }));
            }
            for connection in connections {
                connection.join().unwrap();
            }
        });
        Self {
            address,
            served,
            stop,
            accept: Some(accept),
        }
    }

    fn configuration(&self) -> RelayConfiguration {
        RelayConfiguration {
            base_url: format!("http://{}", self.address),
            socket_path: None,
            bearer_token: "token".to_owned(),
            allow_insecure_loopback_for_tests: true,
        }
    }

    fn finish(mut self) -> Served {
        self.stop.store(true, Ordering::SeqCst);
        drop(TcpStream::connect(self.address).unwrap());
        self.accept.take().unwrap().join().unwrap();
        std::mem::take(&mut *self.served.lock().unwrap())
    }
}

struct AddedNote {
    outcome: ShareViewPullOutcome,
    pull: Duration,
    pulls: usize,
}

pub(super) fn receiving_workspace() -> (ScratchDir, std::path::PathBuf) {
    let scratch = ScratchDir::new().unwrap();
    let path = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&path, 1_000).unwrap();
    dohc_engine_domain::VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    (scratch, path)
}

pub(super) fn pull_the_share() -> RelayOperation {
    RelayOperation::PullShareView {
        workspace_id: "ws".to_owned(),
        share_id: "share".to_owned(),
        granted: dohc_engine_sync::ShareGrant {
            scope: dohc_engine_sync::ShareScope::Paths(vec!["notes".to_owned()]),
            version_id: None,
            access: dohc_engine_sync::ShareAccess::View,
            reach: None,
        },
    }
}

async fn add_the_shared_note(relay: &ShareRelay) -> AddedNote {
    let (_scratch, path) = receiving_workspace();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&path, 1_100).unwrap().actor;
    let started = Instant::now();
    let mut pulls = 0;
    let outcome = loop {
        let pulled = actor
            .relay(
                relay.configuration(),
                pull_the_share(),
                LeaseRegistry::default(),
                CancellationToken::new(),
                None,
            )
            .await
            .unwrap();
        pulls += 1;
        let RelayOperationOutcome::ShareViewPulled(outcome) = pulled else {
            panic!("a share view pull answers with its outcome");
        };
        if !outcome.has_more {
            break outcome;
        }
        actor
            .relay(
                relay.configuration(),
                RelayOperation::CommitShareViewCursor {
                    workspace_id: "ws".to_owned(),
                    cursor: outcome.pending_cursor.clone(),
                },
                LeaseRegistry::default(),
                CancellationToken::new(),
                None,
            )
            .await
            .unwrap();
    };
    let pull = started.elapsed();
    drop(actor);
    supervisor.close(&path).unwrap();
    AddedNote {
        outcome,
        pull,
        pulls,
    }
}

#[test]
#[ignore = "manual share add benchmark; run alone with --ignored --nocapture"]
fn share_pull_of_a_note_saved_25_times_benchmark() {
    let pace = Pace {
        new_connection: TCP_AND_TLS_HANDSHAKE,
        round_trip: ROUND_TRIP,
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    for _ in 0..3 {
        let relay = ShareRelay::start(pace, NOTE_SAVED_25_TIMES);
        let added = runtime.block_on(add_the_shared_note(&relay));
        let served = relay.finish();
        println!(
            "{}",
            serde_json::json!({
                "benchmark": "share_pull_of_a_note_saved_25_times",
                "round_trip_ms": ROUND_TRIP.as_millis(),
                "new_connection_ms": TCP_AND_TLS_HANDSHAKE.as_millis(),
                "fetched": added.outcome.fetched,
                "blob_requests": served.blob_requests,
                "most_blobs_in_flight": served.most_blobs_in_flight,
                "connections": served.connections,
                "pull_ms": added.pull.as_millis(),
            })
        );
    }
    for _ in 0..3 {
        let relay = ShareRelay::start(pace, NOTE_BEHIND_4_EMPTY_LOG_PAGES);
        let added = runtime.block_on(add_the_shared_note(&relay));
        let served = relay.finish();
        println!(
            "{}",
            serde_json::json!({
                "benchmark": "share_add_of_a_note_behind_4_empty_log_pages",
                "round_trip_ms": ROUND_TRIP.as_millis(),
                "new_connection_ms": TCP_AND_TLS_HANDSHAKE.as_millis(),
                "pull_calls": added.pulls,
                "log_requests": served.log_requests,
                "blob_requests": served.blob_requests,
                "connections": served.connections,
                "pull_ms": added.pull.as_millis(),
            })
        );
    }
}
