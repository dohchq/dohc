use std::time::Duration;
use ureq::{
    Error,
    unversioned::transport::{Buffers, ConnectionDetails, Connector, NextTimeout, Transport},
};

/// Fails a request that has moved no byte for this long, however long it may
/// take in all.
#[derive(Debug)]
pub(super) struct QuietLimit(pub Duration);

impl<In: Transport> Connector<In> for QuietLimit {
    type Out = QuietLimited<In>;

    fn connect(
        &self,
        _: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<Self::Out>, Error> {
        Ok(chained.map(|transport| QuietLimited {
            transport,
            limit: self.0,
        }))
    }
}

#[derive(Debug)]
pub(super) struct QuietLimited<T> {
    transport: T,
    limit: Duration,
}

impl<T> QuietLimited<T> {
    fn next(&self, timeout: NextTimeout) -> NextTimeout {
        NextTimeout {
            after: timeout.after.min(self.limit.into()),
            reason: timeout.reason,
        }
    }
}

impl<T: Transport> Transport for QuietLimited<T> {
    fn buffers(&mut self) -> &mut dyn Buffers {
        self.transport.buffers()
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), Error> {
        let timeout = self.next(timeout);
        self.transport.transmit_output(amount, timeout)
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, Error> {
        let timeout = self.next(timeout);
        self.transport.await_input(timeout)
    }

    fn is_open(&mut self) -> bool {
        self.transport.is_open()
    }

    fn is_tls(&self) -> bool {
        self.transport.is_tls()
    }
}

#[cfg(test)]
mod tests {
    use crate::{HttpRelayTransport, configured_agent};
    use dohc_engine_storage::hex_sha256;
    use dohc_engine_sync::{
        BlobDownloadBatchRequest, BlobDownloadBatchResponse, BlobDownloadSpec, BlobUploadRequest,
        RelayError,
    };
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    /// Stands in for the 30 seconds a request has.
    const TIMEOUT: Duration = Duration::from_secs(3);
    /// Two fit in the timeout, and a third does not.
    const PIECE_EVERY: Duration = Duration::from_millis(1_200);
    const PIECES: usize = 4;
    const PIECE: &[u8] = &[7; 1024];

    fn transport(url: String) -> HttpRelayTransport {
        let mut transport =
            HttpRelayTransport::new_insecure_loopback_for_tests(url, "token").unwrap();
        transport.agent = configured_agent(
            TIMEOUT,
            true,
            None,
            &transport.endpoint_key,
            &transport.relay_accepts_gzip_request,
        );
        transport
    }

