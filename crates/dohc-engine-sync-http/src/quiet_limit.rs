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
        BlobDownloadBatchRequest, BlobDownloadBatchResponse, BlobDownloadSpec, RelayError,
    };
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::{Duration, Instant};

    /// Stands in for the 30 seconds a request has.
    const TIMEOUT: Duration = Duration::from_secs(3);
    /// Two fit in the timeout, and a third does not.
    const PIECE_EVERY: Duration = Duration::from_millis(1_200);
    const PIECES: usize = 4;
    const PIECE: &[u8] = &[7; 1024];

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
        let mut transport =
            HttpRelayTransport::new_insecure_loopback_for_tests(url, "token").unwrap();
        transport.agent = configured_agent(
            TIMEOUT,
            true,
            None,
            &transport.endpoint_key,
            &transport.relay_accepts_gzip_request,
        );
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
}
