//! Blocking HTTP implementation of the dependency-free relay transport seam.

#![forbid(unsafe_code)]

mod quiet_limit;
#[cfg(unix)]
mod unix_socket;

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use base64::Engine as _;
use dohc_engine_sync::{
    BlobDownloadBatchRequest, BlobDownloadBatchResponse, BlobDownloadResponse, BlobHaveRequest,
    BlobHaveResponse, BlobUploadRequest, ClaimRequest, ClaimResponse, EpochRequest, EpochResponse,
    FileParts, FileUploadRequest, FileUploadResponse, HostedPullRequest, HostedPullResponse,
    HostedScope, HostedScopeDocument, KeyEnvelopeDownloadRequest, KeyEnvelopeDownloadResponse,
    KeyEnvelopeRequest, KeyEnvelopeResponse, LogCoordinateRequest, LogCoordinateResponse,
    MAX_BLOB_DOWNLOAD_BATCH, MAX_INGEST_BLOB_BYTES, MAX_PAYLOAD_JSON_BYTES, MAX_PULL_OPS,
    MAX_SHARE_BLOB_BATCH, ObservedBytes, ProbeRequest, ProbeResponse, PullRequest, PullResponse,
    PushRequest, PushResponse, RelayError, RelayTransport, ReplicationEnvelope, SMALL_BLOB_BYTES,
    SeedClaimRequest, SeedClaimResult, ShareBlobRequest, ShareBlobUploadRequest,
    ShareCollectionWriteRequest, ShareCollectionWriteResponse, ShareLogPushRequest,
    ShareProposalChange, ShareProposalSubmitRequest, ShareProposalSubmitResponse,
    ShareReachSignatures, ShareReplicationEnvelope, ShareViewRequest, ShareViewResponse,
    SharedChannelRequest, SharedChannelResponse,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use ureq::http::{Response, Uri};
use ureq::unversioned::transport::{Connector as _, DefaultConnector};
use ureq::{Agent, Body};

const MAX_LOG_ROW_RESPONSE_OVERHEAD_BYTES: usize = 16 * 1024;
const MAX_LOG_PAGE_RESPONSE_OVERHEAD_BYTES: usize = 64 * 1024;
const MAX_JSON_RESPONSE_BYTES: u64 = (MAX_PULL_OPS
    * (MAX_PAYLOAD_JSON_BYTES + MAX_LOG_ROW_RESPONSE_OVERHEAD_BYTES)
    + MAX_LOG_PAGE_RESPONSE_OVERHEAD_BYTES) as u64;
const MAX_ERROR_RESPONSE_BYTES: u64 = 64 * 1024;
const MAX_KEY_ENVELOPE_ACK_BYTES: u64 = 64 * 1024;
/// Every engine request to the relay names the relay API version this build
/// speaks. Keep both equal to `packages/workspace-contracts/src/relayValues.ts`.
const RELAY_API_VERSION_HEADER: &str = "x-dohc-api-version";
const RELAY_API_VERSION: &str = "5";
/// Says that this engine reads a file over the ordinary limit in parts, and
/// marks an answer that lists them. The relay refuses a home that holds such a
/// file to an engine that doesn't send it.
const FILE_PARTS_HEADER: &str = "x-dohc-file-parts";
/// A list of the 64 parts a file can have takes about 5 KB.
const MAX_FILE_PARTS_LIST_BYTES: usize = 16 * 1024;
const CANCELLABLE_BODY_READ_POLL_INTERVAL: Duration = Duration::from_millis(25);
/// A canceled synchronous read may live until its transport timeout. Each
/// limit matches the runtime's concurrency for that kind of read and is
/// shared by every workspace in the process, so those readers stay bounded.
const MAX_CANCELLABLE_BODY_READ_WORKERS: usize = 4;
/// Files that take longer than a request may have readers of their own, so that
/// they keep none of the readers above from another workspace.
const MAX_FILE_READ_WORKERS: usize = 4;
/// A request that has moved no byte for this long fails. Any but a file's
/// also fails when it takes this long in all.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// The slowest link a file still crosses.
const SLOWEST_FILE_BYTES_A_SECOND: usize = 16 * 1024;
/// How many received shares may download over one link and still all finish.
const SHARES_ON_ONE_LINK: usize = 8;
/// Blobs that are likely small have their own readers. One that turns out larger
/// than `SMALL_BLOB_BYTES` waits for one of the readers above before it goes on,
/// so no more large bodies are read together.
const MAX_CANCELLABLE_SMALL_BODY_READ_WORKERS: usize = MAX_BLOB_DOWNLOAD_BATCH;
const MAX_CANCELLABLE_COORDINATE_READ_WORKERS: usize = 8;
/// The largest blob body a response may carry: the loosest ingest ceiling plus
/// the one byte that lets ingest observe an overage and refuse it by name.
const MAX_BLOB_BODY_BYTES: usize = MAX_INGEST_BLOB_BYTES + 1;
/// `ureq` refuses a body once a read reaches its limit, so the limit sits one
/// byte past the largest body this transport accepts.
const BLOB_BODY_READ_LIMIT_BYTES: usize = MAX_BLOB_BODY_BYTES + 1;
/// `ureq` keeps 3 idle connections to a host unless told otherwise, so a wider
/// batch would open a connection, and pay its TLS handshake, on every batch.
const MAX_IDLE_CONNECTIONS_PER_HOST: usize = MAX_SHARE_BLOB_BATCH;
/// A `share_blobs` call downloads together as many blobs as fit in this many
/// bytes, judged by the largest blob the call before it read. Downloads that
/// overlap share the link, so a wide call of large blobs can miss a deadline
/// that each blob alone would meet.
const MAX_SHARE_BLOB_BATCH_BYTES: usize = 1024 * 1024;
const REQUEST_GZIP_MIN_BYTES: usize = 1024;
const MAX_GZIP_CAPABILITY_ENTRIES: usize = 64;

type GzipCapabilityCache =
    std::sync::Mutex<std::collections::VecDeque<(String, std::sync::Arc<AtomicBool>)>>;

static RELAY_GZIP_CAPABILITY: std::sync::LazyLock<GzipCapabilityCache> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::VecDeque::new()));

fn normalize_http_endpoint_key(base_url: &str) -> String {
    let Ok(uri) = base_url.parse::<Uri>() else {
        return base_url.to_owned();
    };
    let scheme = uri.scheme_str().unwrap_or_default().to_ascii_lowercase();
    let authority = uri
        .authority()
        .map(|a| a.as_str().to_ascii_lowercase())
        .unwrap_or_default();
    let path = uri.path().trim_end_matches('/');
    format!("{scheme}://{authority}{path}")
}

fn touch_relay_gzip_flag(endpoint_key: &str, value: Option<bool>) -> std::sync::Arc<AtomicBool> {
    let mut entries = RELAY_GZIP_CAPABILITY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let flag = if let Some(pos) = entries.iter().position(|(key, _)| key == endpoint_key)
        && let Some((_, flag)) = entries.remove(pos)
    {
        flag
    } else {
        if entries.len() >= MAX_GZIP_CAPABILITY_ENTRIES {
            entries.pop_front();
        }
        std::sync::Arc::new(AtomicBool::new(value.unwrap_or(false)))
    };
    if let Some(value) = value {
        flag.store(value, Ordering::Relaxed);
    }
    entries.push_back((endpoint_key.to_owned(), std::sync::Arc::clone(&flag)));
    flag
}

fn record_relay_accepts_gzip(endpoint_key: &str, accepts_gzip: &AtomicBool, value: bool) {
    accepts_gzip.store(value, Ordering::Relaxed);
    touch_relay_gzip_flag(endpoint_key, Some(value));
}

/// Bounds decompressed response bytes after `ureq`'s `GzipDecoder`;
/// `ureq`'s own `.limit()` caps compressed wire bytes before decompression.
struct BoundedReader<R>(R, u64);

impl<R: std::io::Read> std::io::Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.1 == 0 {
            return Err(ureq::Error::BodyExceedsLimit(0).into_io());
        }
        let max = self.1.min(buf.len() as u64) as usize;
        let n = self.0.read(&mut buf[..max])?;
        self.1 -= n as u64;
        if self.1 == 0 {
            return Err(ureq::Error::BodyExceedsLimit(0).into_io());
        }
        Ok(n)
    }
}

fn wire_read_limit(limit: u64) -> u64 {
    limit.saturating_add(limit / 16).saturating_add(4096)
}

fn read_json_limited<T: DeserializeOwned>(body: &mut Body, limit: u64) -> Result<T, RelayError> {
    let reader = BoundedReader(
        body.with_config().limit(wire_read_limit(limit)).reader(),
        limit,
    );
    serde_json::from_reader(reader).map_err(|_| RelayError::InvalidResponse)
}

fn gzip_if_smaller(bytes: &[u8]) -> Option<Vec<u8>> {
    use std::io::Write as _;
    if bytes.len() < REQUEST_GZIP_MIN_BYTES {
        return None;
    }
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(5));
    encoder.write_all(bytes).ok()?;
    let compressed = encoder.finish().ok()?;
    (compressed.len() < bytes.len()).then_some(compressed)
}

fn is_already_compressed_blob(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG")
        || bytes.starts_with(b"\xFF\xD8\xFF")
        || bytes.starts_with(b"GIF8")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()))
        || bytes.starts_with(b"\x1F\x8B")
        || bytes.starts_with(b"\x28\xB5\x2F\xFD")
        || bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"%PDF")
        || bytes.starts_with(b"wOF")
        || bytes.get(4..8) == Some(b"ftyp".as_slice())
        || bytes.starts_with(b"OggS")
        || bytes.starts_with(b"fLaC")
}

fn response_accepts_gzip(headers: &ureq::http::HeaderMap) -> bool {
    headers
        .get_all("accept-encoding")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|item| {
            let mut parts = item.split(';');
            parts
                .next()
                .is_some_and(|c| c.trim().eq_ignore_ascii_case("gzip"))
                && !parts.any(|p| {
                    p.split_once('=').is_some_and(|(k, v)| {
                        k.trim().eq_ignore_ascii_case("q")
                            && !v.trim().parse::<f32>().is_ok_and(|q| q > 0.0 && q <= 1.0)
                    })
                })
        })
}

/// A blob body that overruns the read limit broke the ingest ceiling, so the
/// caller gets the ceiling by name. The transport stops reading at its bound
/// and never learns the full size, so it reports the floor it proved.
fn blob_body_overflow() -> RelayError {
    RelayError::BlobTooLarge {
        constraint: "MAX_INGEST_BLOB_BYTES",
        limit_bytes: MAX_INGEST_BLOB_BYTES,
        observed: ObservedBytes::AtLeast(BLOB_BODY_READ_LIMIT_BYTES),
    }
}

fn cancelled_relay_request() -> RelayError {
    RelayError::Local("relay-io-cancelled".to_owned())
}

fn map_body_read_error(error: std::io::Error, overflow: &RelayError) -> RelayError {
    // `ureq` wraps body-reader errors in `io::Error`; converting back recovers
    // the typed limit variant used by the caller.
    match ureq::Error::from(error) {
        ureq::Error::BodyExceedsLimit(_) => overflow.clone(),
        ureq::Error::Timeout(_) => RelayError::Partitioned,
        _ => RelayError::InvalidResponse,
    }
}

type ReadWorkerBudget = (std::sync::Mutex<usize>, std::sync::Condvar);

static CANCELLABLE_BODY_READ_WORKERS: std::sync::LazyLock<ReadWorkerBudget> =
    std::sync::LazyLock::new(|| (std::sync::Mutex::new(0), std::sync::Condvar::new()));
static FILE_READ_WORKERS: std::sync::LazyLock<ReadWorkerBudget> =
    std::sync::LazyLock::new(|| (std::sync::Mutex::new(0), std::sync::Condvar::new()));
static CANCELLABLE_SMALL_BODY_READ_WORKERS: std::sync::LazyLock<ReadWorkerBudget> =
    std::sync::LazyLock::new(|| (std::sync::Mutex::new(0), std::sync::Condvar::new()));
static CANCELLABLE_COORDINATE_READ_WORKERS: std::sync::LazyLock<ReadWorkerBudget> =
    std::sync::LazyLock::new(|| (std::sync::Mutex::new(0), std::sync::Condvar::new()));

struct ReadWorkerPermit {
    workers: &'static ReadWorkerBudget,
}