    /// A transport, and the request for a file of `PIECES` from a server
    /// that sends `pieces` of them and then nothing.
    fn slow_file(pieces: usize) -> (HttpRelayTransport, BlobDownloadBatchRequest) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            let length = PIECE.len() * PIECES;
            let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {length}\r\n\r\n");
            stream.write_all(head.as_bytes()).unwrap();
            for _ in 0..pieces {
                std::thread::sleep(PIECE_EVERY);
                if stream.write_all(PIECE).is_err() {
                    return;
                }
            }
            // Silent until the other side gives up.
            let _ = stream.read(&mut [0]);
        });
        let transport = transport(url);
        let request = BlobDownloadBatchRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            likely_small: false,
            blobs: vec![BlobDownloadSpec {
                sha256: hex_sha256(&PIECE.repeat(PIECES)),
                limit_bytes: 1024 * 1024,
                part: None,
            }],
        };
        (transport, request)
    }

    fn only(response: Result<BlobDownloadBatchResponse, RelayError>) -> Result<usize, RelayError> {
        let blob = response.unwrap().results.remove(0)?;
        Ok(blob.bytes.len())
    }

    #[test]
    fn a_file_that_keeps_arriving_outlasts_the_time_a_request_has() {
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let (transport, request) = slow_file(PIECES);
                let file = transport.download_file_cancellable(request, || false);
                assert_eq!(only(file), Ok(PIECE.len() * PIECES));
            });
            scope.spawn(|| {
                let (transport, request) = slow_file(PIECES);
                let blob = transport.download_blobs_cancellable(request, || false);
                assert_eq!(only(blob), Err(RelayError::Partitioned));
            });
        });
    }

    #[test]
    fn a_file_that_stops_arriving_fails_in_the_time_a_request_has() {
        let (transport, request) = slow_file(1);
        let started = Instant::now();
        let file = transport.download_file_cancellable(request, || false);
        assert_eq!(only(file), Err(RelayError::Partitioned));
        let took = started.elapsed();
        assert!(took >= TIMEOUT && took < TIMEOUT * 5, "{took:?}");
    }

    /// Far more than the sockets between the two sides hold.
    const UPLOAD: usize = 16 * 1024 * 1024;

    /// A transport, a file, and a server that takes `UPLOAD` in a little over
    /// two timeouts, but stops reading after `takes` bytes. It answers what it
    /// was sent whole.
    fn slow_server(takes: usize) -> (HttpRelayTransport, BlobUploadRequest) {
        let mut state = 1_u32;
        let bytes = std::iter::repeat_with(|| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 24) as u8
        });
        let bytes: Vec<u8> = bytes.take(UPLOAD).collect();
        let request = BlobUploadRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            sha256: hex_sha256(&bytes),
            bytes,
        };
        let sha256 = request.sha256.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                head.push(byte[0]);
            }
            let head = String::from_utf8(head).unwrap().to_lowercase();
            assert!(
                head.contains(&format!("content-length: {UPLOAD}\r\n")),
                "{head}"
            );
            assert!(!head.contains("transfer-encoding"), "{head}");
            let began = Instant::now();
            let mut taken = Vec::new();
            let mut piece = vec![0; 64 * 1024];
            while taken.len() < takes {
                let Ok(read @ 1..) = stream.read(&mut piece) else {
                    return;
                };
                taken.extend_from_slice(&piece[..read]);
                let due = TIMEOUT.mul_f64(2.2 * taken.len() as f64 / UPLOAD as f64);
                std::thread::sleep(due.saturating_sub(began.elapsed()));
            }
            if takes < UPLOAD {
                // Holds the connection open and takes nothing.
                std::thread::sleep(TIMEOUT * 6);
                return;
            }
            assert_eq!(hex_sha256(&taken), sha256);
            let body = r#"{"ok":true}"#;
            let answer = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(answer.as_bytes()).unwrap();
        });
        (transport(url), request)
    }

    #[test]
    fn a_file_that_keeps_moving_is_sent_past_the_time_a_request_has() {
        let (transport, request) = slow_server(UPLOAD);
        let started = Instant::now();
        let sent = transport.upload_files_cancellable(std::slice::from_ref(&request), || false);
        assert_eq!(sent, Ok(()));
        assert!(started.elapsed() > TIMEOUT * 2, "{:?}", started.elapsed());
    }

    #[test]
    fn an_upload_that_stops_moving_or_is_cancelled_fails_soon() {
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let (transport, request) = slow_server(UPLOAD / 8);
                let started = Instant::now();
                let sent =
                    transport.upload_files_cancellable(std::slice::from_ref(&request), || false);
                assert_eq!(sent, Err(RelayError::Partitioned));
                let took = started.elapsed();
                assert!(took >= TIMEOUT && took < TIMEOUT * 4, "{took:?}");
            });
            scope.spawn(|| {
                let (transport, request) = slow_server(UPLOAD);
                let started = Instant::now();
                let cancelled = || started.elapsed() > TIMEOUT / 3;
                let sent =
                    transport.upload_files_cancellable(std::slice::from_ref(&request), cancelled);
                assert_eq!(sent, Err(RelayError::Partitioned));
                assert!(started.elapsed() < TIMEOUT, "{:?}", started.elapsed());
            });
        });
    }

    /// Uploads files of one byte to a server that answers each after a while,
    /// but may refuse the fourth. Returns the most that waited for an answer
    /// together, and how many came.
    fn upload_many(files: usize, refused: bool) -> (Result<(), RelayError>, usize, usize) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let transport = transport(format!("http://{}", listener.local_addr().unwrap()));
        let counts = Arc::new(Mutex::new((0, 0, 0)));
        let seen = Arc::clone(&counts);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let (mut stream, counts) = (stream.unwrap(), Arc::clone(&counts));
                std::thread::spawn(move || {
                    let mut byte = [0];
                    loop {
                        let mut head = Vec::new();
                        while !head.ends_with(b"\r\n\r\n") {
                            let Ok(1) = stream.read(&mut byte) else {
                                return;
                            };
                            head.push(byte[0]);
                        }
                        // Each file is one byte.
                        stream.read_exact(&mut byte).unwrap();
                        {
                            let mut counts = counts.lock().unwrap();
                            counts.0 += 1;
                            counts.1 = counts.1.max(counts.0);
                            counts.2 += 1;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                        counts.lock().unwrap().0 -= 1;
                        let (status, body) = if refused && byte[0] == 3 {
                            ("503 Busy", r#"{"code":"server_busy"}"#)
                        } else {
                            ("200 OK", r#"{"ok":true}"#)
                        };
                        let answer = format!(
                            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        stream.write_all(answer.as_bytes()).unwrap();
                    }
                });
            }
        });
        let requests: Vec<_> = (0..files)
            .map(|file| BlobUploadRequest {
                workspace_id: "ws".into(),
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                sha256: hex_sha256(&[file as u8]),
                bytes: vec![file as u8],
            })
            .collect();
        let sent = transport.upload_files_cancellable(&requests, || false);
        let (_, most, came) = *seen.lock().unwrap();
        (sent, most, came)
    }

    #[test]
    fn many_files_are_sent_a_window_at_a_time_until_one_is_refused() {
        let window = dohc_engine_sync::SMALL_FILE_WINDOW;
        assert_eq!(upload_many(3 * window, false), (Ok(()), window, 3 * window));
        let (sent, most, came) = upload_many(3 * window, true);
        assert_eq!(sent, Err(RelayError::ServerBusy));
        assert!(most <= window && came < 3 * window, "{most} {came}");
    }
}