impl Drop for ReadWorkerPermit {
    fn drop(&mut self) {
        let (active, available) = self.workers;
        let mut active = active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *active = active.saturating_sub(1);
        available.notify_one();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BodyReader {
    Small,
    Full,
    /// For a file that may take longer than a request.
    File,
}

fn acquire_body_read_worker<C>(
    reader: BodyReader,
    cancelled: &C,
) -> Result<ReadWorkerPermit, RelayError>
where
    C: Fn() -> bool + ?Sized,
{
    let (workers, limit) = match reader {
        BodyReader::Small => (
            &CANCELLABLE_SMALL_BODY_READ_WORKERS,
            MAX_CANCELLABLE_SMALL_BODY_READ_WORKERS,
        ),
        BodyReader::Full => (
            &CANCELLABLE_BODY_READ_WORKERS,
            MAX_CANCELLABLE_BODY_READ_WORKERS,
        ),
        BodyReader::File => (&FILE_READ_WORKERS, MAX_FILE_READ_WORKERS),
    };
    acquire_read_worker(workers, limit, cancelled)
}

fn acquire_read_worker<C>(
    workers: &'static ReadWorkerBudget,
    limit: usize,
    cancelled: &C,
) -> Result<ReadWorkerPermit, RelayError>
where
    C: Fn() -> bool + ?Sized,
{
    let (active, available) = workers;
    let mut active = active.lock().map_err(|_| RelayError::InvalidResponse)?;
    loop {
        if cancelled() {
            return Err(cancelled_relay_request());
        }
        if *active < limit {
            *active += 1;
            return Ok(ReadWorkerPermit { workers });
        }
        (active, _) = available
            .wait_timeout(active, CANCELLABLE_BODY_READ_POLL_INTERVAL)
            .map_err(|_| RelayError::InvalidResponse)?;
    }
}

enum BodyReadWorkerMessage {
    Progress,
    /// A body read as likely small is larger, and waits for a full reader.
    Larger,
    Finished(Result<Vec<u8>, RelayError>),
}

pub struct HttpRelayTransport {
    base_url: String,
    endpoint_key: String,
    token: String,
    agent: Agent,
    /// Serves a hosted replica through the session host's scoped feed.
    hosted: bool,
    next_share_blobs_width: AtomicUsize,
    relay_accepts_gzip_request: std::sync::Arc<AtomicBool>,
    /// The typed updates that came with the last log page, by digest. A download
    /// takes them from here, and they are checked and stored like any other.
    page_updates: std::sync::Mutex<Option<PageUpdates>>,
}

struct PageUpdates {
    workspace_id: String,
    replication_epoch: String,
    stream_identity: String,
    blobs: HashMap<String, Vec<u8>>,
}

impl std::fmt::Debug for HttpRelayTransport {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HttpRelayTransport")
            .field("base_url", &self.base_url)
            .field("token", &"[redacted]")
            .field("hosted", &self.hosted)
            .finish_non_exhaustive()
    }
}

impl HttpRelayTransport {
    /// Local replica feed, with no TCP connector, proxy, TLS, or redirects.
    pub fn new_unix_socket(
        socket_path: &std::path::Path,
        token: impl Into<String>,
    ) -> Result<Self, RelayError> {
        let token = token.into();
        if !socket_path.is_absolute() || token.is_empty() {
            return Err(RelayError::InvalidResponse);
        }
        #[cfg(unix)]
        {
            let endpoint_key = format!("unix:{}", socket_path.to_string_lossy());
            let relay_accepts_gzip_request = touch_relay_gzip_flag(&endpoint_key, None);
            let config = Agent::config_builder()
                .timeout_global(Some(REQUEST_TIMEOUT))
                .http_status_as_error(false)
                .https_only(false)
                .max_redirects(0)
                .proxy(None)
                .middleware(relay_middleware(&endpoint_key, &relay_accepts_gzip_request))
                .build();
            Ok(Self {
                base_url: "http://127.0.0.1".into(),
                endpoint_key,
                token,
                hosted: false,
                next_share_blobs_width: AtomicUsize::new(1),
                relay_accepts_gzip_request,
                page_updates: std::sync::Mutex::default(),
                agent: Agent::with_parts(
                    config,
                    unix_socket::UnixConnector(socket_path.into())
                        .chain(quiet_limit::QuietLimit(REQUEST_TIMEOUT)),
                    unix_socket::UnixResolver,
                ),
            })
        }
        #[cfg(not(unix))]
        {
            Err(RelayError::Local("relay-unix-socket-unavailable".into()))
        }
    }

    pub fn new(base_url: impl Into<String>, token: impl Into<String>) -> Result<Self, RelayError> {
        Self::build(base_url, token, false)
    }

    /// Explicit debug-profile opt-in for authenticated loopback HTTP.
    ///
    /// `debug_assertions` is a build-profile setting, not a security boundary.
    /// Callers exposing this through runtime configuration must independently
    /// restrict it to local development and test workflows.
    #[cfg(debug_assertions)]
    pub fn new_insecure_loopback_for_tests(
        base_url: impl Into<String>,
        token: impl Into<String>,
    ) -> Result<Self, RelayError> {
        Self::build(base_url, token, true)
    }

    /// Explicit debug-profile opt-in for HTTPS to an IP-literal loopback relay
    /// whose certificate chains to `ca_pem`, one test CA certificate.
    ///
    /// The agent trusts only that CA, not the WebPKI roots, and still verifies
    /// signatures and the address, requires HTTPS, and refuses redirects.
    /// `debug_assertions` is not a security boundary: callers must select this
    /// only on an explicit runtime test opt-in.
    #[cfg(debug_assertions)]
    pub fn new_with_test_ca_for_tests(
        base_url: impl Into<String>,
        token: impl Into<String>,
        ca_pem: &[u8],
    ) -> Result<Self, RelayError> {
        let mut transport = Self::build(base_url, token, false)?;
        if !names_ip_loopback(&transport.base_url) {
            return Err(RelayError::InvalidResponse);
        }
        let mut items = ureq::tls::parse_pem(ca_pem);
        let (Some(Ok(ureq::tls::PemItem::Certificate(ca))), None) = (items.next(), items.next())
        else {
            return Err(RelayError::InvalidResponse);
        };
        let tls_config = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::Rustls)
            .root_certs(ureq::tls::RootCerts::new_with_certs(&[ca]))
            .build();
        transport.agent = configured_agent(
            REQUEST_TIMEOUT,
            false,
            Some(tls_config),
            &transport.endpoint_key,
            &transport.relay_accepts_gzip_request,
        );
        Ok(transport)
    }

    fn build(
        base_url: impl Into<String>,
        token: impl Into<String>,
        allow_insecure_loopback: bool,
    ) -> Result<Self, RelayError> {
        let base_url = base_url.into().trim_end_matches('/').to_owned();
        let token = token.into();
        if token.is_empty() {
            return Err(RelayError::InvalidResponse);
        }
        if !base_url_is_allowed(&base_url, allow_insecure_loopback) {
            // An https address refused for its query or fragment is malformed,
            // not a scheme the engine refuses.
            let https = base_url
                .get(..8)
                .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"));
            return Err(if https {
                RelayError::InvalidResponse
            } else {
                RelayError::HttpsRequired
            });
        }
        let endpoint_key = normalize_http_endpoint_key(&base_url);
        let relay_accepts_gzip_request = touch_relay_gzip_flag(&endpoint_key, None);
        Ok(Self {
            base_url,
            token,
            agent: configured_agent(
                REQUEST_TIMEOUT,
                allow_insecure_loopback,
                None,
                &endpoint_key,
                &relay_accepts_gzip_request,
            ),
            endpoint_key,
            hosted: false,
            next_share_blobs_width: AtomicUsize::new(1),
            relay_accepts_gzip_request,
            page_updates: std::sync::Mutex::default(),
        })
    }

    /// This transport for a hosted replica. Its log, blob and coordinate
    /// requests go to the session host's scoped feed, under `/hosted/`.
    #[must_use]
    pub fn hosted(mut self) -> Self {
        self.hosted = true;
        self
    }

    /// The route prefix of the feed this transport's replica reads and writes.
    fn feed(&self) -> &'static str {
        if self.hosted { "/hosted" } else { "" }
    }

    /// Look up a coordinate while cooperatively observing request cancellation.
    pub fn lookup_log_coordinate_cancellable<C>(
        &self,
        req: LogCoordinateRequest,
        cancelled: C,
    ) -> Result<LogCoordinateResponse, RelayError>
    where
        C: Fn() -> bool,
    {
        self.lookup_log_coordinate_with_cancellation(req, Some(&cancelled))
    }

    fn lookup_log_coordinate_with_cancellation(
        &self,
        req: LogCoordinateRequest,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<LogCoordinateResponse, RelayError> {
        if req.origin_seq < 0 || req.origin_seq > dohc_engine_sync::MAX_WIRE_INTEGER {
            return Err(RelayError::InvalidResponse);
        }
        let suffix = format!(
            "{}/log/{}/{}",
            self.feed(),
            encode_segment(&req.origin_id),
            req.origin_seq
        );
        let url = self.workspace_url(
            &req.workspace_id,
            &suffix,
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        let request = self
            .agent
            .get(&url)
            .header("authorization", &self.authorization());
        let wire: WireLogCoordinateResponse = match cancelled {
            Some(cancelled) => {
                self.json_cancellable(move || request.call(), RequestContext::Workspace, cancelled)?
            }
            None => self.json(request.call(), RequestContext::Workspace)?,
        };
        let (mut op, below_epoch_floor) = match wire {
            WireLogCoordinateResponse::Absent => return Ok(LogCoordinateResponse::Absent),
            WireLogCoordinateResponse::Present { op } => (op, false),
            WireLogCoordinateResponse::PresentBelowEpochFloor { op } => (op, true),
        };
        let workspace_id = op.workspace_id.take().ok_or(RelayError::InvalidResponse)?;
        if workspace_id != req.workspace_id
            || op.origin_id != req.origin_id
            || op.origin_seq != req.origin_seq
        {
            return Err(RelayError::InvalidResponse);
        }
        let envelope = op.into_workspace_envelope(workspace_id);
        if envelope
            .relay_seq
            .is_none_or(|relay_seq| !(0..=dohc_engine_sync::MAX_WIRE_INTEGER).contains(&relay_seq))
        {
            return Err(RelayError::InvalidResponse);
        }
        Ok(if below_epoch_floor {
            LogCoordinateResponse::PresentBelowEpochFloor(envelope)
        } else {
            LogCoordinateResponse::Present(envelope)
        })
    }

    /// Download blobs while cooperatively observing request cancellation.
    pub fn download_blobs_cancellable<C>(
        &self,
        req: BlobDownloadBatchRequest,
        cancelled: C,
    ) -> Result<BlobDownloadBatchResponse, RelayError>
    where
        C: Fn() -> bool,
    {
        let reader = if req.likely_small {
            BodyReader::Small
        } else {
            BodyReader::Full
        };
        self.download_blobs_with(req, reader, cancelled)
    }

    /// [`Self::download_blobs_cancellable`], with time that grows with the size
    /// a blob may have. It fails sooner once nothing arrives any more.
    pub fn download_file_cancellable<C>(
        &self,
        req: BlobDownloadBatchRequest,
        cancelled: C,
    ) -> Result<BlobDownloadBatchResponse, RelayError>
    where
        C: Fn() -> bool,
    {
        self.download_blobs_with(req, BodyReader::File, cancelled)
    }

    fn download_blobs_with<C>(
        &self,
        req: BlobDownloadBatchRequest,
        reader: BodyReader,
        cancelled: C,
    ) -> Result<BlobDownloadBatchResponse, RelayError>
    where
        C: Fn() -> bool,
    {
        if req.blobs.is_empty() || req.blobs.len() > MAX_BLOB_DOWNLOAD_BATCH {
            return Err(RelayError::InvalidResponse);
        }
        if cancelled() {
            return Err(cancelled_relay_request());
        }

        let mut results = Vec::with_capacity(req.blobs.len());
        for blob in req.blobs {
            if cancelled() {
                return Err(cancelled_relay_request());
            }
            let result = (|| {
                if blob.limit_bytes > MAX_INGEST_BLOB_BYTES {
                    return Err(RelayError::InvalidResponse);
                }
                let read_limit_bytes = blob
                    .limit_bytes
                    .checked_add(1)
                    .ok_or(RelayError::InvalidResponse)?;
                let too_large = || RelayError::BlobTooLarge {
                    constraint: "MAX_INGEST_BLOB_BYTES",
                    limit_bytes: blob.limit_bytes,
                    observed: ObservedBytes::AtLeast(read_limit_bytes),
                };
                if !self.hosted
                    && blob.part.is_none()
                    && let Some(page) = self.page_updates().as_ref()
                    && page.workspace_id == req.workspace_id
                    && page.replication_epoch == req.replication_epoch
                    && page.stream_identity == req.stream_identity
                    && let Some(bytes) = page.blobs.get(&blob.sha256)
                {
                    if bytes.len() > blob.limit_bytes {
                        return Err(too_large());
                    }
                    return Ok(BlobDownloadResponse {
                        bytes: bytes.clone(),
                        parts: None,
                    });
                }
                let url = self.workspace_url(
                    &req.workspace_id,
                    &format!("{}/blobs/{}", self.feed(), encode_segment(&blob.sha256)),
                    &req.replication_epoch,
                    &req.stream_identity,
                    blob.part.map(|part| ("part", part.to_string())).as_slice(),
                )?;
                if cancelled() {
                    return Err(cancelled_relay_request());
                }
                let mut request = self
                    .agent
                    .get(&url)
                    .header("authorization", &self.authorization());
                if reader == BodyReader::File {
                    let limit = file_limit(blob.limit_bytes);
                    request = request.config().timeout_global(Some(limit)).build();
                }
                // A cancelled synchronous ureq read can remain blocked until
                // its transport timeout, so header and body reads share the
                // same bounded worker budget.
                let permit = acquire_body_read_worker(reader, &cancelled)?;
                let (response_tx, response_rx) = std::sync::mpsc::channel();
                let worker = std::thread::Builder::new()
                    .name("dohc-relay-header-read".to_owned())
                    .spawn(move || {
                        let _permit = permit;
                        let _ = response_tx.send(request.call());
                    })
                    .map_err(|_| RelayError::InvalidResponse)?;
                let response = loop {
                    match response_rx.recv_timeout(CANCELLABLE_BODY_READ_POLL_INTERVAL) {
                        Ok(response) => {
                            worker.join().map_err(|_| RelayError::InvalidResponse)?;
                            break response;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                            worker.join().map_err(|_| RelayError::InvalidResponse)?;
                            return Err(RelayError::InvalidResponse);
                        }
                    }
                    if cancelled() {
                        return Err(cancelled_relay_request());
                    }
                };
                if cancelled() {
                    return Err(cancelled_relay_request());
                }
                let lists_parts = blob.part.is_none()
                    && response.as_ref().is_ok_and(|response| {
                        response.status().is_success()
                            && response
                                .headers()
                                .get(FILE_PARTS_HEADER)
                                .is_some_and(|value| value == "1")
                    });
                let (read_limit_bytes, overflow) = if lists_parts {
                    (MAX_FILE_PARTS_LIST_BYTES, RelayError::InvalidResponse)
                } else {
                    (read_limit_bytes, too_large())
                };
                let (bytes, _) = self.bytes_cancellable(
                    response,
                    RequestContext::Blob,
                    read_limit_bytes,
                    overflow,
                    reader,
                    &cancelled,
                )?;
                if lists_parts {
                    let WireFileParts {
                        byte_length,
                        part_sha256s,
                    } = serde_json::from_slice(&bytes).map_err(|_| RelayError::InvalidResponse)?;
                    return Ok(BlobDownloadResponse {
                        bytes: Vec::new(),
                        parts: Some(FileParts {
                            byte_length,
                            part_sha256s,
                        }),
                    });
                }
                Ok(BlobDownloadResponse { bytes, parts: None })
            })();
            if cancelled() {
                return Err(cancelled_relay_request());
            }
            results.push(result);
        }
        Ok(BlobDownloadBatchResponse { results })
    }

    fn page_updates(&self) -> std::sync::MutexGuard<'_, Option<PageUpdates>> {
        self.page_updates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn authorization(&self) -> String {
        format!("Bearer {}", self.token)
    }

    /// The URL of a relay route. A hosted transport reaches only the session
    /// host's scoped feed, `/sync/:ws/hosted/`, and no other transport does.
    fn url(&self, path: &str) -> Result<String, RelayError> {
        let hosted_route = path
            .strip_prefix("/sync/")
            .and_then(|route| route.split_once('/'))
            .is_some_and(|(workspace, route)| {
                workspace != "shares" && route.starts_with("hosted/")
            });
        if hosted_route != self.hosted {
            return Err(if self.hosted {
                dohc_engine_sync::hosted_feed_only()
            } else {
                dohc_engine_sync::no_hosted_feed()
            });
        }
        Ok(format!("{}{}", self.base_url, path))
    }

    fn workspace_path(&self, workspace_id: &str, suffix: &str) -> String {
        format!("/sync/{}{}", encode_segment(workspace_id), suffix)
    }

    fn workspace_url(
        &self,
        workspace_id: &str,
        suffix: &str,
        replication_epoch: &str,
        stream_identity: &str,
        extra_query: &[(&str, String)],
    ) -> Result<String, RelayError> {
        let mut query = vec![
            (
                "replicationEpoch",
                encode_query_component(replication_epoch),
            ),
            ("streamIdentity", encode_query_component(stream_identity)),
        ];
        query.extend(
            extra_query
                .iter()
                .map(|(key, value)| (*key, encode_query_component(value))),
        );
        let encoded = query
            .into_iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join("&");
        self.url(&format!(
            "{}?{}",
            self.workspace_path(workspace_id, suffix),
            encoded
        ))
    }

    fn share_url(
        &self,
        share_id: &str,
        suffix: &str,
        query: &[(&str, String)],
    ) -> Result<String, RelayError> {
        let mut path = format!("/sync/shares/{}{}", encode_segment(share_id), suffix);
        if !query.is_empty() {
            path.push('?');
            path.push_str(
                &query
                    .iter()
                    .map(|(key, value)| format!("{key}={}", encode_query_component(value)))
                    .collect::<Vec<_>>()
                    .join("&"),
            );
        }
        self.url(&path)
    }

    fn send_maybe_gzip(
        &self,
        build_request: impl Fn() -> ureq::RequestBuilder<ureq::typestate::WithBody>,
        content_type: &str,
        bytes: &[u8],
        compress: bool,
        send: impl Fn(
            ureq::RequestBuilder<ureq::typestate::WithBody>,
            &[u8],
        ) -> Result<Response<Body>, ureq::Error>,
    ) -> Result<Response<Body>, ureq::Error> {
        let auth = self.authorization();
        if compress
            && self.relay_accepts_gzip_request.load(Ordering::Relaxed)
            && let Some(gzipped) = gzip_if_smaller(bytes)
        {
            let request = build_request()
                .header("authorization", &auth)
                .header("content-type", content_type)
                .header("content-encoding", "gzip");
            let response = send(request, &gzipped)?;
            let status = response.status().as_u16();
            let unsupported_encoding =
                status == 415 || (status == 400 && !response_accepts_gzip(response.headers()));
            if !unsupported_encoding {
                return Ok(response);
            }
            record_relay_accepts_gzip(&self.endpoint_key, &self.relay_accepts_gzip_request, false);
        }
        let request = build_request()
            .header("authorization", &auth)
            .header("content-type", content_type);
        send(request, bytes)
    }

    fn post_json<B: Serialize>(&self, url: &str, body: &B) -> Result<Response<Body>, ureq::Error> {
        let raw = serde_json::to_vec(body).map_err(ureq::Error::Json)?;
        self.send_maybe_gzip(
            || self.agent.post(url),
            "application/json",
            &raw,
            true,
            |request, bytes| request.send(bytes),
        )
    }

    /// Sends a few files at once, for as long as they take over a slow link
    /// while their bytes keep moving, and until `cancelled`.
    pub fn upload_files_cancellable(
        &self,
        files: &[BlobUploadRequest],
        cancelled: impl Fn() -> bool + Sync,
    ) -> Result<(), RelayError> {
        if files.is_empty() || files.len() > dohc_engine_sync::MAX_BLOB_UPLOAD_BATCH {
            return Err(RelayError::InvalidResponse);
        }
        // They share one link.
        let limit = file_limit(files.iter().map(|file| file.bytes.len()).sum());
        if let [file] = files {
            return self.put_file(file, limit, &cancelled);
        }
        let cancelled = &cancelled;
        std::thread::scope(|scope| {
            let jobs = files
                .iter()
                .map(|file| scope.spawn(move || self.put_file(file, limit, cancelled)))
                .collect::<Vec<_>>();
            // Join every owned PUT before returning an error or allowing append.
            let results = jobs
                .into_iter()
                .map(|job| job.join().unwrap_or(Err(RelayError::InvalidResponse)))
                .collect::<Vec<_>>();
            results.into_iter().collect()
        })
    }

    /// Downloads the first of `requests` at once, for as long as they take over a
    /// slow link while their bytes keep moving, and until `cancelled`.
    pub fn share_files_cancellable(
        &self,
        mut requests: Vec<ShareBlobRequest>,
        cancelled: impl Fn() -> bool + Sync,
    ) -> Result<Vec<Result<BlobDownloadResponse, RelayError>>, RelayError> {
        if requests.is_empty() || requests.len() > MAX_SHARE_BLOB_BATCH {
            return Err(RelayError::InvalidResponse);
        }
        requests.truncate(self.next_share_blobs_width.swap(1, Ordering::Relaxed));
        // Every share may be downloading as many as this over the same link.
        let limit = file_limit(SHARES_ON_ONE_LINK * MAX_SHARE_BLOB_BATCH * MAX_INGEST_BLOB_BYTES);
        let blobs = if requests.len() == 1 {
            vec![self.get_share_file(&requests[0], limit, &cancelled)]
        } else {
            let cancelled = &cancelled;
            std::thread::scope(|scope| {
                let downloads = requests
                    .iter()
                    .map(|request| {
                        scope.spawn(move || self.get_share_file(request, limit, cancelled))
                    })
                    .collect::<Vec<_>>();
                downloads
                    .into_iter()
                    .map(|download| download.join().unwrap_or(Err(RelayError::InvalidResponse)))
                    .collect()
            })
        };
        if let Some(largest) = blobs
            .iter()
            .filter_map(|blob| blob.as_ref().ok())
            .map(|blob| blob.bytes.len())
            .max()
        {
            self.next_share_blobs_width.store(
                (MAX_SHARE_BLOB_BATCH_BYTES / largest.max(1)).clamp(1, MAX_SHARE_BLOB_BATCH),
                Ordering::Relaxed,
            );
        }
        Ok(blobs)
    }

    fn get_share_file(
        &self,
        req: &ShareBlobRequest,
        limit: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<BlobDownloadResponse, RelayError> {
        if cancelled() {
            return Err(cancelled_relay_request());
        }
        let url = self.share_url(
            &req.share_id,
            &format!("/blobs/{}", encode_segment(&req.sha256)),
            &[],
        )?;
        let request = self
            .agent
            .get(&url)
            .header("authorization", &self.authorization());
        let request = request.config().timeout_global(Some(limit)).build();
        let (bytes, _) = self.bytes_with_cancellation(
            request.call(),
            RequestContext::Share,
            BLOB_BODY_READ_LIMIT_BYTES,
            blob_body_overflow(),
            None,
            Some(cancelled),
        )?;
        Ok(BlobDownloadResponse { bytes, parts: None })
    }

    fn put_file(
        &self,
        req: &BlobUploadRequest,
        limit: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(), RelayError> {
        let url = self.workspace_url(
            &req.workspace_id,
            &format!("{}/blobs/{}", self.feed(), encode_segment(&req.sha256)),
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        self.put_blob(&url, &req.bytes, RequestContext::Blob, limit, cancelled)
    }

    fn put_blob(
        &self,
        url: &str,
        bytes: &[u8],
        context: RequestContext,
        limit: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(), RelayError> {
        let response = self.send_maybe_gzip(
            || {
                let request = self.agent.put(url);
                request.config().timeout_global(Some(limit)).build()
            },
            "application/octet-stream",
            bytes,
            !is_already_compressed_blob(bytes),
            |request, bytes| {
                request
                    .header("content-length", bytes.len())
                    .send(ureq::SendBody::from_reader(&mut UntilCancelled {
                        bytes,
                        cancelled,
                    }))
            },
        );
        let _: WireOk = self.json(response, context)?;
        Ok(())
    }

    fn json<T: DeserializeOwned>(
        &self,
        response: Result<Response<Body>, ureq::Error>,
        context: RequestContext,
    ) -> Result<T, RelayError> {
        decode_json_response(response, context)
    }

    fn json_cancellable<T, C, F>(
        &self,
        request: F,
        context: RequestContext,
        cancelled: &C,
    ) -> Result<T, RelayError>
    where
        T: DeserializeOwned + Send + 'static,
        C: Fn() -> bool + ?Sized,
        F: FnOnce() -> Result<Response<Body>, ureq::Error> + Send + 'static,
    {
        let permit = acquire_read_worker(
            &CANCELLABLE_COORDINATE_READ_WORKERS,
            MAX_CANCELLABLE_COORDINATE_READ_WORKERS,
            cancelled,
        )?;
        let (response_tx, response_rx) = std::sync::mpsc::channel();
        let worker = std::thread::Builder::new()
            .name("dohc-relay-json-read".to_owned())
            .spawn(move || {
                let _permit = permit;
                let _ = response_tx.send(decode_json_response(request(), context));
            })
            .map_err(|_| RelayError::InvalidResponse)?;
        loop {
            if cancelled() {
                return Err(cancelled_relay_request());
            }
            match response_rx.recv_timeout(CANCELLABLE_BODY_READ_POLL_INTERVAL) {
                Ok(result) => {
                    worker.join().map_err(|_| RelayError::InvalidResponse)?;
                    return if cancelled() {
                        Err(cancelled_relay_request())
                    } else {
                        result
                    };
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    worker.join().map_err(|_| RelayError::InvalidResponse)?;
                    return Err(RelayError::InvalidResponse);
                }
            }
        }
    }

    fn bytes(
        &self,
        response: Result<Response<Body>, ureq::Error>,
        context: RequestContext,
        read_limit_bytes: usize,
        overflow: RelayError,
    ) -> Result<(Vec<u8>, Option<String>), RelayError> {
        self.bytes_with_cancellation(response, context, read_limit_bytes, overflow, None, None)
    }

    fn bytes_cancellable<C>(
        &self,
        response: Result<Response<Body>, ureq::Error>,
        context: RequestContext,
        read_limit_bytes: usize,
        overflow: RelayError,
        body_reader: BodyReader,
        cancelled: &C,
    ) -> Result<(Vec<u8>, Option<String>), RelayError>
    where
        C: Fn() -> bool,
    {
        self.bytes_with_cancellation(
            response,
            context,
            read_limit_bytes,
            overflow,
            Some(body_reader),
            Some(cancelled),
        )
    }

    fn bytes_with_cancellation(
        &self,
        response: Result<Response<Body>, ureq::Error>,
        context: RequestContext,
        read_limit_bytes: usize,
        overflow: RelayError,
        body_reader: Option<BodyReader>,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<(Vec<u8>, Option<String>), RelayError> {
        let response = response.map_err(map_transport_error)?;
        if cancelled.is_some_and(|cancelled| cancelled()) {
            return Err(cancelled_relay_request());
        }
        if !response.status().is_success() {
            let status = response.status().as_u16();
            if status == 401 {
                return Err(RelayError::Unauthorized);
            }
            let body = read_response_body(
                response,
                MAX_ERROR_RESPONSE_BYTES,
                RelayError::InvalidResponse,
                body_reader,
                cancelled,
            );
            if cancelled.is_some_and(|cancelled| cancelled()) {
                return Err(cancelled_relay_request());
            }
            let code = match body {
                Ok(bytes) => serde_json::from_slice::<ErrorBody>(&bytes)
                    .ok()
                    .and_then(|body| body.code),
                Err(error) if error == cancelled_relay_request() => return Err(error),
                Err(_) => None,
            };
            return Err(classify_http_error(status, code.as_deref(), context));
        }
        let etag = response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .and_then(parse_etag);
        read_response_body(
            response,
            read_limit_bytes as u64,
            overflow,
            body_reader,
            cancelled,
        )
        .map(|bytes| (bytes, etag))
    }
}

/// Without a `body_reader` this thread reads, and hears that it is cancelled
/// only between two reads.
fn read_response_body(
    response: Response<Body>,
    read_limit_bytes: u64,
    overflow: RelayError,
    body_reader: Option<BodyReader>,
    cancelled: Option<&dyn Fn() -> bool>,
) -> Result<Vec<u8>, RelayError> {
    let mut reader = BoundedReader(
        response
            .into_body()
            .into_with_config()
            .limit(wire_read_limit(read_limit_bytes))
            .reader(),
        read_limit_bytes,
    );
    let (Some(body_reader), Some(cancelled)) = (body_reader, cancelled) else {
        let mut bytes = Vec::new();
        let mut chunk = [0_u8; 64 * 1024];
        loop {
            if cancelled.is_some_and(|cancelled| cancelled()) {
                return Err(cancelled_relay_request());
            }
            let read = std::io::Read::read(&mut reader, &mut chunk)
                .map_err(|error| map_body_read_error(error, &overflow))?;
            if read == 0 {
                return Ok(bytes);
            }
            bytes.extend_from_slice(&chunk[..read]);
        }
    };

    let mut permit = acquire_body_read_worker(body_reader, cancelled)?;
    let (message_tx, message_rx) = std::sync::mpsc::channel();
    let (full_reader_tx, full_reader_rx) = std::sync::mpsc::channel();
    let worker = std::thread::Builder::new()
        .name("dohc-relay-body-read".to_owned())
        .spawn(move || {
            let mut small = body_reader == BodyReader::Small;
            let mut bytes = Vec::new();
            let mut chunk = [0_u8; 64 * 1024];
            loop {
                if small && bytes.len() > SMALL_BLOB_BYTES {
                    // The caller drops its end when the read is cancelled.
                    if message_tx.send(BodyReadWorkerMessage::Larger).is_err() {
                        return;
                    }
                    let Ok(full_reader) = full_reader_rx.recv() else {
                        return;
                    };
                    drop(std::mem::replace(&mut permit, full_reader));
                    small = false;
                }
                let most = if small { SMALL_BLOB_BYTES } else { chunk.len() };
                let read = std::io::Read::read(&mut reader, &mut chunk[..most])
                    .map_err(|error| map_body_read_error(error, &overflow));
                match read {
                    Ok(0) => {
                        let _ = message_tx.send(BodyReadWorkerMessage::Finished(Ok(bytes)));
                        return;
                    }
                    Ok(read) => {
                        bytes.extend_from_slice(&chunk[..read]);
                        if message_tx.send(BodyReadWorkerMessage::Progress).is_err() {
                            return;
                        }
                    }
                    Err(error) => {
                        let _ = message_tx.send(BodyReadWorkerMessage::Finished(Err(error)));
                        return;
                    }
                }
            }
        })
        .map_err(|_| RelayError::InvalidResponse)?;

    loop {
        match message_rx.recv_timeout(CANCELLABLE_BODY_READ_POLL_INTERVAL) {
            Ok(BodyReadWorkerMessage::Progress) => {
                #[cfg(test)]
                tests::signal_body_read_progress();
            }
            Ok(BodyReadWorkerMessage::Larger) => {
                let _ = full_reader_tx.send(acquire_body_read_worker(BodyReader::Full, cancelled)?);
            }
            Ok(BodyReadWorkerMessage::Finished(result)) => {
                worker.join().map_err(|_| RelayError::InvalidResponse)?;
                return if cancelled() {
                    Err(cancelled_relay_request())
                } else {
                    result
                };
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                worker.join().map_err(|_| RelayError::InvalidResponse)?;
                return Err(RelayError::InvalidResponse);
            }
        }
        if cancelled() {
            return Err(cancelled_relay_request());
        }
    }
}

fn decode_json_response<T: DeserializeOwned>(
    response: Result<Response<Body>, ureq::Error>,
    context: RequestContext,
) -> Result<T, RelayError> {
    let mut response = response.map_err(map_transport_error)?;
    if !response.status().is_success() {
        return Err(map_http_error(&mut response, context));
    }
    read_json_limited(response.body_mut(), MAX_JSON_RESPONSE_BYTES)
}

/// How long `bytes` of files may take in all.
fn file_limit(bytes: usize) -> Duration {
    REQUEST_TIMEOUT + Duration::from_secs((bytes / SLOWEST_FILE_BYTES_A_SECOND) as u64)
}

/// A body whose sending ends at the next read once `cancelled`.
struct UntilCancelled<'a> {
    bytes: &'a [u8],
    cancelled: &'a dyn Fn() -> bool,
}

impl std::io::Read for UntilCancelled<'_> {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        if (self.cancelled)() {
            return Err(std::io::Error::other("cancelled"));
        }
        self.bytes.read(into)
    }
}

fn configured_agent(
    timeout: Duration,
    allow_insecure_loopback: bool,
    tls_config: Option<ureq::tls::TlsConfig>,
    endpoint_key: &str,
    relay_accepts_gzip_request: &std::sync::Arc<AtomicBool>,
) -> Agent {
    let builder = Agent::config_builder()
        .timeout_global(Some(timeout))
        // A long file raises the limit above. The quiet limit watches only a
        // connection that is there.
        .timeout_resolve(Some(timeout))
        .timeout_connect(Some(timeout))
        .http_status_as_error(false)
        .https_only(!allow_insecure_loopback)
        .max_redirects(0)
        .max_idle_connections_per_host(MAX_IDLE_CONNECTIONS_PER_HOST)
        .middleware(relay_middleware(endpoint_key, relay_accepts_gzip_request));
    let builder = if let Some(tls_config) = tls_config {
        builder.tls_config(tls_config)
    } else {
        builder
    };
    Agent::with_parts(
        builder.build(),
        DefaultConnector::default().chain(quiet_limit::QuietLimit(timeout)),
        ureq::unversioned::resolver::DefaultResolver::default(),
    )
}

fn relay_middleware(
    endpoint_key: &str,
    accepts_gzip: &std::sync::Arc<AtomicBool>,
) -> impl ureq::middleware::Middleware {
    let endpoint_key = endpoint_key.to_owned();
    let accepts_gzip = std::sync::Arc::clone(accepts_gzip);
    move |mut request: ureq::http::Request<ureq::SendBody>,
          next: ureq::middleware::MiddlewareNext| {
        request.headers_mut().insert(
            RELAY_API_VERSION_HEADER,
            ureq::http::HeaderValue::from_static(RELAY_API_VERSION),
        );
        request
            .headers_mut()
            .insert(FILE_PARTS_HEADER, ureq::http::HeaderValue::from_static("1"));
        let response = next.handle(request)?;
        let status = response.status();
        if status.as_u16() == 415 {
            record_relay_accepts_gzip(&endpoint_key, &accepts_gzip, false);
        } else if response_accepts_gzip(response.headers()) {
            record_relay_accepts_gzip(&endpoint_key, &accepts_gzip, true);
        } else if status.is_success() {
            record_relay_accepts_gzip(&endpoint_key, &accepts_gzip, false);
        }
        Ok(response)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireFileParts {
    byte_length: u64,
    part_sha256s: Vec<String>,
}

impl RelayTransport for HttpRelayTransport {
    fn publishes_native_settlements(&self) -> bool {
        // main.ts mounts this credential prefix for the native service replica.
        // The relay derives settlement authors from admitted live updates.
        self.token.starts_with("dohc-service-v1.")
    }

    fn push(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        self.push_log("/log", req)
    }

    fn pull(&self, req: PullRequest) -> Result<PullResponse, RelayError> {
        // A failed pull retires the previous page too.
        *self.page_updates() = None;
        let url = self.workspace_url(
            &req.workspace_id,
            "/log",
            &req.replication_epoch,
            &req.stream_identity,
            &[
                ("since", req.cursor.to_string()),
                ("limit", req.limit.to_string()),
                ("includeReferences", req.include_work_references.to_string()),
                ("referenceAfter", req.reference_after.unwrap_or_default()),
                // An older relay ignores this, and each update is downloaded.
                ("updates", "true".to_owned()),
            ],
        )?;
        let response = self
            .agent
            .get(&url)
            .header("authorization", &self.authorization())
            .call();
        let mut wire: WireLogPage = self.json(response, RequestContext::Workspace)?;
        let mut remaining = 128 * 1024;
        let blobs = wire
            .ops
            .iter_mut()
            .filter_map(|row| row.take_update(&mut remaining))
            .collect();
        let ops = workspace_envelopes(wire.ops, &req.workspace_id)?;
        *self.page_updates() = Some(PageUpdates {
            workspace_id: req.workspace_id,
            replication_epoch: req.replication_epoch,
            stream_identity: req.stream_identity,
            blobs,
        });
        Ok(PullResponse {
            work_references: wire.work_references,
            next_reference_after: wire.next_reference_after,
            reference_has_more: wire.reference_has_more,
            ops,
            next_cursor: wire.next_cursor,
            has_more: wire.has_more,
        })
    }

    fn pull_hosted(&self, req: HostedPullRequest) -> Result<HostedPullResponse, RelayError> {
        // The feed serves the scope it holds to a request without `scope`.
        let mut query = vec![
            ("since", req.cursor.to_string()),
            ("limit", req.limit.to_string()),
        ];
        query.extend(req.scope_token.iter().map(|token| ("scope", token.clone())));
        query.extend(
            req.object_id
                .iter()
                .map(|object_id| ("object", object_id.clone())),
        );
        let url = self.workspace_url(
            &req.workspace_id,
            "/hosted/log",
            &req.replication_epoch,
            &req.stream_identity,
            &query,
        )?;
        let response = self
            .agent
            .get(&url)
            .header("authorization", &self.authorization())
            .call();
        let wire: WireHostedLogPage = self.json(response, RequestContext::Workspace)?;
        Ok(HostedPullResponse {
            scope: HostedScope {
                token: wire.scope.token,
                documents: wire
                    .scope
                    .documents
                    .into_iter()
                    .map(|document| HostedScopeDocument {
                        object_id: document.object_id,
                        path: document.path,
                    })
                    .collect(),
            },
            ops: workspace_envelopes(wire.ops, &req.workspace_id)?,
            next_cursor: wire.next_cursor,
            has_more: wire.has_more,
        })
    }

    fn push_hosted(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        self.push_log("/hosted/log", req)
    }

    fn lookup_log_coordinate(
        &self,
        req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        self.lookup_log_coordinate_with_cancellation(req, None)
    }

    fn claim_ydoc_seeds(&self, req: SeedClaimRequest) -> Result<Vec<SeedClaimResult>, RelayError> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct WireSeedClaims {
            results: Vec<SeedClaimResult>,
        }
        let url = self.url(&self.workspace_path(&req.workspace_id, "/live-notes/seeds"))?;
        let claims: Vec<_> = req
            .claims
            .iter()
            .map(|claim| {
                serde_json::json!({
                    "objectId": claim.object_id,
                    "lineageClaimId": claim.lineage_claim_id,
                    "seedMomentId": claim.seed_moment_id,
                    "seedBlobSha256": claim.seed_blob_sha256,
                })
            })
            .collect();
        let wire: WireSeedClaims = self.json(
            self.agent
                .post(&url)
                .header("authorization", &self.authorization())
                .send_json(serde_json::json!({ "claims": claims })),
            RequestContext::Workspace,
        )?;
        if wire.results.len() != req.claims.len() {
            return Err(RelayError::InvalidResponse);
        }
        Ok(wire.results)
    }

    fn probe(&self, req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        let page = self.pull(PullRequest {
            include_work_references: false,
            reference_after: None,
            workspace_id: req.workspace_id,
            replication_epoch: req.replication_epoch,
            stream_identity: req.stream_identity,
            cursor: 0,
            limit: 1,
        })?;
        Ok(ProbeResponse {
            has_content: !page.ops.is_empty(),
        })
    }

    fn claim_workspace(&self, req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
        let body = WireClaimRequest {
            workspace_id: &req.workspace_id,
            replication_epoch: &req.replication_epoch,
            stream_identity: &req.stream_identity,
        };
        let _: WireOk = self.json(
            self.agent
                .post(&self.url("/sync/workspaces")?)
                .header("authorization", &self.authorization())
                .send_json(body),
            RequestContext::Claim,
        )?;
        Ok(ClaimResponse)
    }

    fn rotate_epoch(&self, req: EpochRequest) -> Result<EpochResponse, RelayError> {
        let body = WireEpochRequest {
            replication_epoch: &req.replication_epoch,
            stream_identity: &req.stream_identity,
        };
        let url = self.workspace_url(
            &req.workspace_id,
            "/epoch",
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        let wire: WireEpochResponse = self.json(
            self.agent
                .post(&url)
                .header("authorization", &self.authorization())
                .send_json(body),
            RequestContext::Workspace,
        )?;
        Ok(EpochResponse {
            rotated: wire.rotated,
            replication_epoch: wire.replication_epoch,
            stream_identity: wire.stream_identity,
        })
    }

    fn blobs_have(&self, req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        let body = WireBlobHaveRequest {
            replication_epoch: &req.replication_epoch,
            stream_identity: &req.stream_identity,
            sha256s: &req.sha256s,
        };
        let url = self.workspace_url(
            &req.workspace_id,
            &format!("{}/blobs/have", self.feed()),
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        let wire: WireBlobHaveResponse =
            self.json(self.post_json(&url, &body), RequestContext::Workspace)?;
        Ok(BlobHaveResponse {
            missing: wire.missing,
        })
    }

    fn upload_blob(&self, req: BlobUploadRequest) -> Result<(), RelayError> {
        self.upload_files_cancellable(std::slice::from_ref(&req), || false)
    }

    fn upload_file(&self, req: FileUploadRequest) -> Result<FileUploadResponse, RelayError> {
        let url = self.workspace_url(
            &req.workspace_id,
            &format!("/files/{}", encode_segment(&req.sha256)),
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        let body = WireFileUploadRequest {
            object_id: &req.object_id,
            version_id: &req.version_id,
            byte_length: req.parts.byte_length,
            part_sha256s: &req.parts.part_sha256s,
        };
        let wire: WireBlobHaveResponse = self
            .json(
                self.agent
                    .put(&url)
                    .header("authorization", &self.authorization())
                    .send_json(body),
                RequestContext::Workspace,
            )
            .map_err(|error| match error {
                // How a relay without them answers, before it reads any content.
                RelayError::WorkspaceUnavailable => RelayError::LargeFilesUnsupported,
                error => error,
            })?;
        Ok(FileUploadResponse {
            missing: wire.missing,
        })
    }

    fn upload_blobs(&self, requests: Vec<BlobUploadRequest>) -> Result<(), RelayError> {
        self.upload_files_cancellable(&requests, || false)
    }

    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        self.download_blobs_cancellable(req, || false)
    }

    fn upload_key_envelope(
        &self,
        req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        let url = self.workspace_url(
            &req.workspace_id,
            "/keys",
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        let mut request = self
            .agent
            .put(&url)
            .header("authorization", &self.authorization())
            .header("content-type", "application/json");
        if let Some(if_match) = &req.if_match {
            request = request.header("if-match", &format!("\"{if_match}\""));
        }
        let response = request.send(req.envelope_json.as_bytes());
        let mut response = response.map_err(map_transport_error)?;
        if !response.status().is_success() {
            return Err(map_http_error(&mut response, RequestContext::Key));
        }
        let etag = response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .and_then(parse_etag)
            .ok_or(RelayError::InvalidResponse)?;
        let _ = read_response_body(
            response,
            MAX_KEY_ENVELOPE_ACK_BYTES,
            RelayError::InvalidResponse,
            None,
            None,
        )?;
        Ok(KeyEnvelopeResponse { etag })
    }

    fn download_key_envelope(
        &self,
        req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        let url = self.workspace_url(
            &req.workspace_id,
            "/keys",
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        let (bytes, etag) = self.bytes(
            self.agent
                .get(&url)
                .header("authorization", &self.authorization())
                .call(),
            RequestContext::Key,
            16 * 1024,
            RelayError::InvalidResponse,
        )?;
        Ok(KeyEnvelopeDownloadResponse {
            envelope_json: String::from_utf8(bytes).map_err(|_| RelayError::InvalidResponse)?,
            etag: etag.ok_or(RelayError::InvalidResponse)?,
        })
    }

    fn shared_channel_pull(
        &self,
        req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError> {
        let has_origin = !req.origin_id.is_empty();
        let page = self.read_share_log(
            &req.share_id,
            req.cursor,
            MAX_PULL_OPS,
            &[
                ("channelWireId", req.channel_wire_id),
                ("originId", req.origin_id),
                ("referenceAfter", req.reference_after.unwrap_or_default()),
                ("includeReferences", req.include_work_references.to_string()),
            ],
        )?;
        if has_origin && page.own_origin_id.as_ref().is_none_or(String::is_empty) {
            return Err(RelayError::InvalidResponse);
        }
        Ok(SharedChannelResponse {
            work_references: page.work_references,
            next_reference_after: page.next_reference_after,
            reference_has_more: page.reference_has_more,
            own_origin_id: page.own_origin_id,
            ops: page
                .ops
                .into_iter()
                .map(WireLogRow::into_share_envelope)
                .collect(),
            next_cursor: page.next_cursor,
            has_more: page.has_more,
            push: None,
        })
    }

    fn share_log_push(&self, req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
        let url = self.share_url(&req.share_id, "/log", &[])?;
        validate_outbound_payloads(req.ops.iter().map(|op| &op.payload))?;
        let body = WireSharePushRequest {
            origin_id: &req.origin_id,
            ops: req.ops.iter().map(WireShareLogInput::from).collect(),
        };
        let wire: WirePushResponse =
            self.json(self.post_json(&url, &body), RequestContext::Share)?;
        Ok(PushResponse {
            registered_references: wire.registered_references,
            settlement_refusals: wire.settlement_refusals,
            hosted_refusals: wire.hosted_refusals,
            accepted: wire.accepted,
            inserted: wire.inserted,
            skipped: wire.skipped,
            current_max_origin_seq: wire.current_max_origin_seq,
        })
    }

    fn share_view_pull(&self, req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
        let page = self.read_share_log(
            &req.share_id,
            req.cursor,
            req.limit.min(MAX_PULL_OPS),
            &[
                ("referenceAfter", req.reference_after.unwrap_or_default()),
                ("includeReferences", req.include_work_references.to_string()),
            ],
        )?;
        let mut newest_move = None;
        for op in &page.ops {
            match op.reach_move.as_deref() {
                None => {}
                Some("departure" | "arrival") => {
                    let seq = op.relay_seq.ok_or(RelayError::InvalidResponse)?;
                    newest_move = newest_move.max(Some(seq));
                }
                Some(_) => return Err(RelayError::InvalidResponse),
            }
        }
        // Only a membership's pages list a reach and the log's head, and only
        // theirs mark moves. Every marked op must be at or below that head.
        let reach_signatures = match (page.reach, page.log_head) {
            (Some(reach), Some(log_head)) if newest_move.is_none_or(|seq| seq <= log_head) => {
                Some(ShareReachSignatures {
                    signature: reach.signature,
                    visibility_signature: reach.visibility_signature,
                    log_head,
                    newest_move,
                })
            }
            (None, None) if newest_move.is_none() => None,
            _ => return Err(RelayError::InvalidResponse),
        };
        Ok(ShareViewResponse {
            reach_signatures,
            work_references: page.work_references,
            next_reference_after: page.next_reference_after,
            reference_has_more: page.reference_has_more,
            ops: page
                .ops
                .into_iter()
                .map(WireLogRow::into_share_envelope)
                .collect(),
            next_cursor: page.next_cursor,
            has_more: page.has_more,
        })
    }

    fn share_blob(&self, req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
        self.get_share_file(&req, file_limit(MAX_INGEST_BLOB_BYTES), &|| false)
    }

    fn share_blobs(
        &self,
        requests: Vec<ShareBlobRequest>,
    ) -> Result<Vec<Result<BlobDownloadResponse, RelayError>>, RelayError> {
        self.share_files_cancellable(requests, || false)
    }

    fn share_blob_upload(&self, req: ShareBlobUploadRequest) -> Result<(), RelayError> {
        let url = self.share_url(
            &req.share_id,
            &format!("/blobs/{}", encode_segment(&req.sha256)),
            &[],
        )?;
        self.put_blob(
            &url,
            &req.bytes,
            RequestContext::Share,
            REQUEST_TIMEOUT,
            &|| false,
        )
    }

    fn share_proposal_submit(
        &self,
        req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError> {
        let body = WireShareProposalSubmitRequest {
            submit_id: &req.submit_id,
            ops: &req.ops,
        };
        let url = self.share_url(&req.share_id, "/proposals", &[])?;
        let wire: WireShareProposalSubmitResponse =
            self.json(self.post_json(&url, &body), RequestContext::Share)?;
        Ok(ShareProposalSubmitResponse {
            proposal_id: wire.proposal_id,
            ops: wire.ops,
        })
    }

    fn share_collection_write(
        &self,
        req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError> {
        let body = WireShareCollectionWriteRequest {
            submit_id: &req.submit_id,
            changes: &req.changes,
        };
        let url = self.share_url(&req.share_id, "/collection-writes", &[])?;
        let mut response = self.post_json(&url, &body).map_err(map_transport_error)?;
        if response.status().is_success() {
            let wire: WireShareCollectionWriteResponse =
                read_json_limited(response.body_mut(), MAX_JSON_RESPONSE_BYTES)?;
            return Ok(ShareCollectionWriteResponse::Written { paths: wire.paths });
        }
        collection_write_answer(&mut response)
    }
}

/// A direct write the relay did not take. A stale base and a refusal are
/// answers the recipient shows, so they come back as outcomes; every other
/// status is an error, mapped the way every other route maps it.
fn collection_write_answer(
    response: &mut Response<Body>,
) -> Result<ShareCollectionWriteResponse, RelayError> {
    let status = response.status().as_u16();
    if status == 401 {
        return Err(RelayError::Unauthorized);
    }
    let body = read_json_limited::<WireCollectionWriteError>(
        response.body_mut(),
        MAX_ERROR_RESPONSE_BYTES,
    )
    .ok();
    match body {
        Some(WireCollectionWriteError {
            code: Some(code),
            error,
            path,
            current_blob_sha256,
        }) => match code.as_str() {
            "stale" if status == 409 => Ok(ShareCollectionWriteResponse::Stale {
                path: path.ok_or(RelayError::InvalidResponse)?,
                current_blob_sha256,
            }),
            "share_op_rejected" if status == 403 => Ok(ShareCollectionWriteResponse::Refused {
                reason: error.unwrap_or_default(),
            }),
            other => Err(map_server_code(other, RequestContext::Share)),
        },
        _ => Err(classify_http_error(status, None, RequestContext::Share)),
    }
}

impl HttpRelayTransport {
    fn push_log(&self, suffix: &str, req: PushRequest) -> Result<PushResponse, RelayError> {
        let url = self.workspace_url(
            &req.workspace_id,
            suffix,
            &req.replication_epoch,
            &req.stream_identity,
            &[],
        )?;
        validate_outbound_payloads(req.ops.iter().map(|op| &op.payload))?;
        let body = WirePushRequest {
            work_references: &req.work_references,
            replication_epoch: &req.replication_epoch,
            stream_identity: &req.stream_identity,
            origin_id: &req.origin_id,
            ops: req.ops.iter().map(WireLogInput::from).collect(),
        };
        let wire: WirePushResponse =
            self.json(self.post_json(&url, &body), RequestContext::Workspace)?;
        Ok(PushResponse {
            registered_references: wire.registered_references,
            settlement_refusals: wire.settlement_refusals,
            hosted_refusals: wire.hosted_refusals,
            accepted: wire.accepted,
            inserted: wire.inserted,
            skipped: wire.skipped,
            current_max_origin_seq: wire.current_max_origin_seq,
        })
    }

    fn read_share_log(
        &self,
        share_id: &str,
        cursor: i64,
        limit: usize,
        extra_query: &[(&str, String)],
    ) -> Result<WireLogPage, RelayError> {
        let mut query = vec![("since", cursor.to_string()), ("limit", limit.to_string())];
        query.extend_from_slice(extra_query);
        let url = self.share_url(share_id, "/log", &query)?;
        let wire: WireLogPage = self.json(
            self.agent
                .get(&url)
                .header("authorization", &self.authorization())
                .call(),
            RequestContext::Share,
        )?;
        Ok(wire)
    }
}

#[derive(Debug, Clone, Copy)]
enum RequestContext {
    Claim,
    Workspace,
    Blob,
    Key,
    Share,
}

#[derive(Deserialize)]
struct ErrorBody {
    code: Option<String>,
}

fn base_url_is_allowed(base_url: &str, allow_insecure_loopback: bool) -> bool {
    if base_url.contains('#') {
        return false;
    }
    let Ok(uri) = base_url.parse::<Uri>() else {
        return false;
    };
    let Some(host) = uri.host() else {
        return false;
    };
    if uri.query().is_some() {
        return false;
    }
    match uri.scheme_str() {
        Some("https") => true,
        Some("http") if allow_insecure_loopback => {
            let host = host.trim_matches(['[', ']']);
            host.eq_ignore_ascii_case("localhost")
                || host
                    .parse::<IpAddr>()
                    .is_ok_and(|address| address.is_loopback())
        }
        _ => false,
    }
}

#[cfg(debug_assertions)]
fn names_ip_loopback(base_url: &str) -> bool {
    let Ok(uri) = base_url.parse::<Uri>() else {
        return false;
    };
    let host = uri.host().unwrap_or_default().trim_matches(['[', ']']);
    host.parse().is_ok_and(|ip: IpAddr| ip.is_loopback())
}

/// A workspace log page's rows, each of `workspace_id` and at a relay position.
fn workspace_envelopes(
    rows: Vec<WireLogRow>,
    workspace_id: &str,
) -> Result<Vec<ReplicationEnvelope>, RelayError> {
    rows.into_iter()
        .map(|mut row| {
            let row_workspace_id = row.workspace_id.take().ok_or(RelayError::InvalidResponse)?;
            if row_workspace_id != workspace_id {
                return Err(RelayError::InvalidResponse);
            }
            let envelope = row.into_workspace_envelope(row_workspace_id);
            if envelope.relay_seq.is_none_or(|relay_seq| {
                !(0..=dohc_engine_sync::MAX_WIRE_INTEGER).contains(&relay_seq)
            }) {
                return Err(RelayError::InvalidResponse);
            }
            Ok(envelope)
        })
        .collect()
}

fn validate_outbound_payloads<'a>(
    payloads: impl IntoIterator<Item = &'a serde_json::Value>,
) -> Result<(), RelayError> {
    for payload in payloads {
        let encoded = serde_json::to_vec(payload).map_err(|_| RelayError::InvalidResponse)?;
        if encoded.len() > MAX_PAYLOAD_JSON_BYTES {
            return Err(RelayError::PayloadTooLarge);
        }
    }
    Ok(())
}

fn map_transport_error(error: ureq::Error) -> RelayError {
    match error {
        // No connection reached the server. ureq reports a failed name lookup
        // as `Io`, and a lookup that found no address as `HostNotFound`.
        ureq::Error::Io(_)
        | ureq::Error::Timeout(_)
        | ureq::Error::ConnectionFailed
        | ureq::Error::HostNotFound
        | ureq::Error::Other(_) => RelayError::Partitioned,
        ureq::Error::StatusCode(status) => RelayError::HttpStatus(status),
        ureq::Error::BadUri(_)
        | ureq::Error::Http(_)
        | ureq::Error::RedirectFailed
        | ureq::Error::InvalidProxyUrl
        | ureq::Error::TooManyRedirects
        | ureq::Error::Tls(_)
        | ureq::Error::Pem(_)
        | ureq::Error::Rustls(_)
        | ureq::Error::RequireHttpsOnly(_)
        | ureq::Error::ConnectProxyFailed(_)
        | ureq::Error::TlsRequired => RelayError::BadRequest,
        ureq::Error::Protocol(_)
        | ureq::Error::BodyExceedsLimit(_)
        | ureq::Error::LargeResponseHeader(_, _)
        | ureq::Error::Json(_)
        | ureq::Error::BodyStalled => RelayError::InvalidResponse,
        _ => RelayError::InvalidResponse,
    }
}

fn map_http_error(response: &mut Response<Body>, context: RequestContext) -> RelayError {
    let status = response.status().as_u16();
    if status == 401 {
        return RelayError::Unauthorized;
    }
    let code = read_json_limited::<ErrorBody>(response.body_mut(), MAX_ERROR_RESPONSE_BYTES)
        .ok()
        .and_then(|body| body.code);
    classify_http_error(status, code.as_deref(), context)
}

fn classify_http_error(status: u16, code: Option<&str>, context: RequestContext) -> RelayError {
    if let Some(code) = code {
        return map_server_code(code, context);
    }
    match status {
        300..=399 => RelayError::BadRequest,
        403 => RelayError::Forbidden,
        // The relay always sends a code, so a 404 without one can be a proxy's. It
        // never says the relay lacks the workspace.
        404 if !matches!(context, RequestContext::Share) => RelayError::HttpStatus(404),
        404 => unavailable(context),
        409 => RelayError::Conflict,
        413 => RelayError::PayloadTooLarge,
        // The relay names its own refusals with a code. Without one, a proxy
        // could not reach it, or it has lost its storage and serves nothing.
        502..=504 => RelayError::Partitioned,
        500..=599 => RelayError::ServerInternal,
        other => RelayError::HttpStatus(other),
    }
}

macro_rules! define_server_error_codes {
    ($( $code:literal => $mapper:expr ),+ $(,)?) => {
        #[cfg(test)]
        const MAPPED_SERVER_CODES: &[&str] = &[$($code),+];

        fn map_server_code(code: &str, context: RequestContext) -> RelayError {
            match code {
                $($code => ($mapper)(context),)+
                unknown => RelayError::UnknownServerCode(unknown.to_owned()),
            }
        }
    };
}

define_server_error_codes! {
    "ambiguous_selector" => |_| RelayError::AmbiguousSelector,
    "api_version_too_new" => |_| RelayError::ApiVersionTooNew,
    "api_version_too_old" => |_| RelayError::ApiVersionTooOld,
    "app_collection_missing" => |_| RelayError::HttpStatus(410),
    "authorship_mismatch" => |_| RelayError::AuthorshipMismatch,
    "automation_host_rate_limited" => |_| RelayError::HttpStatus(429),
    "automation_press_rate_limited" => |_| RelayError::HttpStatus(429),
    "bad_request" => |_| RelayError::BadRequest,
    "blob_missing" => |_| RelayError::BlobReferenceMissing,
    "blob_not_found" => |_| RelayError::BlobMissing,
    "collection_write_rate_limited" => |_| RelayError::HttpStatus(429),
    "conflict" => |_| RelayError::Conflict,
    "restore-in-progress" => |_| RelayError::Conflict,
    "edits-pending" => |_| RelayError::Conflict,
    "host-diverged" => |_| RelayError::Conflict,
    "host-paused" => |_| RelayError::Conflict,
    "host-no-edit-grant" => |_| RelayError::Conflict,
    "host-moved" => |_| RelayError::Conflict,
    "host-start-failed" => |_| RelayError::Conflict,
    "host-not-loaded" => |_| RelayError::Conflict,
    "proposal-file-live" => |_| RelayError::Conflict,
    "dependents_changed" => |_| RelayError::Conflict,
    "discussion_limit_reached" => |_| RelayError::QuotaExceeded,
    "discussion_rate_limited" => |_| RelayError::DiscussionRateLimited,
    "empty_selector" => |_| RelayError::BadRequest,
    "epoch_superseded" => |_| RelayError::EpochSuperseded,
    "held_read_busy" => |_| RelayError::HttpStatus(429),
    "identity_not_recognized" => |_| RelayError::IdentityNotRecognized,
    "identity_required" => |_| RelayError::IdentityRequired,
    "settlement_proof_budget" => |_| RelayError::SettlementProofBudget,
    "internal_error" => |_| RelayError::ServerInternal,
    "invalid_access" => |_| RelayError::BadRequest,
    "invalid_chat" => |_| RelayError::InvalidChannel,
    "invalid_path" => |_| RelayError::BadRequest,
    "invalid_version" => |_| RelayError::BadRequest,
    "key_envelope_not_found" => |_| RelayError::KeyEnvelopeMissing,
    "link_discussion_blocked" => |_| RelayError::Forbidden,
    "link_discussion_paused" => |_| RelayError::Forbidden,
    "link_name_already_set" => |_| RelayError::Conflict,
    "link_read_rate_limited" => |_| RelayError::LinkReadRateLimited,
    "member_exists" => |_| RelayError::Conflict,
    "member_removed" => |_| RelayError::Conflict,
    "members_forbidden" => |_| RelayError::Forbidden,
    "dataset_kept_by_owner" => |_| RelayError::HttpStatus(404),
    "method_not_allowed" => |_| RelayError::MethodNotAllowed,
    "not_found" => unavailable,
    "notice_list_full" => |_| RelayError::Conflict,
    "notice_rate_limited" => |_| RelayError::HttpStatus(429),
    "notice_refused" => |_| RelayError::Forbidden,
    "payload_too_large" => |_| RelayError::PayloadTooLarge,
    "personal_agent_edit_needed" => |_| RelayError::Forbidden,
    "personal_agent_not_collection" => |_| RelayError::Forbidden,
    "personal_agent_out_of_reach" => |_| RelayError::Forbidden,
    "personal_agent_room_shared" => |_| RelayError::Forbidden,
    "personal_agent_unavailable" => |_| RelayError::HttpStatus(503),
    "personal_agent_view_only" => |_| RelayError::Forbidden,
    "presence_capacity" => |_| RelayError::PresenceCapacity,
    "quota_exceeded" => |_| RelayError::QuotaExceeded,
    "secret_path" => |_| RelayError::BadRequest,
    "self_share" => |_| RelayError::SelfShare,
    "server_busy" => |_| RelayError::ServerBusy,
    "server_copies_off" => unavailable,
    "share_op_rejected" => |_| RelayError::ShareOperationRejected,
    "share_read_only" => |_| RelayError::ShareReadOnly,
    "share_access_rate_limited" => |_| RelayError::ShareAccessRateLimited,
    "share_access_removed" => unavailable,
    "sign_in_again" => |_| RelayError::Forbidden,
    "stale" => |_| RelayError::Conflict,
    "stream_identity_mismatch" => |_| RelayError::StreamIdentityMismatch,
    "too_many_paths" => |_| RelayError::BadRequest,
    "unknown_chat_op" => |_| RelayError::UnknownChatOperation,
    "workspace_full" => |_| RelayError::Conflict,
    "workspace_name_required" => |_| RelayError::BadRequest,
    "workspace_share_managed" => |_| RelayError::Conflict,
}

fn unavailable(context: RequestContext) -> RelayError {
    match context {
        RequestContext::Share => RelayError::ShareUnavailable,
        RequestContext::Blob
        | RequestContext::Key
        | RequestContext::Workspace
        | RequestContext::Claim => RelayError::WorkspaceUnavailable,
    }
}

fn parse_etag(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .unwrap_or(trimmed);
    if unquoted.len() == 64
        && unquoted
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Some(unquoted.to_owned())
    } else {
        None
    }
}

fn encode_segment(value: &str) -> String {
    encode(value)
}

fn encode_query_component(value: &str) -> String {
    encode(value)
}

fn encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireClaimRequest<'a> {
    workspace_id: &'a str,
    replication_epoch: &'a str,
    stream_identity: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireEpochRequest<'a> {
    replication_epoch: &'a str,
    stream_identity: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireEpochResponse {
    rotated: bool,
    replication_epoch: String,
    stream_identity: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WirePushRequest<'a> {
    work_references: &'a [dohc_engine_sync::WorkReferenceMapping],
    replication_epoch: &'a str,
    stream_identity: &'a str,
    origin_id: &'a str,
    ops: Vec<WireLogInput<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireLogInput<'a> {
    origin_seq: i64,
    op_kind: &'a str,
    payload: &'a serde_json::Value,
    recorded_at_ms: i64,
}

impl<'a> From<&'a ReplicationEnvelope> for WireLogInput<'a> {
    fn from(value: &'a ReplicationEnvelope) -> Self {
        Self {
            origin_seq: value.origin_seq,
            op_kind: &value.op_kind,
            payload: &value.payload,
            recorded_at_ms: value.recorded_at_ms,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireSharePushRequest<'a> {
    origin_id: &'a str,
    ops: Vec<WireShareLogInput<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireShareLogInput<'a> {
    origin_seq: i64,
    op_kind: &'a str,
    payload: &'a serde_json::Value,
    recorded_at_ms: i64,
}

impl<'a> From<&'a ShareReplicationEnvelope> for WireShareLogInput<'a> {
    fn from(value: &'a ShareReplicationEnvelope) -> Self {
        Self {
            origin_seq: value.origin_seq,
            op_kind: &value.op_kind,
            payload: &value.payload,
            recorded_at_ms: value.recorded_at_ms,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireShareProposalSubmitRequest<'a> {
    submit_id: &'a str,
    /// Serialized straight from the contract type: the relay's field names are
    /// its camelCase names, so a mirror here would only be a copy that drifts.
    ops: &'a [ShareProposalChange],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireShareProposalSubmitResponse {
    proposal_id: String,
    ops: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireShareCollectionWriteRequest<'a> {
    submit_id: &'a str,
    changes: &'a [ShareProposalChange],
}

/// The receipt also names the submit id, the commit time, and whether this
/// answer is a replay; the recipient needs only the paths.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireShareCollectionWriteResponse {
    paths: Vec<String>,
}

/// A refused direct write: the relay's code and message, and for a stale
/// base the path and the granter's current content.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireCollectionWriteError {
    code: Option<String>,
    error: Option<String>,
    path: Option<String>,
    current_blob_sha256: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePushResponse {
    #[serde(default)]
    registered_references: Vec<String>,
    #[serde(default)]
    settlement_refusals: Vec<dohc_engine_sync::SettlementPublicationRefusal>,
    /// Only the hosted log refuses ops one at a time. Sync validates which push may carry them.
    #[serde(default, rename = "refusals")]
    hosted_refusals: Vec<dohc_engine_sync::HostedPushRefusal>,
    accepted: usize,
    inserted: usize,
    skipped: usize,
    current_max_origin_seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireLogPage {
    #[serde(default)]
    work_references: Vec<dohc_engine_sync::WorkReferenceMapping>,
    next_reference_after: Option<String>,
    #[serde(default)]
    reference_has_more: bool,
    own_origin_id: Option<String>,
    ops: Vec<WireLogRow>,
    next_cursor: i64,
    has_more: bool,
    // A membership's pages list the reach the relay selected them under. The
    // desktop reads its levels; the engine needs only the signatures.
    #[serde(default)]
    reach: Option<WireListedReach>,
    // The relay log's newest seq as the page's own read saw it, beside a
    // listed reach.
    #[serde(default)]
    log_head: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireListedReach {
    signature: String,
    visibility_signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireHostedLogPage {
    scope: WireHostedScope,
    ops: Vec<WireLogRow>,
    next_cursor: i64,
    has_more: bool,
}

#[derive(Deserialize)]
struct WireHostedScope {
    token: String,
    documents: Vec<WireHostedScopeDocument>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireHostedScopeDocument {
    object_id: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum WireLogCoordinateResponse {
    Present { op: WireLogRow },
    PresentBelowEpochFloor { op: WireLogRow },
    Absent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireLogRow {
    #[serde(default)]
    settlement_admission: Option<dohc_engine_sync::SettlementAdmission>,
    #[serde(default)]
    admitted_author_snapshot: Option<serde_json::Value>,
    #[serde(rename = "relaySeq", default)]
    relay_seq: Option<i64>,
    workspace_id: Option<String>,
    origin_id: String,
    origin_seq: i64,
    op_kind: String,
    payload: serde_json::Value,
    recorded_at_ms: i64,
    // A member's page marks an owner's move across the edge of their reach,
    // which it serves as a delete or a write.
    #[serde(default)]
    reach_move: Option<String>,
    // The bytes of a small typed update, in base64, on the owner's pages only.
    #[serde(default)]
    update: Option<String>,
}

impl WireLogRow {
    /// The digest this row names and the bytes that came with it. Bytes that
    /// can't be read are left out, and downloaded instead.
    fn take_update(&mut self, remaining: &mut usize) -> Option<(String, Vec<u8>)> {
        let update = self.update.take()?;
        if self.op_kind != "ydoc.update" || self.payload.get("isBaseState")?.as_bool()? {
            return None;
        }
        let sha256 = self.payload.get("updateBlobSha256")?.as_str()?;
        // Mirror the relay's per-update and per-page limits before retaining bytes.
        let limit = (*remaining).min(1024);
        if update.len() > limit.div_ceil(3) * 4 {
            return None;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(update)
            .ok()?;
        if bytes.len() > limit {
            return None;
        }
        *remaining -= bytes.len();
        Some((sha256.to_owned(), bytes))
    }

    fn into_workspace_envelope(self, workspace_id: String) -> ReplicationEnvelope {
        ReplicationEnvelope {
            settlement_admission: self.settlement_admission,
            admitted_author_snapshot: self.admitted_author_snapshot,
            workspace_id,
            origin_id: self.origin_id,
            origin_seq: self.origin_seq,
            relay_seq: self.relay_seq,
            op_kind: self.op_kind,
            payload: self.payload,
            recorded_at_ms: self.recorded_at_ms,
        }
    }

    fn into_share_envelope(self) -> ShareReplicationEnvelope {
        ShareReplicationEnvelope {
            relay_seq: self.relay_seq,
            origin_id: self.origin_id,
            origin_seq: self.origin_seq,
            op_kind: self.op_kind,
            payload: self.payload,
            recorded_at_ms: self.recorded_at_ms,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireBlobHaveRequest<'a> {
    replication_epoch: &'a str,
    stream_identity: &'a str,
    sha256s: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireFileUploadRequest<'a> {
    object_id: &'a str,
    version_id: &'a str,
    byte_length: u64,
    part_sha256s: &'a [String],
}

#[derive(Deserialize)]
struct WireBlobHaveResponse {
    missing: Vec<String>,
}

#[derive(Deserialize)]
struct WireOk {
    #[serde(rename = "ok")]
    _ok: bool,
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::thread;

    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    use rustls::{ServerConfig, ServerConnection, StreamOwned};

    use super::*;

    thread_local! {
        static BODY_READ_PROGRESS: std::cell::RefCell<Option<std::sync::mpsc::Sender<()>>> =
            const { std::cell::RefCell::new(None) };
    }

    pub(super) fn signal_body_read_progress() {
        BODY_READ_PROGRESS.with_borrow_mut(|signal| {
            if let Some(signal) = signal.take() {
                let _ = signal.send(());
            }
        });
    }

    #[derive(Deserialize)]
    struct RelayErrorFixture {
        code: String,
        status: u16,
    }

    #[test]
    fn a_404_without_a_relay_code_never_says_the_workspace_is_gone() {
        for context in [
            RequestContext::Claim,
            RequestContext::Workspace,
            RequestContext::Blob,
            RequestContext::Key,
        ] {
            assert_eq!(
                classify_http_error(404, None, context),
                RelayError::HttpStatus(404)
            );
            assert_eq!(
                classify_http_error(404, Some("not_found"), context),
                RelayError::WorkspaceUnavailable
            );
        }
    }

    /// The relay reads a proposed change's base pair as a stated fact — both
    /// halves or neither (`filterProposedChangeForShare`). An absent field and
    /// a null field must therefore not look the same on the wire, so every
    /// optional field is serialized rather than skipped.
    #[test]
    fn a_proposed_change_sends_every_absent_field_as_an_explicit_null() {
        let change = ShareProposalChange {
            based_on_path: None,
            based_on_blob_sha256: None,
            operation: "delete".to_owned(),
            after_path: None,
            after_blob_sha256: None,
            after_content_kind: None,
            after_byte_length: None,
            recorded_at_ms: 7,
        };
        let wire = serde_json::to_value(&change).expect("serialize");
        let record = wire.as_object().expect("a change is a JSON object");
        for field in [
            "basedOnPath",
            "basedOnBlobSha256",
            "afterPath",
            "afterBlobSha256",
            "afterContentKind",
            "afterByteLength",
        ] {
            assert_eq!(
                record.get(field),
                Some(&serde_json::Value::Null),
                "{field} must be sent as an explicit null, never skipped",
            );
        }
        assert_eq!(
            record.get("operation").and_then(serde_json::Value::as_str),
            Some("delete"),
        );
        assert_eq!(
            record
                .get("recordedAtMs")
                .and_then(serde_json::Value::as_i64),
            Some(7),
        );
        // The exact field set. `ShareProposalChange` derives `Serialize`, so a
        // field added to the struct reaches the granter's relay without anyone
        // deciding it should. This is what makes that a test failure instead.
        assert_eq!(
            record.keys().map(String::as_str).collect::<BTreeSet<_>>(),
            BTreeSet::from([
                "basedOnPath",
                "basedOnBlobSha256",
                "operation",
                "afterPath",
                "afterBlobSha256",
                "afterContentKind",
                "afterByteLength",
                "recordedAtMs",
            ]),
            "a new field on ShareProposalChange must not silently join the wire",
        );
    }

    #[test]
    fn mapped_server_codes_and_relay_fixture_are_bidirectional() {
        let fixture: Vec<RelayErrorFixture> = serde_json::from_str(include_str!(
            "../../../services/sync-relay/relay-error-codes.json"
        ))
        .expect("relay error-code fixture");
        let fixture_codes = fixture
            .iter()
            .map(|entry| entry.code.as_str())
            .collect::<BTreeSet<_>>();
        let mapped_codes = MAPPED_SERVER_CODES.iter().copied().collect::<BTreeSet<_>>();

        assert_eq!(
            fixture_codes.len(),
            fixture.len(),
            "fixture codes must be unique"
        );
        assert!(
            fixture
                .iter()
                .all(|entry| (400..=599).contains(&entry.status)),
            "fixture statuses must be HTTP errors"
        );
        assert_eq!(
            mapped_codes, fixture_codes,
            "the Rust code map and relay fixture must contain the same codes"
        );
    }

    const TEST_CERT_DER_BASE64: &str = "MIIDJTCCAg2gAwIBAgIUEHQ492IM8Ral38aCrsQtLAty8wAwDQYJKoZIhvcNAQELBQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDcyNjIyMzQyNloXDTI2MDcyODIyMzQyNlowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAlas3XDBWs7j98PENiunFPUWT5X7I+PKLO7A+HFd3JMBwtYVtWBvxmBsLcZ+2Rx4eVJXtAjR4xxBHekNs3z44Ao9didAx485uOPPO8Ksj+cWNgZ4bAYrJrqF7sWEvhP7dilFLKT/vi0BnG/zrac8CEaHl5LzxpBZDOvsQ0mDY0RWXysq6QV37woJIY6wxJ0zJP93T5fl/a3sHE29WkSPgNIEBz85jVkbmmQBWXPEH4sQ0Ey7dOC2q+qZPOrfkgQrbXMHnPxO6LKrwVwRGnFgjIxqnjaOnBEsxyhVzgxe9oXoAIgooibIx7lZUFg72D+Wo9cRs2wTL3ZLJji8z0HD1JQIDAQABo28wbTAdBgNVHQ4EFgQU91mseAS1pHPttIK0/FAofXtrkIkwHwYDVR0jBBgwFoAU91mseAS1pHPttIK0/FAofXtrkIkwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwDQYJKoZIhvcNAQELBQADggEBAAgv1+SbYGUsfw7FpwATOjt4lLSZYItTel9FtszmWsCnD2l9NaFaOeGLjHN/A/maczv3QGEIDu5ZD9jkNkabsPQeOsV2aR/266AW4OjbCCQ8GujSZxZzdoaUhjTumwI9sIkni6Z7FJuCL0ch8ljGh9YxIvtgmX05E9k1md9wsXOT56pCvQ8jmcdkxROpoGZOkJqyqmJ5P/rEf+bHsnjR9PGv2YqvS/984MaYBKmgZ4BhRd8QksAum7KHSczJ/pZL/YEg8AQowEf6vXgS7reXDjOQfc+Er+Lh9im01E56Fqp78RlnEo5ifGw/sn8vM0FescNxLs9pqZRX6haaYjT5S7o=";
    const TEST_KEY_DER_BASE64: &str = "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCVqzdcMFazuP3w8Q2K6cU9RZPlfsj48os7sD4cV3ckwHC1hW1YG/GYGwtxn7ZHHh5Ule0CNHjHEEd6Q2zfPjgCj12J0DHjzm44887wqyP5xY2BnhsBismuoXuxYS+E/t2KUUspP++LQGcb/OtpzwIRoeXkvPGkFkM6+xDSYNjRFZfKyrpBXfvCgkhjrDEnTMk/3dPl+X9rewcTb1aRI+A0gQHPzmNWRuaZAFZc8QfixDQTLt04Lar6pk86t+SBCttcwec/E7osqvBXBEacWCMjGqeNo6cESzHKFXODF72hegAiCiiJsjHuVlQWDvYP5aj1xGzbBMvdksmOLzPQcPUlAgMBAAECggEAAv3QL/QGL5zRdCWyEkyedOoombKUiSetfiZrv2MSJ9zLnYOXgWZuYdtpUz6Qq2nTMl6cXtBpeS6x0KRIKOTt93ZVG/v0Abkh1w3GEGWWfpei8ewukjPR2L80ITUvkkMKO4lpBqyKX0HZlCO65ggz4uIina7j54mYYDWEPkHR45ZSj5UAxhvTGoY+AdECQy7J96+czeKf2qsciBOtfwQDeivO+BHLFCKWYcgmMb+Dq91eXL4vdWZr29duWpr/7WXLmPfo9/4B6dkZbKxPxDg4PBUOSUsi4B0L2lXOBQY++To0FUdfFB9EiBBNHD9RrAqXHpNvLD77CFd4xsVzCUPScQKBgQDPuDZT2JYchrrdvBue8JS21JrMw2IHzQ5zIhMTWhFcGSNF/YhuLrVSsSFdYrmOFJ1aE5d7NQ1p7G19Pe/OcSoEkxeqMZaMjki1UAxqMoAmdC/lgYSkPsxZYjSw1VqpvHGlbyyg/FNbQC9U2mrYP+oo6lCxrYTwprDpApsbUfSELQKBgQC4dNnxwIL/loKoEXe8SuC7apTqvSfJwvAlBC3QH/hURHgIBpQ4R+ZzpT2+WPY3YY92ZxCSWJfySHaoHj/Dls1Q5wmQdrw5bn/sJ7dNGFSf7fdUoiHoydl0mdHgjhC5ZN76jFqiuAtboOA8MvpCo9xRApuhIVA7qDbPPadTMyx32QKBgQCZKbfFc3qcZiv7u+yR8ct2VKYgPiFWpzj0ZDe0mUEbq916ikvDEuXYp4t2lIlF3qV3+eJEkwXlCNRi+PyOOJtG7D8S26Wq1m9+YhwFYl9j+2Al1q67fSKo9eTsTyWe6rjRx3wc6HF+Y4GDC9qkwdwjd0MxAEV6PS9NYQKFzpSBsQKBgBWpIy7QfJGnCxDRfE4QPPPFQFeQfuuiiLDQHNEj7/V1VOMcYqt5RgaukOGZcNBwFHjDAZ8t6Cn7eHOlmbdOLi4h822Tg+b6ousIfu3+vXFKcJDvuSutCGw44/yKskwTHFwvvzT8h9jqu2pWUi0hMO4ScFQrpVBcIJOVmeCbUc2BAoGBALy89w8VTTKbHZ9EMHthbOF1DLxu939/li1J+q9vHh7Ie7T37CKZ+XZFS2od54g451QSDeaYHCihcC7YR2y/EfefPRRRjio157ULeZ2avB4Gd7tvVntYPv9+HG5pxLXkbgZL7b077vSL4kFi9m32V8Vo5SRsI8J722Npyq7q2spR";

    #[test]
    fn plaintext_bearer_transport_requires_the_debug_loopback_opt_in() {
        assert_eq!(
            HttpRelayTransport::new("http://127.0.0.1:1", "token").err(),
            Some(RelayError::HttpsRequired),
            "accepting `http://` in the normal constructor makes the first two assertions expose a bearer token over plaintext."
        );
        assert_eq!(
            HttpRelayTransport::new("http://localhost:1", "token").err(),
            Some(RelayError::HttpsRequired)
        );
        assert_eq!(
            HttpRelayTransport::new("http://example.com", "token").err(),
            Some(RelayError::HttpsRequired)
        );
        assert!(HttpRelayTransport::new("https://example.com", "token").is_ok());

        #[cfg(debug_assertions)]
        {
            assert!(
                HttpRelayTransport::new_insecure_loopback_for_tests("http://127.0.0.1:1", "token")
                    .is_ok()
            );
            assert!(
                HttpRelayTransport::new_insecure_loopback_for_tests(
                    "http://localhost.evil.example:1",
                    "token"
                )
                .is_err()
            );
            assert!(
                HttpRelayTransport::new_insecure_loopback_for_tests(
                    "http://example.com:1",
                    "token"
                )
                .is_err()
            );
        }
    }

    fn unverified_tls_transport(port: u16) -> HttpRelayTransport {
        let tls_config = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::Rustls)
            .disable_verification(true)
            .build();
        let base_url = format!("https://localhost:{port}");
        let endpoint_key = normalize_http_endpoint_key(&base_url);
        let relay_accepts_gzip_request = touch_relay_gzip_flag(&endpoint_key, None);
        HttpRelayTransport {
            base_url,
            token: "token".to_owned(),
            agent: configured_agent(
                Duration::from_secs(5),
                false,
                Some(tls_config),
                &endpoint_key,
                &relay_accepts_gzip_request,
            ),
            endpoint_key,
            hosted: false,
            next_share_blobs_width: AtomicUsize::new(1),
            relay_accepts_gzip_request,
            page_updates: std::sync::Mutex::default(),
        }
    }

    #[test]
    fn cancelling_a_stalled_tls_blob_header_wait_settles_before_header_release() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;
        use std::time::Duration;

        let cert = base64::engine::general_purpose::STANDARD
            .decode(TEST_CERT_DER_BASE64)
            .expect("test certificate");
        let key = base64::engine::general_purpose::STANDARD
            .decode(TEST_KEY_DER_BASE64)
            .expect("test key");
        let server = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(cert)],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)),
            )
            .expect("TLS server config");
        let listener = TcpListener::bind("127.0.0.1:0").expect("TLS listener");
        let port = listener.local_addr().expect("TLS address").port();
        let server = Arc::new(server);
        let (request_received_tx, request_received_rx) = mpsc::channel();
        let (release_headers_tx, release_headers_rx) = mpsc::channel();
        let server_thread = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("TLS accept");
            let connection = ServerConnection::new(server).expect("TLS connection");
            let mut stream = StreamOwned::new(connection, stream);
            let mut request = [0_u8; 4096];
            let _ = stream.read(&mut request).expect("TLS request");
            request_received_tx
                .send(())
                .expect("request received signal");
            release_headers_rx.recv().expect("release stalled headers");
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\ncontent-length: 8\r\nconnection: close\r\n\r\npartdone",
            );
            let _ = stream.flush();
        });
        let transport = unverified_tls_transport(port);
        let (outcome_tx, outcome_rx) = mpsc::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        let request_cancelled = Arc::clone(&cancelled);
        let request_thread = thread::spawn(move || {
            let outcome = transport.download_blobs_cancellable(
                BlobDownloadBatchRequest {
                    workspace_id: "workspace".to_owned(),
                    replication_epoch: "epoch".to_owned(),
                    stream_identity: "stream".to_owned(),
                    likely_small: false,
                    blobs: vec![dohc_engine_sync::BlobDownloadSpec {
                        sha256: "blob".to_owned(),
                        limit_bytes: 8,
                        part: None,
                    }],
                },
                || request_cancelled.load(Ordering::SeqCst),
            );
            outcome_tx.send(outcome).expect("blob request outcome");
        });

        request_received_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("TLS server receives blob request before cancellation");
        cancelled.store(true, Ordering::SeqCst);
        let outcome_before_release = outcome_rx.recv_timeout(Duration::from_secs(1));

        release_headers_tx.send(()).expect("release TLS server");
        request_thread.join().expect("blob request thread");
        server_thread.join().expect("TLS server thread");

        let outcome = outcome_before_release
            .expect("cancellation must settle while response headers are still stalled");
        assert!(
            matches!(&outcome, Err(RelayError::Local(reason)) if reason == "relay-io-cancelled"),
            "a cancelled header wait must not produce a relay response: {outcome:?}"
        );
    }

    /// Answers one request with `length` bytes, over real HTTP, and says when
    /// the download of it finished.
    #[cfg(debug_assertions)]
    fn downloading(
        length: usize,
        likely_small: bool,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    ) -> std::sync::mpsc::Receiver<Result<usize, RelayError>> {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut request = [0_u8; 4096];
            let _ = stream.read(&mut request).expect("request");
            let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {length}\r\n\r\n");
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&vec![7; length]);
        });
        let (done, finished) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let transport = HttpRelayTransport::new_insecure_loopback_for_tests(
                format!("http://{address}"),
                "token",
            )
            .expect("transport");
            let response = transport.download_blobs_cancellable(
                BlobDownloadBatchRequest {
                    workspace_id: "workspace".to_owned(),
                    replication_epoch: "epoch".to_owned(),
                    stream_identity: "stream".to_owned(),
                    likely_small,
                    blobs: vec![dohc_engine_sync::BlobDownloadSpec {
                        sha256: "blob".to_owned(),
                        limit_bytes: 4 * 1024 * 1024,
                        part: None,
                    }],
                },
                || cancelled.load(std::sync::atomic::Ordering::SeqCst),
            );
            let _ =
                done.send(response.and_then(|mut response| {
                    response.results.remove(0).map(|blob| blob.bytes.len())
                }));
        });
        finished
    }

    #[test]
    #[cfg(debug_assertions)]
    fn a_shared_file_stops_at_its_next_bytes_once_cancelled() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let cancelled = AtomicBool::new(false);
        thread::scope(|scope| {
            scope.spawn(|| {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut request = [0_u8; 4096];
                let _ = stream.read(&mut request).expect("request");
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\n");
                // Far fewer bytes than were announced, until the client is gone.
                for sent in 0..200 {
                    if stream.write_all(&[7; 1000]).is_err() {
                        return;
                    }
                    cancelled.store(sent > 3, Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(50));
                }
                panic!("the download went on");
            });
            let transport = HttpRelayTransport::new_insecure_loopback_for_tests(
                format!("http://{address}"),
                "token",
            )
            .expect("transport");
            let file = dohc_engine_sync::ShareBlobRequest {
                share_id: "share".to_owned(),
                sha256: "blob".to_owned(),
            };
            let received =
                transport.share_files_cancellable(vec![file], || cancelled.load(Ordering::SeqCst));
            assert_eq!(received, Ok(vec![Err(cancelled_relay_request())]));
        });
    }

    #[test]
    #[cfg(debug_assertions)]
    fn a_typed_update_passes_large_bodies_and_a_large_one_waits_for_their_reader() {
        use std::sync::atomic::{AtomicBool, Ordering};
        const LARGE: usize = 3 * 1024 * 1024;
        let patience = Duration::from_secs(10);
        let still = Duration::from_millis(300);
        let running = || Arc::new(AtomicBool::new(false));
        let mut large_bodies = (0..MAX_CANCELLABLE_BODY_READ_WORKERS)
            .map(|_| acquire_body_read_worker(BodyReader::Full, &|| false).expect("a free reader"))
            .collect::<Vec<_>>();

        let key = downloading(SMALL_BLOB_BYTES, true, running());
        assert_eq!(key.recv_timeout(patience), Ok(Ok(SMALL_BLOB_BYTES)));

        let cancelled = running();
        let dropped = downloading(LARGE, true, Arc::clone(&cancelled));
        let paste = downloading(LARGE, true, running());
        let file = downloading(8, false, running());
        for waiting in [&dropped, &paste, &file] {
            assert!(waiting.recv_timeout(still).is_err(), "no reader is free");
        }
        cancelled.store(true, Ordering::SeqCst);
        assert_eq!(
            dropped.recv_timeout(patience),
            Ok(Err(cancelled_relay_request()))
        );

        large_bodies.pop();
        assert_eq!(paste.recv_timeout(patience), Ok(Ok(LARGE)));
        assert_eq!(file.recv_timeout(patience), Ok(Ok(8)));
        // Every small reader came back, the cancelled one included.
        let deadline = std::time::Instant::now() + patience;
        let late = || std::time::Instant::now() > deadline;
        let small_readers = (0..MAX_CANCELLABLE_SMALL_BODY_READ_WORKERS)
            .map(|_| acquire_body_read_worker(BodyReader::Small, &late))
            .collect::<Result<Vec<_>, _>>();
        assert!(small_readers.is_ok(), "a small reader was never returned");
    }

    /// The debug-only constructor that trusts one test CA, against a real TLS
    /// server. The synthetic fixtures come from
    /// services/share-web/src/testing/mintRelayTlsFixtures.ts; nothing outside
    /// these tests trusts their CA or uses their key.
    #[cfg(debug_assertions)]
    mod test_ca {
        use rustls::pki_types::pem::PemObject as _;

        use super::*;

        const CA: &str = include_str!("../tests/fixtures/tls/relay-test-ca.pem");
        const LEAF: &str = include_str!("../tests/fixtures/tls/relay-test-leaf.pem");
        const LEAF_KEY: &str = include_str!("../tests/fixtures/tls/relay-test-leaf-key.pem");
        /// Signed by the CA for relay.invalid and 127.0.0.2.
        const WRONG_HOST_LEAF: &str =
            include_str!("../tests/fixtures/tls/relay-test-wrong-host-leaf.pem");
        /// Signed by another key under the CA's name.
        const IMPOSTOR_LEAF: &str =
            include_str!("../tests/fixtures/tls/relay-test-impostor-leaf.pem");

        /// Serves one TLS connection and answers 401. Hands back the request
        /// it read, or `None` when the client refused the handshake.
        fn answer_once(leaf: &str) -> (u16, thread::JoinHandle<Option<String>>) {
            let leaf = CertificateDer::from_pem_slice(leaf.as_bytes()).expect("test leaf");
            let key = PrivateKeyDer::from_pem_slice(LEAF_KEY.as_bytes()).expect("test key");
            let server = ServerConfig::builder().with_no_client_auth();
            let server = Arc::new(server.with_single_cert(vec![leaf], key).unwrap());
            let listener = TcpListener::bind("127.0.0.1:0").expect("TLS listener");
            let port = listener.local_addr().expect("TLS address").port();
            let handle = thread::spawn(move || {
                let (stream, _) = listener.accept().expect("TLS accept");
                let connection = ServerConnection::new(server).expect("TLS connection");
                let mut stream = StreamOwned::new(connection, stream);
                let mut request = [0_u8; 4096];
                let read = stream.read(&mut request).ok().filter(|read| *read > 0)?;
                let answer = "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n";
                stream.write_all(answer.as_bytes()).ok()?;
                stream.flush().ok()?;
                let request = String::from_utf8_lossy(&request[..read]);
                Some(request.to_ascii_lowercase())
            });
            (port, handle)
        }

        /// The request's outcome, and what the server read of it.
        type Probe = (Result<(), RelayError>, Option<String>);

        /// Probes a server presenting `leaf` through `connect`'s transport.
        fn probe(leaf: &str, connect: impl FnOnce(String) -> HttpRelayTransport) -> Probe {
            let (port, server) = answer_once(leaf);
            let transport = connect(format!("https://127.0.0.1:{port}"));
            let outcome = transport.probe(ProbeRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
            });
            let request = server.join().expect("TLS server thread");
            (outcome.map(drop), request)
        }

        fn trusting_the_test_ca(base_url: String) -> HttpRelayTransport {
            HttpRelayTransport::new_with_test_ca_for_tests(base_url, "token", CA.as_bytes())
                .expect("test CA transport")
        }

        /// A refusal is a failed request whose bearer never reached the
        /// server. Which error names it depends on the platform's TLS stack.
        fn assert_refused((outcome, request): Probe, case: &str) {
            assert!(outcome.is_err(), "{case} was accepted");
            assert_eq!(request, None, "{case} received the bearer");
        }

        #[test]
        fn trusts_the_test_ca_and_still_verifies_the_server() {
            let (outcome, request) = probe(LEAF, trusting_the_test_ca);
            assert_eq!(outcome, Err(RelayError::Unauthorized));
            let request = request.expect("the test CA's server was refused");
            assert!(request.contains("authorization: bearer token"));

            let wrong_host = probe(WRONG_HOST_LEAF, trusting_the_test_ca);
            assert_refused(wrong_host, "a leaf for another address");
            let impostor = probe(IMPOSTOR_LEAF, trusting_the_test_ca);
            assert_refused(impostor, "a leaf the CA did not sign");
        }

        #[test]
        fn the_production_constructor_refuses_the_test_ca() {
            let production = |base_url: String| HttpRelayTransport::new(base_url, "token").unwrap();
            assert_refused(probe(LEAF, production), "the test CA's leaf");
        }

        #[test]
        fn requires_loopback_https_one_certificate_and_no_redirects() {
            let ca_pem = CA.as_bytes();
            let transport =
                HttpRelayTransport::new_with_test_ca_for_tests("https://[::1]:1", "token", ca_pem)
                    .expect("IPv6 loopback");
            let config = transport.agent.config();
            assert!(config.https_only());
            assert_eq!(config.max_redirects(), 0);
            assert!(!config.tls_config().disable_verification());
            let roots = config.tls_config().root_certs();
            assert!(
                matches!(roots, ureq::tls::RootCerts::Specific(roots) if roots.len() == 1),
                "the transport must trust the test CA alone, not the WebPKI roots"
            );

            for (base_url, token) in [
                ("http://127.0.0.1:1", "token"),
                ("https://localhost:1", "token"),
                ("https://10.0.0.1:1", "token"),
                ("https://example.com", "token"),
                ("https://127.0.0.1:1", ""),
            ] {
                assert!(
                    HttpRelayTransport::new_with_test_ca_for_tests(base_url, token, ca_pem)
                        .is_err(),
                    "{base_url} with token {token:?} must not reach the test CA transport"
                );
            }

            let key_pem = LEAF_KEY.as_bytes();
            let base_url = "https://127.0.0.1:1";
            for malformed in [
                Vec::new(),
                b"not a certificate".to_vec(),
                key_pem.to_vec(),
                [ca_pem, key_pem].concat(),
                [ca_pem, ca_pem].concat(),
            ] {
                assert!(
                    HttpRelayTransport::new_with_test_ca_for_tests(base_url, "token", &malformed)
                        .is_err(),
                    "a CA file that is not exactly one certificate must be refused"
                );
            }
        }
    }

    // The desktop names a partition "Server unreachable". A lookup that found
    // no address read as a bad request, so it reached a person as an
    // unknown failure.
    #[test]
    fn failures_that_never_reach_the_server_are_partitions() {
        for error in [
            ureq::Error::ConnectionFailed,
            ureq::Error::HostNotFound,
            ureq::Error::Io(std::io::Error::from(std::io::ErrorKind::NotFound)),
        ] {
            assert_eq!(map_transport_error(error), RelayError::Partitioned);
        }
    }

    // A server that is down behind a proxy is as unreachable as one that
    // refuses the connection. A refusal with the relay's own code is not.
    #[test]
    fn a_proxy_that_cannot_reach_the_relay_is_a_partition() {
        for status in [502, 503, 504] {
            assert_eq!(
                classify_http_error(status, None, RequestContext::Workspace),
                RelayError::Partitioned
            );
        }
        assert_eq!(
            classify_http_error(503, Some("server_busy"), RequestContext::Workspace),
            RelayError::ServerBusy
        );
        assert_eq!(
            classify_http_error(500, None, RequestContext::Workspace),
            RelayError::ServerInternal
        );
    }
}
