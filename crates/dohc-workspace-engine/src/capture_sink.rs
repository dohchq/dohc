//! Files-reconcile adapter over the actor-owned capture primitives.

use dohc_engine_collab::LeaseRegistry;
use dohc_engine_crypto::{SecretDataKey, create_key_file, load_key_file};
use dohc_engine_domain::{AutomationClaim, CaptureManifestSeedEntry, DomainError};
use dohc_engine_files::folder_names::only_respells;
use dohc_engine_files::media::{is_text_media_type, media_type_for_path};
use dohc_engine_files::policy::{
    PathClassification, classify_engine_file_path, classify_engine_file_path_normalized,
};
use dohc_engine_files::{
    AbsenceProbe, BatchIngestResult, CaptureError, CaptureOp, CaptureSink, IngestOutcome,
    IngestReason, MAX_CAPTURE_BINARY_BYTES, MAX_CAPTURE_SECRET_BYTES, MAX_CAPTURE_TEXT_BYTES,
    MoveOutcome, MovePair, RespelledRetire, Respelling, RetireOutcome, ScanBounds, StatHintEntry,
    StdAbsenceProbe, move_apart, outgrows_history, stored_spelling, stored_under_other_spelling,
};
use dohc_engine_runtime::actor::{CapturePlacementPath, FileHead};
use dohc_engine_runtime::search::{
    FilesPolicyRule, SearchPolicySnapshot, read_engine_search_policy, resolve_effective_policy,
};
use dohc_engine_runtime::{
    ActorHandle, CaptureBatchReads, CaptureIngest, CaptureIngestBinary, CaptureMove,
    CaptureMoveKind, CaptureMoveOutcome, CaptureMoveRefusal, CaptureReader, CaptureRetire,
    CaptureSecret, CaptureSecretRetire, CollectionReconciliation, MAX_CAPTURE_INGEST_BATCH_BYTES,
    MAX_CAPTURE_INGEST_BATCH_OPS, NoFaults, RuntimeError, WorkspaceRootGuard,
};
use dohc_engine_storage::hex_sha256;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

/// The encrypted store validates origins against the TS `WRITE_ORIGINS` set,
/// which has no "capture" entry; the TS capture path writes secrets with
/// origin "local-file" — mirrored here.
const SECRET_CAPTURE_ORIGIN: &str = "local-file";
const READ_FAILED: CaptureError = CaptureError {
    reason: "capture disk read failed",
};
const INGEST_FAILED: CaptureError = CaptureError {
    reason: "capture text ingest failed",
};
const BINARY_INGEST_FAILED: CaptureError = CaptureError {
    reason: "capture binary ingest failed",
};
/// A respelled path's retire that must wait, as while an editor holds it.
const RESPELLED_RETIRE_WAITS: CaptureError = CaptureError {
    reason: "respelled-retire-waits",
};
const RENAME_FAILED: CaptureError = CaptureError {
    reason: "capture rename failed",
};
/// A live page keeps its name in History for as long as it is shared, a large
/// file dohc keeps can't take a name for text, and no file takes a name History
/// can't store.
const KEEPS_OLD_NAME: CaptureError = CaptureError {
    reason: "rename-refused-for-this-file",
};
const RETIRE_FAILED: CaptureError = CaptureError {
    reason: "capture retire failed",
};
/// A deleted file's retire that waits for the document session holding it.
const RETIRE_HELD: CaptureError = CaptureError {
    reason: "retire-held-by-live-session",
};
const ESCAPES_ROOT: CaptureError = CaptureError {
    reason: "capture path did not resolve through real ancestors inside the workspace root",
};
const RETIRE_RACED: CaptureError = CaptureError {
    reason: "retire refused: a regular file reappeared at the path",
};
const SECRET_INGEST_FAILED: CaptureError = CaptureError {
    reason: "capture secret ingest failed",
};
const SECRET_RETIRE_FAILED: CaptureError = CaptureError {
    reason: "capture secret retire failed",
};
/// The workspace key could not be loaded or created — a transient/config
/// failure, kept dirty for retry (never silently dropping secret capture).
const POLICY_UNAVAILABLE: CaptureError = CaptureError {
    reason: "files.toml unavailable: ownership unknown, holding for retry",
};
const SECRET_KEY_UNAVAILABLE: CaptureError = CaptureError {
    reason: "workspace secret key unavailable",
};
const _: () = assert!(MAX_CAPTURE_SECRET_BYTES == dohc_engine_domain::MAX_SECRET_FILE_BYTES as u64);
/// Secure file preparation is I/O-bound on Windows. Eight readers saturate
/// that syscall path on the launch profile without competing with the actor's
/// serialized database writer.
const MAX_ADDED_TEXT_PREPARE_WORKERS: usize = 8;

mod busy_retry;
use busy_retry::CaptureBatchRetry;

#[derive(Clone, Default)]
pub struct CaptureProvenance {
    pub summary: Option<String>,
    pub correlation_id: Option<String>,
    /// The correlation id of the workspace's unfinished first import. A path
    /// capture has never recorded joins it instead of this pass.
    pub first_import: Option<String>,
    /// A rescan's paths that no pass has recorded yet. They keep its label
    /// instead of this pass's.
    pub carried: Option<Arc<CarriedPass>>,
}

/// The label and group of a rescan, and the paths it found that no pass has
/// recorded yet.
#[derive(Clone)]
pub struct CarriedPass {
    pub summary: Option<String>,
    pub correlation_id: Option<String>,
    pub paths: BTreeSet<String>,
}

pub(crate) const FIRST_IMPORT_SUMMARY: &str = "Added existing files";

impl CaptureProvenance {
    /// The pass whose label a capture of `path` records.
    fn for_path(&self, path: &str) -> Self {
        match self.carried.as_deref() {
            Some(pass) if pass.paths.contains(path) => Self {
                summary: pass.summary.clone(),
                correlation_id: pass.correlation_id.clone(),
                first_import: self.first_import.clone(),
                carried: None,
            },
            _ => self.clone(),
        }
    }

    /// What a capture of a path records. An `Added` path has no manifest
    /// entry, so capture never recorded it. Nothing stored tells a file the
    /// import found from one created while it runs, so a file created while
    /// the import is unfinished also gets the import label.
    fn for_ingest(&self, reason: IngestReason) -> Self {
        match (&self.first_import, reason) {
            (Some(import), IngestReason::Added) => Self {
                summary: Some(FIRST_IMPORT_SUMMARY.to_owned()),
                correlation_id: Some(import.clone()),
                first_import: None,
                carried: None,
            },
            _ => Self {
                summary: self.summary.clone(),
                correlation_id: self.correlation_id.clone(),
                first_import: None,
                carried: None,
            },
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DeferredWrite {
    sha256: String,
    author_json: Option<String>,
}

pub(crate) type DeferredWrites = BTreeMap<String, DeferredWrite>;

/// Single-shot identities of daemon-materialized Y.Doc projections. Capture
/// consumes a matching `(workspace, path, sha)` observation instead of
/// claiming the just-settled head as a new external edit.
#[derive(Clone, Default)]
pub struct SelfWriteSuppression {
    /// Root-path scope prefixed onto every workspace key. The registry is
    /// process-global (multi-service suppression), but two roots can carry
    /// the same workspaceId — an unscoped key would let root A's settle
    /// swallow root B's genuine capture of identical bytes. The global
    /// instance has an empty scope; per-workspace users hold a
    /// [`Self::scoped`] view sharing the same map.
    scope: String,
    /// Per (scoped workspace, path): the ordered pending settle identities.
    /// Two settles can land before capture consumes the first watcher
    /// event; a single-slot map would let the first `Changed` consume the
    /// second sha as a mismatch and ingest the daemon's own write as
    /// external.
    entries: Arc<Mutex<PendingWriteIdentities>>,
}

/// (scoped workspace, path) → ordered pending settle shas.
type PendingWriteIdentities = HashMap<(String, String), Vec<String>>;

impl SelfWriteSuppression {
    /// A view over the same shared registry whose keys are prefixed with
    /// the workspace root, so identical workspace ids under different roots
    /// cannot collide.
    pub fn scoped(&self, root: &std::path::Path) -> SelfWriteSuppression {
        SelfWriteSuppression {
            scope: root.to_string_lossy().into_owned(),
            entries: Arc::clone(&self.entries),
        }
    }

    fn scoped_workspace(&self, workspace_id: &str) -> String {
        // NUL never appears in a path or workspace id — an unambiguous join.
        format!("{}{}{workspace_id}", self.scope, char::from(0))
    }

    pub fn record(&self, workspace_id: &str, path: &str, sha256: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            entries
                .entry((self.scoped_workspace(workspace_id), path.to_owned()))
                .or_default()
                .push(sha256.to_owned());
        }
    }

    /// Consume on a `Changed` TEXT observation: when the observed sha
    /// matches a pending identity, that identity and every earlier one is
    /// removed (their events were coalesced/superseded) and the observation
    /// suppresses. A non-matching observation is an external edit — every
    /// pending identity clears (none may survive to suppress a later revert)
    /// and the observation ingests.
    fn consume(&self, workspace_id: &str, path: &str, sha256: &str) -> bool {
        let Ok(mut entries) = self.entries.lock() else {
            return false;
        };
        let key = (self.scoped_workspace(workspace_id), path.to_owned());
        let Some(pending) = entries.get_mut(&key) else {
            return false;
        };
        let suppressed = match pending.iter().position(|recorded| recorded == sha256) {
            Some(index) => {
                pending.drain(..=index);
                true
            }
            None => {
                pending.clear();
                false
            }
        };
        if pending.is_empty() {
            entries.remove(&key);
        }
        suppressed
    }

    /// Whether any write of dohc's in this workspace still has an identity.
    pub(crate) fn any_pending(&self, workspace_id: &str) -> bool {
        let scoped = self.scoped_workspace(workspace_id);
        self.entries
            .lock()
            .is_ok_and(|entries| entries.keys().any(|(workspace, _)| *workspace == scoped))
    }

    /// Forget the writes a new layer's first look found in place. Only a file
    /// that differs from the seed consumes an identity, and one left over would
    /// later drop the same text as dohc's own when someone puts it back. `seen`
    /// is the text the look has for each file, in path order: a path's last
    /// identity with that hash goes, and every earlier one. A later one stays,
    /// since the look may predate that write. Call this between writes
    /// ([`ActorHandle::between_writes`]): one still under way must keep its
    /// identity and those of the writes before it.
    pub(crate) fn found_in_place(&self, workspace_id: &str, seen: &[StatHintEntry]) {
        let scoped = self.scoped_workspace(workspace_id);
        if let Ok(mut entries) = self.entries.lock() {
            entries.retain(|(workspace, path), pending| {
                if *workspace == scoped
                    && let Ok(at) = seen.binary_search_by(|entry| entry.path.cmp(path))
                    && let Some(index) = pending.iter().rposition(|sha| *sha == seen[at].sha256)
                {
                    pending.drain(..=index);
                }
                !pending.is_empty()
            });
        }
    }

    /// Clear every pending identity for a path — a `Changed` observation
    /// that resolves to non-text (binary/untracked/over-cap) means the path
    /// is no longer daemon-settled text; stale identities must not survive
    /// to suppress a later revert.
    fn clear_path(&self, workspace_id: &str, path: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.remove(&(self.scoped_workspace(workspace_id), path.to_owned()));
        }
    }

    /// Forget every entry for a workspace — called when the workspace closes
    /// or its handle is evicted; the registry outlives workspaces.
    pub fn clear_workspace(&self, workspace_id: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            let scoped = self.scoped_workspace(workspace_id);
            entries.retain(|(workspace, _), _| workspace != &scoped);
        }
    }
}

impl dohc_engine_runtime::SelfWriteRecorder for SelfWriteSuppression {
    fn record(&self, workspace_id: &str, path: &str, sha256: &str) {
        SelfWriteSuppression::record(self, workspace_id, path, sha256);
    }

    fn forget(&self, workspace_id: &str, path: &str) {
        self.clear_path(workspace_id, path);
    }

    fn retract(&self, workspace_id: &str, path: &str, sha256: &str) {
        // Remove one matching identity (the failed settle's own) — every
        // other pending settle's entry must survive a stale retract.
        if let Ok(mut entries) = self.entries.lock() {
            let key = (self.scoped_workspace(workspace_id), path.to_owned());
            if let Some(pending) = entries.get_mut(&key) {
                if let Some(index) = pending.iter().rposition(|recorded| recorded == sha256) {
                    pending.remove(index);
                }
                if pending.is_empty() {
                    entries.remove(&key);
                }
            }
        }
    }
}

/// The physical directory selected for one reconcile generation.
///
/// A canonical pathname is not an identity: the original root can be renamed
/// and a different directory created at the same pathname. The file id closes
/// that gap. On Unix the open directory handle pins the inode so its number
/// cannot be recycled while this binding is live; Windows file ids do not need
/// that pin, and an open directory handle would prevent the replacement this
/// guard must detect.
pub(crate) struct CapturedRoot {
    canonical_path: PathBuf,
    identity: file_id::FileId,
    #[cfg(unix)]
    _pin: File,
}

impl WorkspaceRootGuard for CapturedRoot {
    fn validate(&self, root_dir: &Path) -> Result<(), RuntimeError> {
        self.still_names(root_dir)
            .then_some(())
            .ok_or(RuntimeError::Identity {
                reason: "workspace root changed during capture",
                source: None,
            })
    }
}

impl CapturedRoot {
    #[cfg(unix)]
    pub(crate) fn bind(root: &Path) -> Result<Self, CaptureError> {
        use std::os::unix::fs::MetadataExt;

        let canonical_path = root.canonicalize().map_err(|_| ESCAPES_ROOT)?;
        let pin = File::open(&canonical_path).map_err(|_| ESCAPES_ROOT)?;
        let metadata = pin.metadata().map_err(|_| ESCAPES_ROOT)?;
        if !metadata.is_dir() {
            return Err(ESCAPES_ROOT);
        }
        Ok(CapturedRoot {
            canonical_path,
            identity: file_id::FileId::new_inode(metadata.dev(), metadata.ino()),
            _pin: pin,
        })
    }

    #[cfg(not(unix))]
    pub(crate) fn bind(root: &Path) -> Result<Self, CaptureError> {
        let canonical_path = root.canonicalize().map_err(|_| ESCAPES_ROOT)?;
        if !canonical_path
            .metadata()
            .map_err(|_| ESCAPES_ROOT)?
            .is_dir()
        {
            return Err(ESCAPES_ROOT);
        }
        let identity = file_id::get_file_id(&canonical_path).map_err(|_| ESCAPES_ROOT)?;
        Ok(CapturedRoot {
            canonical_path,
            identity,
        })
    }

    fn still_names(&self, root: &Path) -> bool {
        file_id::get_file_id(root).is_ok_and(|current| current == self.identity)
    }
}

/// Bridges a files-crate reconcile plan to the actor's domain capture writes.
///
/// The capture driver constructs one per reconcile run and supplies the
/// active version and capture-time provenance; `.dohc/files.toml` is read once at construction, matching
/// the one-policy-snapshot-per-task rule in the TS capture path.
pub struct StoreCaptureSink {
    batch_retry: CaptureBatchRetry,
    actor: ActorHandle,
    reader: std::cell::RefCell<CaptureReader>,
    leases: LeaseRegistry,
    workspace_id: String,
    version_id: String,
    shadow_root: PathBuf,
    /// The root binding is stable for one reconcile generation. Every bind
    /// failure rejects this generation; a later rescan builds a fresh sink and
    /// takes its policy snapshot from the directory it actually binds.
    captured_root: Result<Arc<CapturedRoot>, CaptureError>,
    now_ms: i64,
    author_json: Option<String>,
    deferred_writes: std::cell::RefCell<DeferredWrites>,
    search_policy: Arc<SearchPolicySnapshot>,
    files_policy: PolicyState,
    /// Set when any op this run was held on an unavailable policy. The driver
    /// reads it after the apply to arm its policy-recovery trigger — a
    /// deterministic signal from the exact decision point, immune to the
    /// blip being over before any re-read could observe it.
    policy_held: std::cell::Cell<bool>,
    /// Automation claims this run's captures and reconciliations inserted.
    /// The driver announces them after the run.
    automation_claims: std::cell::RefCell<Vec<AutomationClaim>>,
    pending_placement_paths: std::cell::RefCell<Vec<CapturePlacementPath>>,
    pub(crate) unchanged_non_ownable: BTreeSet<String>,
    /// Files past the size History keeps, whose older version it still has.
    pub(crate) outgrown: BTreeSet<String>,
    /// See [`dohc_engine_files::ReconcilePlan::outgrown_from`].
    pub(crate) outgrown_from: BTreeMap<String, String>,
    /// New spellings of files History had, whose old name this run retired.
    respelled: BTreeSet<String>,
    /// Lazily loaded-or-created on the first secret capture (TS parity:
    /// `loadSecretDataKey` create branch) so workspaces without secrets never
    /// mint a key file.
    secret_key: Option<SecretDataKey>,
    /// Why this run's last attempt to load or create the key failed.
    secret_key_failure: Option<SecretKeyFailure>,
    self_writes: SelfWriteSuppression,
    provenance: CaptureProvenance,
}

/// Why the workspace's secret key is unavailable, as a stable code. Never
/// built from key material.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SecretKeyFailure {
    /// The key file or its folder failed a crypto check, such as
    /// `volume-shares-new-files` or `key-corrupt`.
    Crypto(&'static str),
    /// History holds protected files, but the key file is gone, so a new key
    /// would leave them unreadable.
    Missing,
    /// The store couldn't say whether History holds protected files. A busy
    /// store, not a fact about the key.
    StoreCheck,
}

impl SecretKeyFailure {
    /// The code a person's words are chosen by, or `None` for a transient
    /// store failure that names nothing about the key.
    pub(crate) fn code(self) -> Option<&'static str> {
        match self {
            Self::Crypto(code) => Some(code),
            Self::Missing => Some("key-missing"),
            Self::StoreCheck => None,
        }
    }
}

/// What a capture run learned about the workspace's secret key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SecretKeyHealth {
    /// No protected file needed the key this run.
    Untried,
    Loaded,
    Unavailable(SecretKeyFailure),
}

pub(crate) struct StoreCaptureSinkParams {
    pub(crate) actor: ActorHandle,
    pub(crate) cancel: dohc_engine_files::CancellationToken,
    pub(crate) workspace_id: String,
    pub(crate) version_id: String,
    pub(crate) shadow_root: PathBuf,
    /// Bind before construction. A failed binding rejects this sink's generation.
    pub(crate) captured_root: Result<Arc<CapturedRoot>, CaptureError>,
    pub(crate) now_ms: i64,
    pub(crate) author_json: Option<String>,
    pub(crate) leases: LeaseRegistry,
    pub(crate) self_writes: SelfWriteSuppression,
    pub(crate) provenance: CaptureProvenance,
}

#[cfg(test)]
pub(crate) fn bound_sink_params(
    actor: ActorHandle,
    workspace_id: &str,
    version_id: &str,
    shadow_root: impl Into<PathBuf>,
    now_ms: i64,
) -> StoreCaptureSinkParams {
    let shadow_root = shadow_root.into();
    let captured_root = CapturedRoot::bind(&shadow_root).map(Arc::new);
    StoreCaptureSinkParams {
        cancel: dohc_engine_files::CancellationToken::new(),
        actor,
        workspace_id: workspace_id.to_owned(),
        version_id: version_id.to_owned(),
        shadow_root,
        captured_root,
        now_ms,
        author_json: None,
        leases: LeaseRegistry::new(),
        self_writes: SelfWriteSuppression::default(),
        provenance: CaptureProvenance::default(),
    }
}

/// Capture's view of `.dohc/files.toml`, split by why there are no rules.
#[derive(Clone, PartialEq)]
pub(crate) enum PolicyState {
    /// A real answer: absent (default policy), parsed rules, or a malformed
    /// file. A malformed file lands here as `Known(None)`: writes are never
    /// dropped for a bad policy, and search is where a broken policy fails
    /// closed.
    Known(Option<Vec<FilesPolicyRule>>),
    /// The file uses an unsupported version or could not be read (IO error, symlink refusal,
    /// oversize — possibly a transient editor lock). The narrowing set is
    /// unknown: falling back to floor-only would durably capture paths the
    /// user may have excluded, and the policy-retire branch would delete
    /// heads the policy may still track. Policy-dependent ops hold instead —
    /// fail, stay dirty, retry next cycle — mirroring the driver's
    /// unknown-fingerprint debounce hold.
    Unavailable,
}

impl StoreCaptureSink {
    pub(crate) fn new(params: StoreCaptureSinkParams) -> Self {
        let StoreCaptureSinkParams {
            cancel,
            actor,
            workspace_id,
            version_id,
            shadow_root,
            captured_root,
            now_ms,
            author_json,
            leases,
            self_writes,
            provenance,
        } = params;
        // `.dohc/files.toml` can only narrow engine ownership below the hard
        // floor. Unreadable and unsupported policies hold capture;
        // malformed policies keep capture floor-only.
        let snapshot = Arc::new(read_engine_search_policy(&shadow_root));
        let files_policy = if snapshot.holds_file_capture() {
            PolicyState::Unavailable
        } else {
            PolicyState::Known(snapshot.files_policy.clone())
        };
        StoreCaptureSink {
            batch_retry: CaptureBatchRetry::new(cancel, actor.checkpoint_cycle()),
            actor,
            reader: std::cell::RefCell::default(),
            leases,
            workspace_id,
            version_id,
            shadow_root,
            captured_root,
            now_ms,
            author_json,
            search_policy: snapshot,
            deferred_writes: std::cell::RefCell::new(DeferredWrites::new()),
            files_policy,
            policy_held: std::cell::Cell::new(false),
            automation_claims: std::cell::RefCell::new(Vec::new()),
            pending_placement_paths: std::cell::RefCell::new(Vec::new()),
            unchanged_non_ownable: BTreeSet::new(),
            outgrown: BTreeSet::new(),
            outgrown_from: BTreeMap::new(),
            respelled: BTreeSet::new(),
            secret_key: None,
            secret_key_failure: None,
            self_writes,
            provenance,
        }
    }

    pub(crate) fn secret_key_health(&self) -> SecretKeyHealth {
        match (&self.secret_key, self.secret_key_failure) {
            (Some(_), _) => SecretKeyHealth::Loaded,
            (None, Some(failure)) => SecretKeyHealth::Unavailable(failure),
            (None, None) => SecretKeyHealth::Untried,
        }
    }

    pub(crate) fn set_deferred_writes(&mut self, writes: DeferredWrites) {
        *self.deferred_writes.get_mut() = writes;
    }

    pub(crate) fn take_deferred_writes(&mut self) -> DeferredWrites {
        std::mem::take(self.deferred_writes.get_mut())
    }

    fn author_for_write(&self, path: &str, sha256: &str) -> Option<String> {
        match self.deferred_writes.borrow().get(path) {
            Some(waiting) if waiting.sha256 == sha256 => waiting.author_json.clone(),
            _ => self.author_json.clone(),
        }
    }

    fn remember_deferred_write(&self, path: &str, sha256: &str) {
        let author_json = self.author_for_write(path, sha256);
        self.deferred_writes.borrow_mut().insert(
            path.to_owned(),
            DeferredWrite {
                sha256: sha256.to_owned(),
                author_json,
            },
        );
    }

    #[cfg(test)]
    pub(crate) fn set_batch_wait_for_test(
        &mut self,
        wait: impl Fn(std::time::Duration) + Send + 'static,
    ) {
        self.batch_retry.wait = Some(Box::new(wait));
    }

    fn captured_root(&self) -> Result<&CapturedRoot, CaptureError> {
        let root = self.captured_root.as_deref().map_err(|error| *error)?;
        root.still_names(&self.shadow_root)
            .then_some(root)
            .ok_or(ESCAPES_ROOT)
    }

    fn canonical_shadow_root(&self) -> Result<&Path, CaptureError> {
        self.captured_root()
            .map(|root| root.canonical_path.as_path())
    }

    fn require_captured_root(&self) -> Result<(), CaptureError> {
        self.captured_root().map(|_| ())
    }

    fn root_guard(&self) -> Result<Arc<dyn WorkspaceRootGuard>, CaptureError> {
        match &self.captured_root {
            Ok(root) if root.still_names(&self.shadow_root) => {
                let root = Arc::clone(root);
                Ok(root)
            }
            Ok(_) => Err(ESCAPES_ROOT),
            Err(error) => Err(*error),
        }
    }

    fn path_containment(&self, rel_path: &str) -> Containment {
        if self
            .captured_root
            .as_ref()
            .is_ok_and(|root| !root.still_names(&self.shadow_root))
        {
            return Containment::Escaped;
        }
        path_containment_with_root(&self.shadow_root, rel_path, || self.canonical_shadow_root())
    }

    fn ensure_secret_key(&mut self) -> Result<&SecretDataKey, CaptureError> {
        if self.secret_key.is_none() {
            let mut failed = None;
            let key = self.load_or_create_secret_key(&mut failed);
            if failed.is_some() {
                self.secret_key_failure = failed;
            }
            self.secret_key = Some(key?);
        }
        Ok(self.secret_key.as_ref().expect("key just ensured"))
    }

    /// Load the key, or create it when History holds no protected file.
    /// Records in `failed` why the key is unavailable.
    fn load_or_create_secret_key(
        &self,
        failed: &mut Option<SecretKeyFailure>,
    ) -> Result<SecretDataKey, CaptureError> {
        let mut unavailable = |failure| {
            *failed = Some(failure);
            SECRET_KEY_UNAVAILABLE
        };
        let crypto =
            |error: dohc_engine_crypto::CryptoError| SecretKeyFailure::Crypto(error.code());
        // Key I/O is workspace-scoped state, not a best-effort read. Check
        // the physical root before and after every path-based operation so
        // a renamed-and-recreated workspace cannot supply or receive this
        // workspace's encryption key.
        self.require_captured_root()?;
        let loaded =
            load_key_file(self.actor.store_folder()).map_err(|error| unavailable(crypto(error)))?;
        self.require_captured_root()?;
        if let Some(key) = loaded {
            return Ok(key);
        }
        // Never mint over existing encrypted state: a missing key
        // file with live secret rows (a backup restored without
        // the key, an accidental deletion) must fail closed and
        // stay dirty for retry — silently minting would strand
        // the whole history under a fresh key (TS parity:
        // `loadSecretDataKey` checks protected rows first).
        let has_state = self
            .actor
            .secret_state_exists_blocking(self.workspace_id.clone())
            .map_err(|_| unavailable(SecretKeyFailure::StoreCheck))?;
        if has_state {
            return Err(unavailable(SecretKeyFailure::Missing));
        }
        self.require_captured_root()?;
        let key = create_key_file(self.actor.store_folder())
            .map_err(|error| unavailable(crypto(error)))?;
        self.require_captured_root()?;
        Ok(key)
    }

    /// Whether any op this run was held on an unavailable policy.
    pub fn policy_held(&self) -> bool {
        self.policy_held.get()
    }

    /// The rules this sink read when it was built.
    pub(crate) fn files_policy(&self) -> &PolicyState {
        &self.files_policy
    }

    /// The provenance this sink records with.
    pub(crate) fn provenance_mut(&mut self) -> &mut CaptureProvenance {
        &mut self.provenance
    }

    /// Take paths whose committed observations need a placement drain.
    pub(crate) fn take_pending_placement_paths(&self) -> Vec<CapturePlacementPath> {
        self.pending_placement_paths.take()
    }

    /// Take the automation claims this run inserted so far.
    pub(crate) fn take_automation_claims(&self) -> Vec<AutomationClaim> {
        self.automation_claims.take()
    }

    /// Refresh collection detection and record bindings after a clean capture
    /// pass. Adoption uses the runtime's ordinary Y.Doc update + settle path,
    /// including durable replication journaling and self-write suppression.
    pub(crate) fn reconcile_collections_observed(
        &self,
        committed: Option<dohc_engine_runtime::actor::CollectionCommitListener>,
    ) -> Result<CollectionReconciliation, RuntimeError> {
        let root_guard = self.root_guard().map_err(|_| RuntimeError::Identity {
            reason: "workspace root changed during capture",
            source: None,
        })?;
        self.actor.reconcile_collections_blocking_guarded(
            self.workspace_id.clone(),
            self.version_id.clone(),
            self.shadow_root.clone(),
            self.leases.clone(),
            Arc::new(self.self_writes.clone()),
            self.now_ms,
            Arc::new(NoFaults),
            root_guard,
            committed,
        )
    }

    /// Check only the changed collection records offered by this capture
    /// pass. The actor compares their now-durable canonical Markdown against
    /// the existing id binding before the driver schedules reconciliation.
    pub(crate) fn collection_record_id_mismatch(
        &self,
        paths: Vec<String>,
    ) -> Result<bool, RuntimeError> {
        self.actor.collection_record_id_mismatch_blocking(
            self.workspace_id.clone(),
            self.version_id.clone(),
            paths,
        )
    }

    fn policy_tracks(&self, path: &str) -> Result<bool, CaptureError> {
        if dohc_engine_files::is_access_marker(path) {
            return Ok(true);
        }
        match &self.files_policy {
            PolicyState::Known(None) => Ok(true),
            PolicyState::Known(Some(rules)) => {
                Ok(resolve_effective_policy(path, Some(rules.as_slice()), None).tracked)
            }
            // Unknown narrowing: neither capture (may widen over an
            // exclusion) nor retire (may destroy a tracked head). Hold.
            PolicyState::Unavailable => {
                self.policy_held.set(true);
                Err(POLICY_UNAVAILABLE)
            }
        }
    }

    /// Whether the policy, which tracks `path`, also lets capture record a file
    /// History doesn't have there yet.
    fn policy_admits_new_file(&self, path: &str) -> bool {
        dohc_engine_files::is_access_marker(path) || self.search_policy.admits_new_file(path)
    }

    /// [`Self::read_current`] of a move's new path. It reads as absent once
    /// the path names another file than the one the scan found there, or
    /// that file changed.
    fn read_moved(&self, pair: &MovePair) -> Result<CurrentContent, CaptureError> {
        let unread = pair.sha256.is_empty();
        self.read_current(&pair.to, &pair.media_type, &pair.from, Some(pair), unread)
    }

    /// Re-read the current disk state for a planned ingest, mirroring the TS
    /// oracle's `readDiskTextState`: lstat-refuse symlink leaves, route by
    /// media type before UTF-8 sniffing, and apply the text/binary caps. The
    /// reopen itself must not follow symlinks (a swap between the lstat and
    /// the open would otherwise read outside the workspace), and a symlinked
    /// ancestor directory must not carry the read off-root.
    ///
    /// Race coverage, honestly stated: the LEAF swap race is closed (the
    /// no-follow open is bound to the descriptor), an at-rest symlinked
    /// ancestor is refused by the pre-open containment check, and an ancestor
    /// swapped mid-window is caught by the POST-open recheck
    /// ([`verify_opened_containment`]): the re-canonicalize sees the swapped
    /// link, and on Unix a swap-BACK is additionally caught by comparing the
    /// descriptor's (dev, ino) against the re-resolved path. The Windows
    /// residual is a double-swap timed inside the open window (needs symlink
    /// privilege; identity-by-handle needs APIs std does not expose) —
    /// candidate hardening for the composition driver.
    ///
    /// `tracked_as` is the path History has the file at, and `unread` is a
    /// file the scan left unread for its size.
    fn read_current(
        &self,
        path: &str,
        media_type: &str,
        tracked_as: &str,
        moved: Option<&MovePair>,
        unread: bool,
    ) -> Result<CurrentContent, CaptureError> {
        match self.path_containment(path) {
            Containment::Contained => {}
            Containment::Absent => return Ok(CurrentContent::Absent),
            Containment::Escaped => return Err(ESCAPES_ROOT),
        }
        let captured_root = self.captured_root()?;
        let content = read_contained_current(
            &self.shadow_root,
            &captured_root.canonical_path,
            path,
            media_type,
            moved,
            || {
                // The scan leaves a file past its own limit unread, one dohc
                // keeps at a large size too.
                if unread {
                    return Ok(false);
                }
                self.actor
                    .captures_large_file_blocking(
                        self.workspace_id.clone(),
                        self.version_id.clone(),
                        tracked_as.to_owned(),
                    )
                    .map_err(|_| READ_FAILED)
            },
        )?;
        captured_root
            .still_names(&self.shadow_root)
            .then_some(content)
            .ok_or(ESCAPES_ROOT)
    }

    // The blocking actor calls below carry no timeout. The capture driver runs
    // this sink on its own thread and cancels between operations, not inside
    // one.
    fn ingest_text(
        &self,
        path: &str,
        text: String,
        sha256: &str,
        claim_foreign_head: bool,
        provenance: CaptureProvenance,
    ) -> Result<DomainIngest, CaptureError> {
        let captured_root = self.captured_root()?;
        let input = CaptureIngest {
            workspace_id: self.workspace_id.clone(),
            version_id: self.version_id.clone(),
            path: path.to_owned(),
            text,
            metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
            metadata_summary: provenance.summary,
            metadata_correlation_id: provenance.correlation_id,
            author_json: self.author_for_write(path, sha256),
            now_ms: self.now_ms,
            request_id: None,
            claim_foreign_head,
        };
        let result = self.batch_retry.run_single(|| {
            self.actor.capture_ingest_with_search_policy_blocking(
                &input,
                captured_root.canonical_path.clone(),
                Arc::clone(&self.search_policy),
                self.leases.clone(),
                Arc::new(NoFaults),
                Arc::new(self.self_writes.clone()),
                &mut self.reader.borrow_mut(),
            )
        });
        match result {
            Ok(result) => {
                if result.pending_placement {
                    self.pending_placement_paths
                        .borrow_mut()
                        .push(CapturePlacementPath {
                            path: path.to_owned(),
                            released_hold: result.released_capture_hold,
                        });
                }
                self.automation_claims
                    .borrow_mut()
                    .extend(result.automation_claims);
                Ok(DomainIngest::Persisted)
            }
            // The store's admission gate is stricter than the scan floor
            // (e.g. `..` substrings, byte-1 colons). A name the store refuses
            // is settled — retrying can never succeed, and one legal on-disk
            // filename must not poison every capture run as degraded.
            Err(RuntimeError::Domain(DomainError::InvalidPath { .. })) => {
                Ok(DomainIngest::NameRefused)
            }
            // The head belongs to another writer (RPC/replication): capture
            // does not own it, so it stops tracking the path rather than
            // overwriting content that may have no disk counterpart.
            Err(RuntimeError::CaptureNotOwnedAfterHold { path }) => {
                self.pending_placement_paths
                    .borrow_mut()
                    .push(CapturePlacementPath {
                        path,
                        released_hold: true,
                    });
                Ok(DomainIngest::ForeignHead)
            }
            Err(RuntimeError::Domain(DomainError::CaptureNotOwned)) => {
                Ok(DomainIngest::ForeignHead)
            }
            Err(error) if held_as_new_file(&error) => Ok(DomainIngest::HeldAsNewFile),
            Err(error) if write_waits_for_session(&error) => Ok(DomainIngest::WriteDeferred),
            Err(error) if waits_for_switch(&error) => Ok(DomainIngest::WaitsForSwitch),
            Err(error) if waits_for_pull(&error) => Ok(DomainIngest::WaitsForPull),
            Err(RuntimeError::CaptureFileHeld { .. }) => Ok(DomainIngest::Held),
            Err(_) => Err(INGEST_FAILED),
        }
    }

    fn ingest_binary(
        &self,
        path: &str,
        bytes: Vec<u8>,
        sha256: &str,
        claim_foreign_head: bool,
        provenance: CaptureProvenance,
    ) -> Result<DomainIngest, CaptureError> {
        let input = Arc::new(CaptureIngestBinary {
            workspace_id: self.workspace_id.clone(),
            version_id: self.version_id.clone(),
            path: path.to_owned(),
            bytes,
            metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
            metadata_summary: provenance.summary,
            metadata_correlation_id: provenance.correlation_id,
            author_json: self.author_for_write(path, sha256),
            now_ms: self.now_ms,
            request_id: None,
            claim_foreign_head,
            track_large: false,
        });
        let result = self.batch_retry.run_single(|| {
            self.actor.capture_ingest_binary_blocking(
                Arc::clone(&input),
                self.leases.clone(),
                Arc::new(NoFaults),
                Arc::new(self.self_writes.clone()),
            )
        });
        match result {
            Ok(result) => {
                if result.pending_placement {
                    self.pending_placement_paths
                        .borrow_mut()
                        .push(CapturePlacementPath {
                            path: path.to_owned(),
                            released_hold: result.released_capture_hold,
                        });
                }
                Ok(DomainIngest::Persisted)
            }
            // Same settled-refusal rule as text: the store's admission gate is
            // stricter than the scan floor, and a refused name can never
            // succeed on retry.
            Err(RuntimeError::Domain(DomainError::InvalidPath { .. })) => {
                Ok(DomainIngest::NameRefused)
            }
            Err(RuntimeError::CaptureNotOwnedAfterHold { path }) => {
                self.pending_placement_paths
                    .borrow_mut()
                    .push(CapturePlacementPath {
                        path,
                        released_hold: true,
                    });
                Ok(DomainIngest::ForeignHead)
            }
            Err(RuntimeError::Domain(DomainError::CaptureNotOwned)) => {
                Ok(DomainIngest::ForeignHead)
            }
            Err(error) if held_as_new_file(&error) => Ok(DomainIngest::HeldAsNewFile),
            Err(error) if write_waits_for_session(&error) => Ok(DomainIngest::WriteDeferred),
            Err(error) if waits_for_switch(&error) => Ok(DomainIngest::WaitsForSwitch),
            Err(error) if waits_for_pull(&error) => Ok(DomainIngest::WaitsForPull),
            Err(RuntimeError::CaptureFileHeld { .. }) => Ok(DomainIngest::Held),
            Err(_) => Err(BINARY_INGEST_FAILED),
        }
    }

    /// Capture one secret path: read the current plaintext (mirroring the TS
    /// oracle's `readDiskSecretState` — text rules without the media-type
    /// heuristic; non-UTF-8 is untracked, never binary) and write it through
    /// the encrypted store. The workspace key is loaded-or-created on first
    /// use.
    fn ingest_secret(
        &mut self,
        path: &str,
        (size, sha256): (u64, &str),
        claim_foreign_head: bool,
        suppress_self_write: bool,
        provenance: CaptureProvenance,
    ) -> Result<IngestOutcome, CaptureError> {
        let content = self.read_current_secret(path, None)?;
        if matches!(content, SecretContent::TooLarge)
            && let Some(kept) =
                self.keep_outgrown(path, (size, sha256), true, claim_foreign_head)?
        {
            if suppress_self_write {
                self.self_writes.clear_path(&self.workspace_id, path);
            }
            return Ok(kept);
        }
        if matches!(content, SecretContent::Untracked)
            && outgrows_history(path, size)
            && self.gone(path)
        {
            return Err(READ_FAILED);
        }
        self.ingest_secret_content(
            path,
            claim_foreign_head,
            suppress_self_write,
            content,
            provenance,
        )
    }

    fn ingest_secret_content(
        &mut self,
        path: &str,
        claim_foreign_head: bool,
        suppress_self_write: bool,
        content: SecretContent,
        provenance: CaptureProvenance,
    ) -> Result<IngestOutcome, CaptureError> {
        self.require_captured_root()?;
        match content {
            SecretContent::Text(mut text) => {
                let size = text.len() as u64;
                let sha256 = hex_sha256(text.as_bytes());
                if suppress_self_write
                    && self.self_writes.consume(&self.workspace_id, path, &sha256)
                {
                    return Ok(IngestOutcome::Captured { size, sha256 });
                }
                self.ensure_secret_key()?;
                let key = self.secret_key.clone().expect("key ensured just above");
                self.require_captured_root()?;
                let input = Arc::new(CaptureSecret {
                    workspace_id: self.workspace_id.clone(),
                    version_id: self.version_id.clone(),
                    path: path.to_owned(),
                    // Moves the buffer; `CaptureSecret` wipes it when dropped.
                    text: std::mem::take(&mut *text),
                    metadata_origin: SECRET_CAPTURE_ORIGIN.to_owned(),
                    metadata_summary: provenance.summary,
                    metadata_correlation_id: provenance.correlation_id,
                    now_ms: self.now_ms,
                    claim_foreign_head,
                });
                let result = self.batch_retry.run_single(|| {
                    self.actor.capture_secret_blocking(
                        Arc::clone(&input),
                        key.clone(),
                        Arc::new(NoFaults),
                    )
                });
                match result {
                    Ok(_) => Ok(IngestOutcome::Captured { size, sha256 }),
                    Err(RuntimeError::Domain(DomainError::InvalidPath { .. })) => {
                        Ok(IngestOutcome::NotOwned)
                    }
                    // Foreign tip left intact; track the disk identity so the
                    // next observed edit arrives as `Changed` and captures.
                    Err(RuntimeError::Domain(DomainError::CaptureNotOwned)) => {
                        Ok(IngestOutcome::Captured { size, sha256 })
                    }
                    Err(error) if waits_for_switch(&error) => {
                        Ok(IngestOutcome::Captured { size, sha256 })
                    }
                    Err(error) if waits_for_pull(&error) => Ok(IngestOutcome::Deferred),
                    Err(_) => Err(SECRET_INGEST_FAILED),
                }
            }
            SecretContent::TooLarge | SecretContent::Untracked => {
                if suppress_self_write {
                    self.self_writes.clear_path(&self.workspace_id, path);
                }
                // No longer capturable secret text (absent, symlink, binary in
                // disguise): retire the encrypted tip so protected
                // state never goes stale-but-authoritative (TS parity), and
                // settle as NotOwned so the manifest forgets the path.
                self.retire_secret(path)?;
                Ok(IngestOutcome::NotOwned)
            }
        }
    }

    /// `readDiskSecretState` mirror: same containment/no-follow defenses as
    /// the text read, the encrypted store's bound, UTF-8-or-untracked (no binary route).
    /// With `moved`, it reads as untracked unless `path` is still that file.
    fn read_current_secret(
        &self,
        path: &str,
        moved: Option<&MovePair>,
    ) -> Result<SecretContent, CaptureError> {
        let absolute = self.shadow_root.join(path);
        match self.path_containment(path) {
            Containment::Contained => {}
            Containment::Absent => return Ok(SecretContent::Untracked),
            Containment::Escaped => return Err(ESCAPES_ROOT),
        }
        let captured_root = self.captured_root()?;
        let content = (|| -> Result<SecretContent, CaptureError> {
            match std::fs::symlink_metadata(&absolute) {
                Ok(metadata) if !metadata.file_type().is_file() => {
                    return Ok(SecretContent::Untracked);
                }
                Ok(_) => {}
                Err(err) if absent_error(&err) => return Ok(SecretContent::Untracked),
                Err(_) => return Err(READ_FAILED),
            }
            let file = match open_no_follow(&absolute) {
                NoFollowOpen::Opened(file) => file,
                NoFollowOpen::Refused | NoFollowOpen::Absent => {
                    return Ok(SecretContent::Untracked);
                }
                NoFollowOpen::Failed => return Err(READ_FAILED),
            };
            verify_opened_containment(
                &self.shadow_root,
                &captured_root.canonical_path,
                path,
                &file,
            )?;
            let metadata = file.metadata().map_err(|_| READ_FAILED)?;
            if !metadata.file_type().is_file() || moved.is_some_and(|pair| !pair.still_names(&file))
            {
                return Ok(SecretContent::Untracked);
            }
            if metadata.len() > MAX_CAPTURE_SECRET_BYTES {
                return Ok(SecretContent::TooLarge);
            }
            let mut bytes = read_wiped(
                file.take(MAX_CAPTURE_SECRET_BYTES.saturating_add(1)),
                metadata.len() as usize,
            )
            .map_err(|_| READ_FAILED)?;
            if bytes.len() as u64 > MAX_CAPTURE_SECRET_BYTES {
                return Ok(SecretContent::TooLarge);
            }
            // Moves the buffer without copying it. Invalid UTF-8 hands it back
            // to be wiped.
            match String::from_utf8(std::mem::take(&mut *bytes)) {
                Ok(text) => Ok(SecretContent::Text(Zeroizing::new(text))),
                Err(err) => {
                    drop(Zeroizing::new(err.into_bytes()));
                    Ok(SecretContent::Untracked)
                }
            }
        })()?;
        captured_root
            .still_names(&self.shadow_root)
            .then_some(content)
            .ok_or(ESCAPES_ROOT)
    }

    /// Keep what History has of a file that grew past the size it keeps, on
    /// this computer and, since nothing is recorded, on every other. The scan
    /// remembers the file as it is now, so its deletion is still seen.
    ///
    /// With `claim`, capture saw the file change. When it last held the bytes
    /// of a head another device or program wrote, that head counts as on this
    /// disk from now on, as it would had the new bytes been recorded.
    ///
    /// `None` when there is nothing to keep, or when the head is a live
    /// document's, which has no size limit of its own. An error when the scan
    /// saw a smaller file: its size and hash are no longer this file's, so the
    /// next scan looks again.
    fn keep_outgrown(
        &mut self,
        path: &str,
        (size, sha256): (u64, &str),
        secret: bool,
        claim: bool,
    ) -> Result<Option<IngestOutcome>, CaptureError> {
        let Some(head) = self.file_head(path, secret)? else {
            return Ok(None);
        };
        if !outgrows_history(path, size) {
            return Err(READ_FAILED);
        }
        if head.sha256 != sha256 {
            self.outgrown.insert(path.to_owned());
        }
        if head.origin == dohc_engine_domain::store::YDOC_ORIGIN {
            return Ok(None);
        }
        if claim
            && !secret
            && head.origin != dohc_engine_domain::store::CAPTURE_ORIGIN
            && self.outgrown_from.get(path) == Some(&head.sha256)
        {
            self.actor
                .mark_head_on_disk_blocking(
                    self.workspace_id.clone(),
                    self.version_id.clone(),
                    path.to_owned(),
                    head,
                    self.now_ms,
                )
                .map_err(|_| INGEST_FAILED)?;
        }
        self.unchanged_non_ownable.insert(path.to_owned());
        Ok(Some(IngestOutcome::Captured {
            size,
            sha256: sha256.to_owned(),
        }))
    }

    fn file_head(&self, path: &str, secret: bool) -> Result<Option<FileHead>, CaptureError> {
        self.actor
            .file_head_blocking(
                self.workspace_id.clone(),
                self.version_id.clone(),
                path.to_owned(),
                secret,
            )
            .map_err(|_| INGEST_FAILED)
    }

    fn retire_secret(&self, path: &str) -> Result<(), CaptureError> {
        let root_guard = self.root_guard()?;
        let input = CaptureSecretRetire {
            workspace_id: self.workspace_id.clone(),
            version_id: self.version_id.clone(),
            path: path.to_owned(),
            metadata_origin: SECRET_CAPTURE_ORIGIN.to_owned(),
            metadata_correlation_id: self.provenance.for_path(path).correlation_id,
            now_ms: self.now_ms,
            only_if_own_origin: true,
        };
        let result = self.batch_retry.run_single(|| {
            self.actor.capture_secret_retire_blocking_guarded(
                input.clone(),
                self.shadow_root.clone(),
                Arc::new(NoFaults),
                Arc::clone(&root_guard),
            )
        });
        match result {
            Ok(_) => Ok(()),
            Err(RuntimeError::Domain(DomainError::InvalidPath { .. })) => Ok(()),
            Err(_) => Err(SECRET_RETIRE_FAILED),
        }
    }

    /// Retire a head this sink OWNS. `only_if_capture_origin` is set, except
    /// for a folder marker the disk shows gone: a head written by RPC or
    /// replication may legitimately have no disk counterpart, so a
    /// disk-driven retire must never destroy it.
    /// `summary` is the delete moment's honest label (the pass summary for a
    /// reconcile delete, an ownership reason for policy/non-ownable retires,
    /// None for a plain live delete); the pass correlation id always rides so
    /// a mid-pass delete cannot split the history group.
    fn retire_head(
        &self,
        path: &str,
        only_if_text_head: bool,
        summary: Option<String>,
    ) -> Result<(), CaptureError> {
        self.retire_head_with(path, only_if_text_head, summary, true, false, None, None)
            .map(|_| ())
    }

    /// Retire a head because its file is gone. The actor confirms the absence
    /// on its own thread and refuses while the file is back, so a replace
    /// caught between its two renames is never recorded as a delete. A head
    /// another route wrote retires too when the file last held its bytes.
    fn retire_absent_head(
        &self,
        path: &str,
        summary: Option<String>,
        seen_sha256: Option<&str>,
    ) -> Result<(), CaptureError> {
        self.retire_head_with(path, false, summary, true, true, seen_sha256, None)
            .map(|_| ())
    }

    /// A deleted file's head waits while its document is open: the session
    /// still holds it, refuses every save over the missing file, and the
    /// person decides whether to save the file again.
    fn retire_deleted(
        &self,
        path: &str,
        seen_sha256: Option<&str>,
    ) -> Result<RetireOutcome, CaptureError> {
        match self.retire_absent_head(path, self.provenance.for_path(path).summary, seen_sha256) {
            Ok(()) => Ok(RetireOutcome::Retired),
            Err(RETIRE_HELD) => Ok(RetireOutcome::Deferred),
            Err(error) => Err(error),
        }
    }

    /// Retire a missing tracked path. `seen_sha256` is what capture last saw
    /// there, when it saw the file.
    fn retire_path(
        &mut self,
        path: &str,
        seen_sha256: Option<&str>,
    ) -> Result<RetireOutcome, CaptureError> {
        match classify_engine_file_path_normalized(path) {
            (PathClassification::Ignored, _) => Ok(RetireOutcome::Retired),
            (PathClassification::Secret, normalized) => {
                // Nothing was ever stored under a non-canonical literal name.
                if normalized.as_deref() != Some(path) {
                    return Ok(RetireOutcome::Retired);
                }
                // Apply-time absence confirmation, then the KEYLESS secret
                // retire (a delete never decrypts). Mirrors the text arm's
                // reappearance refusal.
                let absolute = self.shadow_root.join(path);
                match self.path_containment(path) {
                    Containment::Contained => {}
                    Containment::Absent => {
                        return self.retire_secret(path).map(|()| RetireOutcome::Retired);
                    }
                    Containment::Escaped => return Err(ESCAPES_ROOT),
                }
                match std::fs::symlink_metadata(&absolute) {
                    Ok(metadata) if metadata.file_type().is_file() => Err(RETIRE_RACED),
                    Ok(_) => self.retire_secret(path),
                    Err(err) if absent_error(&err) => self.retire_secret(path),
                    Err(_) => Err(SECRET_RETIRE_FAILED),
                }
                .map(|()| RetireOutcome::Retired)
            }
            (PathClassification::Tracked, Some(normalized)) if normalized == path => {
                // Apply-time absence confirmation, mirroring both the TS
                // oracle (`pathConfirmedAbsentOnDisk` runs immediately before
                // `deleteIfTracked`) and `StdAbsenceProbe`'s semantics: a
                // regular file that reappeared between scan and apply must not
                // be retired — fail the op so the path stays dirty and the
                // rescan captures the live content instead.
                let absolute = self.shadow_root.join(path);
                // Same ancestor containment as read_current: the probe's
                // verdict must never be based on an off-root file reached
                // through a symlinked ancestor. A missing parent confirms the
                // tracked file gone; an escape retains last-known-good.
                match self.path_containment(path) {
                    Containment::Contained => {}
                    Containment::Absent => return self.retire_deleted(path, seen_sha256),
                    Containment::Escaped => return Err(ESCAPES_ROOT),
                }
                match std::fs::symlink_metadata(&absolute) {
                    Ok(metadata) if metadata.file_type().is_file() => Err(RETIRE_RACED),
                    // A non-regular replacement confirms the tracked regular
                    // file gone; absence confirms it outright.
                    Ok(_) => self
                        .retire_head(path, false, self.provenance.for_path(path).summary)
                        .map(|()| RetireOutcome::Retired),
                    Err(err) if absent_error(&err) => self.retire_deleted(path, seen_sha256),
                    // Indeterminate (permissions, locks): cannot prove
                    // absence — retain last-known-good, fail-safe.
                    Err(_) => Err(RETIRE_FAILED),
                }
            }
            // Nothing was ever stored under a non-canonical literal name.
            (PathClassification::Tracked, _) => Ok(RetireOutcome::Retired),
        }
    }

    /// Retire the head at a spelling the disk proves respelled to `to`, when
    /// History can't record a rename (see [`Self::record_respelling`]). The
    /// file is still there under the new spelling, so this is not a deletion;
    /// the actor lets it retire a head capture does not own, such as one a
    /// peer synced, while that head still holds the bytes found at `to`.
    fn retire_respelled_head(
        &mut self,
        path: &str,
        to: &Respelling,
    ) -> Result<RespelledRetire, CaptureError> {
        match self.retire_head_with(
            path,
            false,
            self.provenance.for_path(path).summary,
            true,
            false,
            None,
            Some(to),
        ) {
            Ok(retired) => {
                if retired && self.policy_tracks(path)? {
                    self.respelled.insert(to.path.clone());
                }
                Ok(RespelledRetire::Retired)
            }
            Err(RESPELLED_RETIRE_WAITS) => Ok(RespelledRetire::Waits),
            Err(error) => Err(error),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn retire_head_with(
        &self,
        path: &str,
        only_if_text_head: bool,
        summary: Option<String>,
        allow_ydoc_origin: bool,
        confirm_absent: bool,
        seen_sha256: Option<&str>,
        respelled_to: Option<&Respelling>,
    ) -> Result<bool, CaptureError> {
        let root_guard = self.root_guard()?;
        let input = CaptureRetire {
            workspace_id: self.workspace_id.clone(),
            version_id: self.version_id.clone(),
            path: path.to_owned(),
            metadata_summary: summary,
            metadata_correlation_id: self.provenance.for_path(path).correlation_id,
            now_ms: self.now_ms,
            request_id: None,
            only_if_text_head,
            // The relay writes a folder's marker, so capture seldom owns it.
            // A marker the disk shows gone was moved or deleted by the owner,
            // and the rule must leave its old path too.
            only_if_capture_origin: !(confirm_absent && dohc_engine_files::is_access_marker(path)),
            allow_ydoc_origin,
        };
        let result = self.batch_retry.run_single(|| match respelled_to {
            Some(to) => self.actor.capture_retire_respelled_blocking_guarded(
                input.clone(),
                to.path.clone(),
                to.sha256.clone(),
                self.shadow_root.clone(),
                Arc::new(self.self_writes.clone()),
                self.leases.clone(),
                Arc::new(NoFaults),
                Arc::clone(&root_guard),
            ),
            None => self.actor.capture_retire_materialized_blocking_guarded(
                input.clone(),
                self.shadow_root.clone(),
                confirm_absent,
                seen_sha256.map(str::to_owned),
                Arc::new(self.self_writes.clone()),
                self.leases.clone(),
                Arc::new(NoFaults),
                Arc::clone(&root_guard),
            ),
        });
        match result {
            Ok(result) => {
                if result.pending_placement {
                    self.pending_placement_paths
                        .borrow_mut()
                        .push(CapturePlacementPath {
                            path: path.to_owned(),
                            released_hold: result.released_capture_hold,
                        });
                }
                Ok(!result.deduped && result.retired.is_some_and(|retired| !retired.deduped))
            }
            // A name the store refuses to address can never hold a head;
            // there is nothing to retire.
            Err(RuntimeError::Domain(DomainError::InvalidPath { .. })) => Ok(false),
            Err(RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { .. }))
                if respelled_to.is_some() =>
            {
                Err(RESPELLED_RETIRE_WAITS)
            }
            Err(RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { reason }))
                if confirm_absent
                    && reason == dohc_engine_runtime::actor::CAPTURE_RETIRE_WAITS_FOR_SESSION =>
            {
                Err(RETIRE_HELD)
            }
            Err(_) => Err(RETIRE_FAILED),
        }
    }

    /// Record `pair` as a rename when History keeps the file by it: the
    /// policy tracks both paths, the old one is gone, and the new one is
    /// still the file the scan found there, with the bytes capture last saw
    /// at the old one and no other name. The actor checks the paths,
    /// the store and live documents. `Ok(false)` when nothing was recorded.
    /// A caller pairs only paths capture tracks as plain files, so this never
    /// reads a secret; the actor refuses any other path.
    fn record_move(&mut self, pair: &MovePair) -> Result<bool, CaptureError> {
        if !self.keeps_moved(pair)? {
            return Ok(false);
        }
        let (content_kind, sha256) = match self.read_moved(pair)? {
            CurrentContent::Text(text) => ("text".to_owned(), hex_sha256(text.as_bytes())),
            CurrentContent::Binary(bytes) => ("binary".to_owned(), hex_sha256(&bytes)),
            CurrentContent::Absent | CurrentContent::TooLarge | CurrentContent::NonOwnable => {
                return Ok(false);
            }
        };
        if sha256 != pair.sha256 {
            return Ok(false);
        }
        let kind = CaptureMoveKind::Moved { content_kind };
        let author_json = self.author_for_write(&pair.to, &pair.sha256);
        let outcome = self.rename_head(&pair.from, &pair.to, sha256, kind, author_json)?;
        Ok(matches!(outcome, CaptureMoveOutcome::Moved(_)))
    }

    /// Whether History can follow `pair`: the rules track both paths, and the
    /// old one is gone.
    fn keeps_moved(&self, pair: &MovePair) -> Result<bool, CaptureError> {
        let protected = classify_engine_file_path(&pair.from) == PathClassification::Secret;
        if !protected {
            if !self.policy_tracks(&pair.from)? || !self.policy_tracks(&pair.to)? {
                return Ok(false);
            }
            // Moving out of dohc is a deletion, and the add then records
            // nothing. A file History has moves freely inside a folder the
            // rules leave out.
            if !self.policy_admits_new_file(&pair.to) && self.policy_admits_new_file(&pair.from) {
                return Ok(false);
            }
        }
        Ok(self.gone(&pair.from))
    }

    /// The same absence a retire confirms.
    fn gone(&self, path: &str) -> bool {
        match self.path_containment(path) {
            Containment::Absent => true,
            Containment::Contained => std::fs::symlink_metadata(self.shadow_root.join(path))
                .is_err_and(|err| absent_error(&err)),
            Containment::Escaped => false,
        }
    }

    /// Record a file past the size History keeps as renamed, with the older
    /// version History has. `Ok(false)` when the two paths are to be captured
    /// apart. An error keeps both for the next look: its old name is gone from
    /// this disk only, so nothing may record it as deleted in the meantime.
    fn record_outgrown_move(&mut self, pair: &MovePair) -> Result<bool, CaptureError> {
        use CaptureMoveRefusal as Refusal;
        let protected = classify_engine_file_path(&pair.from) == PathClassification::Secret;
        if !self.keeps_moved(pair)? {
            return Ok(false);
        }
        let Some(head) = self.file_head(&pair.from, protected)? else {
            return Ok(false);
        };
        if protected {
            // Capture retires only its own, so the old name of another's
            // would stay beside the new one.
            return if head.origin == dohc_engine_domain::store::CAPTURE_ORIGIN {
                self.record_protected_move(pair)
            } else {
                Ok(false)
            };
        }
        // Only a file a person had dohc keep at this size is read. Its new
        // bytes follow once it has its new name.
        let author_json = match self.read_moved(pair)? {
            CurrentContent::TooLarge => None,
            CurrentContent::Binary(bytes) if outgrows_history(&pair.to, bytes.len() as u64) => {
                self.author_for_write(&pair.to, &pair.sha256)
            }
            _ => return Err(READ_FAILED),
        };
        let kind = CaptureMoveKind::Moved {
            content_kind: head.content_kind,
        };
        match self.rename_head(&pair.from, &pair.to, head.sha256, kind, author_json)? {
            CaptureMoveOutcome::Moved(_) => Ok(true),
            // Nothing here changes by itself, and a retire that follows keeps
            // a file this disk never held.
            CaptureMoveOutcome::NotPaired(
                Refusal::NoHead | Refusal::NotOnDisk | Refusal::TargetTaken,
            ) => Ok(false),
            CaptureMoveOutcome::NotPaired(
                Refusal::NotActiveVersion
                | Refusal::ContentChanged
                | Refusal::Pending
                | Refusal::Held
                | Refusal::Conflict
                | Refusal::FromPresent
                | Refusal::LiveSession
                | Refusal::FoldRefused,
            ) => Err(RENAME_FAILED),
            CaptureMoveOutcome::NotPaired(
                Refusal::LivePage | Refusal::NotTrackable | Refusal::TextName,
            ) => Err(KEEPS_OLD_NAME),
        }
    }

    /// [`Self::record_outgrown_move`] of a protected file. The encrypted store
    /// has no renames, so the older version is recorded under the new name
    /// before the old name goes.
    fn record_protected_move(&mut self, pair: &MovePair) -> Result<bool, CaptureError> {
        // Only a name History stores as it is, the same rule as an ingest.
        if classify_engine_file_path_normalized(&pair.to).1.as_ref() != Some(&pair.to) {
            return Err(KEEPS_OLD_NAME);
        }
        if self.file_head(&pair.to, true)?.is_some() {
            return Ok(false);
        }
        if !matches!(
            self.read_current_secret(&pair.to, Some(pair))?,
            SecretContent::TooLarge
        ) {
            return Err(READ_FAILED);
        }
        self.ensure_secret_key()?;
        let key = self.secret_key.clone().expect("key ensured just above");
        let older = self
            .actor
            .secret_file_blocking(
                self.workspace_id.clone(),
                self.version_id.clone(),
                pair.from.clone(),
                key,
            )
            .map_err(|_| SECRET_INGEST_FAILED)?;
        let Some(older) = older else {
            return Ok(false);
        };
        let provenance = self
            .provenance
            .for_path(&pair.to)
            .for_ingest(IngestReason::Added);
        let older = older.into_utf8().map_err(|_| SECRET_INGEST_FAILED)?;
        let content = SecretContent::Text(Zeroizing::new(older));
        match self.ingest_secret_content(&pair.to, false, false, content, provenance)? {
            IngestOutcome::Captured { .. } if self.file_head(&pair.to, true)?.is_some() => {}
            IngestOutcome::NotOwned => return Ok(false),
            _ => return Err(SECRET_INGEST_FAILED),
        }
        self.retire_secret(&pair.from)?;
        Ok(true)
    }

    /// Settle the new path of a recorded [`Self::record_outgrown_move`]. A file
    /// a person had dohc keep at this size has its new bytes recorded there. One
    /// that can't be read there now may be gone or renamed again.
    fn settle_outgrown_move(&mut self, pair: &MovePair) -> IngestOutcome {
        let size = pair.size;
        if !pair.sha256.is_empty() {
            let (sha256, media_type) = (&pair.sha256, &pair.media_type);
            let settled = self.ingest(&pair.to, size, sha256, media_type, IngestReason::Added);
            return settled.unwrap_or(IngestOutcome::MovedUnread { size });
        }
        self.outgrown.insert(pair.to.clone());
        IngestOutcome::Captured {
            size,
            sha256: String::new(),
        }
    }

    /// Record the head at `path` as renamed to `to`, a new spelling of its
    /// name, so it stays one file whatever its text is by now. The new
    /// spelling's ingest then records new text on it.
    ///
    /// It waits for what settles by itself, because a retire then fails, and
    /// the new spelling would become a second file for good. `None` when the
    /// old spelling can only retire.
    fn record_respelling(
        &self,
        path: &str,
        to: &Respelling,
    ) -> Result<Option<RespelledRetire>, CaptureError> {
        use CaptureMoveRefusal as Refusal;
        let Some(seen) = &to.seen_sha256 else {
            return Ok(None);
        };
        if !self.policy_tracks(path)? || !self.policy_tracks(&to.path)? {
            return Ok(None);
        }
        // The rename makes the head capture's, and capture deletes its own
        // file once that is a link or another kind of thing. For a file that
        // was, or is, past the size History keeps, the head is the older
        // version, not the bytes capture saw.
        let media_type = media_type_for_path(&to.path);
        let unread = to.sha256.is_empty();
        let sha256 = match self.read_current(&to.path, media_type, path, None, unread) {
            Ok(CurrentContent::Text(_) | CurrentContent::Binary(_)) if !to.seen_outgrown => {
                seen.clone()
            }
            Ok(CurrentContent::Text(_) | CurrentContent::Binary(_) | CurrentContent::TooLarge) => {
                // Another device's that never got here is not this file's
                // older version, so it keeps its name.
                match self.file_head(path, false)? {
                    Some(head) if head.on_disk || head.sha256 == *seen => head.sha256,
                    _ => return Ok(None),
                }
            }
            Ok(CurrentContent::Absent | CurrentContent::NonOwnable) => return Ok(None),
            Err(_) => return Ok(Some(RespelledRetire::Waits)),
        };
        let author_json = self.author_for_write(&to.path, &to.sha256);
        let kind = CaptureMoveKind::Respelled;
        let outcome = self.rename_head(path, &to.path, sha256, kind, author_json);
        Ok(match outcome {
            Ok(CaptureMoveOutcome::Moved(_)) => {
                self.self_writes.clear_path(&self.workspace_id, path);
                Some(RespelledRetire::Retired)
            }
            Ok(CaptureMoveOutcome::NotPaired(
                Refusal::Pending | Refusal::FromPresent | Refusal::LiveSession,
            ))
            | Err(_) => Some(RespelledRetire::Waits),
            Ok(CaptureMoveOutcome::NotPaired(_)) => None,
        })
    }

    fn rename_head(
        &self,
        from: &str,
        to: &str,
        sha256: String,
        kind: CaptureMoveKind,
        author_json: Option<String>,
    ) -> Result<CaptureMoveOutcome, CaptureError> {
        let root_guard = self.root_guard()?;
        let input = CaptureMove {
            workspace_id: self.workspace_id.clone(),
            version_id: self.version_id.clone(),
            from_path: from.to_owned(),
            to_path: to.to_owned(),
            sha256,
            kind,
            metadata_correlation_id: self.provenance.for_path(from).correlation_id,
            author_json,
            now_ms: self.now_ms,
        };
        let result = self.batch_retry.run_single(|| {
            self.actor.capture_move_blocking_guarded(
                input.clone(),
                self.shadow_root.clone(),
                self.leases.clone(),
                Arc::new(NoFaults),
                Arc::clone(&root_guard),
            )
        });
        result.map_err(|_| RENAME_FAILED)
    }
}

/// How the domain store disposed of a capture write.
enum DomainIngest {
    Persisted,
    /// The store's admission gate refused the name (settled, not retryable).
    NameRefused,
    /// The head belongs to another writer and this observation was not a
    /// disk transition capture witnessed, so nothing was written.
    ForeignHead,
    /// A live session holds a file the store has no head for. See
    /// [`held_new_file_outcome`] for when that defers.
    HeldAsNewFile,
    /// A recorded file's outside bytes wait for its live session to release.
    WriteDeferred,
    /// The disk still holds the bytes a pending version switch replaces, so
    /// nothing was written. As for a foreign head, the manifest tracks those
    /// bytes, so the switch's landed write or a later edit arrives as `Changed`.
    WaitsForSwitch,
    /// The file is the copy of one a pull took out of History and has yet to
    /// delete, so nothing was written.
    WaitsForPull,
    Held,
}

/// Empty new files wait for the editor's first settle. Nonempty bytes wait
/// as an outside write, without failing the capture pass.
fn held_new_file_outcome(size: u64) -> Result<IngestOutcome, CaptureError> {
    if size == 0 {
        Ok(IngestOutcome::Deferred)
    } else {
        Ok(IngestOutcome::WriteDeferred)
    }
}

/// A session holds a file without a store head. Empty files wait for its first
/// settle; outside bytes wait for release. Internal leases fail and retry.
fn held_as_new_file(error: &RuntimeError) -> bool {
    matches!(
        error,
        RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { reason })
            if *reason == dohc_engine_runtime::CAPTURE_NEW_FILE_LIVE
    )
}

fn write_waits_for_session(error: &RuntimeError) -> bool {
    matches!(error, RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { reason })
        if *reason == dohc_engine_runtime::actor::CAPTURE_WRITE_WAITS_FOR_SESSION)
}

fn waits_for_switch(error: &RuntimeError) -> bool {
    matches!(error, RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { reason })
        if *reason == dohc_engine_runtime::actor::CAPTURE_WAITS_FOR_SWITCH)
}

fn waits_for_pull(error: &RuntimeError) -> bool {
    matches!(error, RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { reason })
        if *reason == dohc_engine_runtime::actor::CAPTURE_WAITS_FOR_PULL)
}

struct PreparedTextCapture {
    input: CaptureIngest,
    size: u64,
    sha256: String,
}

#[derive(Clone, Copy)]
struct AddedTextCandidate<'a> {
    path: &'a str,
    media_type: &'static str,
}

struct PreparedTextContent {
    text: String,
    size: u64,
    sha256: String,
}

enum PreparedTextPrefix {
    Ready(Vec<PreparedTextContent>),
    FallbackFirst,
    RootMismatch { attempted: usize },
}

enum PreparedCandidate {
    Text(PreparedTextContent),
    Fallback,
    RootMismatch,
}

/// Securely prepare an ordered batch prefix with a fixed reader ceiling.
///
/// Workers only reopen and hash files. The actor/database write remains on
/// the caller's thread and preserves plan order. At most one worker window is
/// retained beyond the 4 MiB actor batch, bounding speculative content to
/// `workers * MAX_CAPTURE_TEXT_BYTES` when files grow after the scan.
fn prepare_added_text_prefix_parallel(
    root: &Path,
    captured_root: &CapturedRoot,
    candidates: &[AddedTextCandidate<'_>],
) -> PreparedTextPrefix {
    prepare_added_text_prefix_parallel_with(
        candidates,
        |candidate| {
            read_current_with_canonical_root(
                root,
                captured_root,
                candidate.path,
                candidate.media_type,
            )
        },
        || captured_root.still_names(root),
    )
}

fn prepare_added_text_prefix_parallel_with(
    candidates: &[AddedTextCandidate<'_>],
    read_candidate: impl Fn(AddedTextCandidate<'_>) -> Result<CurrentContent, CaptureError> + Sync,
    root_still_names: impl Fn() -> bool + Sync,
) -> PreparedTextPrefix {
    let workers = std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .min(MAX_ADDED_TEXT_PREPARE_WORKERS)
        .min(candidates.len());
    let mut pending = Vec::with_capacity(candidates.len());
    let mut pending_bytes = 0usize;

    std::thread::scope(|scope| {
        let (result_tx, result_rx) = mpsc::sync_channel::<(usize, PreparedCandidate)>(workers);
        let mut task_txs = Vec::with_capacity(workers);

        for _ in 0..workers {
            let (task_tx, task_rx) = mpsc::sync_channel::<usize>(1);
            task_txs.push(task_tx);
            let result_tx = result_tx.clone();
            let read_candidate = &read_candidate;
            let root_still_names = &root_still_names;
            scope.spawn(move || {
                while let Ok(index) = task_rx.recv() {
                    let candidate = candidates[index];
                    let prepared = match read_candidate(candidate) {
                        Ok(CurrentContent::Text(text)) => {
                            let size = text.len() as u64;
                            let sha256 = hex_sha256(text.as_bytes());
                            PreparedCandidate::Text(PreparedTextContent { text, size, sha256 })
                        }
                        Ok(
                            CurrentContent::Binary(_)
                            | CurrentContent::Absent
                            | CurrentContent::TooLarge
                            | CurrentContent::NonOwnable,
                        ) => PreparedCandidate::Fallback,
                        Err(error) if error == ESCAPES_ROOT && !root_still_names() => {
                            PreparedCandidate::RootMismatch
                        }
                        Err(_) => PreparedCandidate::Fallback,
                    };
                    if result_tx.send((index, prepared)).is_err() {
                        return;
                    }
                }
            });
        }
        drop(result_tx);

        'windows: for window_start in (0..candidates.len()).step_by(workers) {
            let window_end = (window_start + workers).min(candidates.len());
            for (task_tx, index) in task_txs.iter().zip(window_start..window_end) {
                if task_tx.send(index).is_err() {
                    return if pending.is_empty() {
                        PreparedTextPrefix::FallbackFirst
                    } else {
                        PreparedTextPrefix::Ready(pending)
                    };
                }
            }

            let mut window = (window_start..window_end)
                .map(|_| None)
                .collect::<Vec<Option<PreparedCandidate>>>();
            for _ in window_start..window_end {
                let Ok((index, prepared)) = result_rx.recv() else {
                    return if pending.is_empty() {
                        PreparedTextPrefix::FallbackFirst
                    } else {
                        PreparedTextPrefix::Ready(pending)
                    };
                };
                window[index - window_start] = Some(prepared);
            }

            if window
                .iter()
                .any(|prepared| matches!(prepared, Some(PreparedCandidate::RootMismatch)))
            {
                return PreparedTextPrefix::RootMismatch {
                    attempted: window_end,
                };
            }

            for prepared in window {
                let Some(PreparedCandidate::Text(prepared)) = prepared else {
                    if pending.is_empty() {
                        return PreparedTextPrefix::FallbackFirst;
                    }
                    break 'windows;
                };
                let text_bytes = prepared.text.len();
                if text_bytes > MAX_CAPTURE_INGEST_BATCH_BYTES {
                    if pending.is_empty() {
                        return PreparedTextPrefix::FallbackFirst;
                    }
                    break 'windows;
                }
                if !pending.is_empty()
                    && (pending.len() >= MAX_CAPTURE_INGEST_BATCH_OPS
                        || pending_bytes.saturating_add(text_bytes)
                            > MAX_CAPTURE_INGEST_BATCH_BYTES)
                {
                    break 'windows;
                }
                pending_bytes = pending_bytes.saturating_add(text_bytes);
                pending.push(prepared);
            }
        }
        drop(task_txs);
        PreparedTextPrefix::Ready(pending)
    })
}

impl StoreCaptureSink {
    fn prepared_text_capture(
        &self,
        candidate: AddedTextCandidate<'_>,
        prepared: PreparedTextContent,
    ) -> PreparedTextCapture {
        let provenance = self
            .provenance
            .for_path(candidate.path)
            .for_ingest(IngestReason::Added);
        PreparedTextCapture {
            input: CaptureIngest {
                workspace_id: self.workspace_id.clone(),
                version_id: self.version_id.clone(),
                path: candidate.path.to_owned(),
                text: prepared.text,
                metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
                metadata_summary: provenance.summary,
                metadata_correlation_id: provenance.correlation_id,
                author_json: self.author_for_write(candidate.path, &prepared.sha256),
                now_ms: self.now_ms,
                request_id: None,
                claim_foreign_head: false,
            },
            size: prepared.size,
            sha256: prepared.sha256,
        }
    }

    fn commit_added_text_batch(&self, batch: Vec<PreparedTextCapture>) -> BatchIngestResult {
        #[cfg(feature = "harness")]
        let mut phase = dohc_engine_storage::capture_phase::Phase::new(
            "sink_capture_batch",
            self.provenance.correlation_id.as_deref(),
            batch.len(),
            true,
        );
        let root_guard = match self.root_guard() {
            Ok(root_guard) => root_guard,
            Err(_) => {
                return BatchIngestResult::Uncertain {
                    attempted: batch.len(),
                };
            }
        };
        let mut inputs = Vec::with_capacity(batch.len());
        let mut identities = Vec::with_capacity(batch.len());
        for prepared in batch {
            identities.push((prepared.input.path.clone(), prepared.size, prepared.sha256));
            inputs.push(prepared.input);
        }
        // Each attempt rechecks live leases and preserves uncovered Y.Doc recovery.
        // The receipt records these bytes' hash, so the watcher or next scan
        // captures a newer disk edit even when it arrives during the wait.
        let inputs: Arc<[CaptureIngest]> = inputs.into();
        #[cfg(feature = "harness")]
        let roundtrip_phase =
            dohc_engine_storage::capture_phase::Measure::new("actor_roundtrip_including_retry");
        // A busy retry reuses the first attempt's reader folds.
        let mut reader = self.reader.borrow_mut();
        let mut reads = CaptureBatchReads::new(&mut reader);
        let results = self.batch_retry.run(|| {
            self.actor.capture_ingest_batch_reusing_reads_blocking(
                Arc::clone(&inputs),
                Arc::clone(&self.search_policy),
                self.leases.clone(),
                Arc::new(NoFaults),
                self.shadow_root.clone(),
                Arc::clone(&root_guard),
                Arc::new(self.self_writes.clone()),
                &mut reads,
            )
        });
        #[cfg(feature = "harness")]
        drop(roundtrip_phase);
        match results {
            Ok(results) if results.len() == identities.len() => {
                let mut outcomes = Vec::with_capacity(results.len());
                for (result, (path, size, sha256)) in results.into_iter().zip(identities) {
                    outcomes.push(match result {
                        Ok(result) => {
                            if result.pending_placement {
                                self.pending_placement_paths.borrow_mut().push(
                                    CapturePlacementPath {
                                        path: result.snapshot.path.clone(),
                                        released_hold: result.released_capture_hold,
                                    },
                                );
                            }
                            self.automation_claims
                                .borrow_mut()
                                .extend(result.automation_claims);
                            Ok(IngestOutcome::Captured { size, sha256 })
                        }
                        Err(RuntimeError::CaptureNotOwnedAfterHold { path }) => {
                            self.pending_placement_paths
                                .borrow_mut()
                                .push(CapturePlacementPath {
                                    path,
                                    released_hold: true,
                                });
                            Ok(IngestOutcome::Captured { size, sha256 })
                        }
                        Err(RuntimeError::Domain(DomainError::CaptureNotOwned)) => {
                            Ok(IngestOutcome::Captured { size, sha256 })
                        }
                        Err(RuntimeError::Domain(DomainError::InvalidPath { .. })) => {
                            Ok(IngestOutcome::NotOwned)
                        }
                        Err(error) if held_as_new_file(&error) => {
                            if size > 0 {
                                self.remember_deferred_write(&path, &sha256);
                            }
                            held_new_file_outcome(size)
                        }
                        Err(error) if write_waits_for_session(&error) => {
                            self.remember_deferred_write(&path, &sha256);
                            Ok(IngestOutcome::WriteDeferred)
                        }
                        Err(error) if waits_for_switch(&error) => {
                            Ok(IngestOutcome::Captured { size, sha256 })
                        }
                        Err(error) if waits_for_pull(&error) => Ok(IngestOutcome::Deferred),
                        Err(RuntimeError::CaptureFileHeld { .. }) => {
                            self.self_writes.clear_path(&self.workspace_id, &path);
                            Ok(IngestOutcome::Held { size, sha256 })
                        }
                        Err(_) => Err(INGEST_FAILED),
                    });
                }
                #[cfg(feature = "harness")]
                {
                    phase.field(
                        "failed_receipts",
                        outcomes.iter().filter(|r| r.is_err()).count() as u64,
                    );
                    phase.finish("receipts");
                }
                BatchIngestResult::Committed(outcomes)
            }
            Ok(_) | Err(_) => {
                #[cfg(feature = "harness")]
                {
                    phase.field("failed_receipts", identities.len() as u64);
                    phase.finish("uncertain");
                }
                BatchIngestResult::Uncertain {
                    attempted: identities.len(),
                }
            }
        }
    }

    /// Retire a path the current policy excludes, without the absence check.
    ///
    /// The driver calls this for `retained_unread` paths: they are still on
    /// disk by definition (that is why the scanner retained them), so the
    /// public [`CaptureSink::retire`] would refuse with a reappearance
    /// guard and the narrowed head would survive forever. Policy exclusion is
    /// an OWNERSHIP decision — presence on disk is irrelevant to it — while
    /// the ownership and canonical-name guards still apply.
    pub fn retire_policy_excluded(&mut self, path: &str) -> Result<(), CaptureError> {
        match classify_engine_file_path_normalized(path) {
            (PathClassification::Ignored, _) => Ok(()),
            (PathClassification::Secret, _) => Ok(()),
            (PathClassification::Tracked, Some(normalized)) if normalized == path => {
                self.retire_head(path, false, Some("Stopped tracking by policy".to_owned()))
            }
            (PathClassification::Tracked, _) => Ok(()),
        }
    }
}

impl CaptureSink for StoreCaptureSink {
    fn ingest_batch(&mut self, ops: &[CaptureOp]) -> Option<BatchIngestResult> {
        if ops.len() < 2 {
            return None;
        }

        // Scan sizes bound speculation only. Preparation enforces the byte
        // budget again on the actual content in case a file grew.
        let mut remaining = MAX_CAPTURE_INGEST_BATCH_BYTES as u64;
        let mut candidates = Vec::with_capacity(MAX_CAPTURE_INGEST_BATCH_OPS);
        for op in ops.iter().take(MAX_CAPTURE_INGEST_BATCH_OPS) {
            let CaptureOp::Ingest {
                path,
                media_type,
                size,
                reason: IngestReason::Added,
                ..
            } = op
            else {
                break;
            };
            if *size > remaining
                || !is_text_media_type(media_type, path)
                || dohc_engine_files::is_access_marker(path)
                || !matches!(
                    classify_engine_file_path_normalized(path),
                    (PathClassification::Tracked, Some(normalized)) if normalized == path.as_str()
                )
                || !self.policy_tracks(path).unwrap_or(false)
                || !self.policy_admits_new_file(path)
            {
                break;
            }
            remaining -= size;
            candidates.push(AddedTextCandidate { path, media_type });
        }
        if candidates.len() < 2 {
            return None;
        }

        let captured_root = self.captured_root().ok()?;
        #[cfg(feature = "harness")]
        let mut prepare_phase = dohc_engine_storage::capture_phase::Phase::new(
            "parallel_prepare",
            self.provenance.correlation_id.as_deref(),
            candidates.len(),
            false,
        );
        let prepared =
            prepare_added_text_prefix_parallel(&self.shadow_root, captured_root, &candidates);
        #[cfg(feature = "harness")]
        {
            prepare_phase.finish("completed");
            drop(prepare_phase);
        }
        let prepared = match prepared {
            PreparedTextPrefix::Ready(prepared) => prepared,
            PreparedTextPrefix::FallbackFirst => return None,
            PreparedTextPrefix::RootMismatch { attempted } => {
                return Some(BatchIngestResult::Uncertain { attempted });
            }
        };
        debug_assert!(!prepared.is_empty());
        let pending = candidates
            .into_iter()
            .zip(prepared)
            .map(|(candidate, prepared)| self.prepared_text_capture(candidate, prepared))
            .collect();
        Some(self.commit_added_text_batch(pending))
    }

    fn ingest(
        &mut self,
        path: &str,
        size: u64,
        sha256: &str,
        media_type: &str,
        reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError> {
        // Capture claims a head written by another origin only when it
        // observed the disk transition, or a version change found bytes the
        // store lacks (`Changed` for both). On first sight (`Added`,
        // e.g. a fresh or reset manifest) stale disk bytes are
        // indistinguishable from a genuine edit, so a foreign head is left
        // intact — the path is still tracked (so the next real edit is seen
        // as `Changed` and captured), just not overwritten now. The store
        // still records bytes it holds nowhere over a head dohc placed there.
        let claim_foreign_head = matches!(reason, IngestReason::Changed);
        let provenance = self.provenance.for_path(path).for_ingest(reason);
        // Plan hashes and sizes describe the scan observation only. Re-read the
        // path so settled rapid writes coalesce to the latest disk state.
        let normalized = match classify_engine_file_path_normalized(path) {
            (PathClassification::Ignored, _) => return Ok(IngestOutcome::NotOwned),
            // Secret paths route to the encrypted store, never the plaintext
            // one (the secret floor outranks policy — `.dohc` files can never
            // unmark it). Same canonical-key rule as the tracked branch: a
            // scanned name that normalizes differently (a literal `%2eenv`)
            // must not create encrypted heads under an aliased key.
            (PathClassification::Secret, normalized) => {
                if normalized.as_deref() != Some(path) {
                    return Ok(IngestOutcome::NotOwned);
                }
                // Secret switch writes use the same suppression registry as
                // ordinary projections. Consume it before entering the
                // encrypted capture path, where an equal-content dedupe would
                // otherwise stamp the API tip as capture-owned.
                // A secret keeps its per-file label, except in the first
                // import.
                let summary = provenance
                    .summary
                    .filter(|summary| summary == FIRST_IMPORT_SUMMARY);
                return self.ingest_secret(
                    path,
                    (size, sha256),
                    claim_foreign_head,
                    claim_foreign_head,
                    CaptureProvenance {
                        summary,
                        ..provenance
                    },
                );
            }
            (PathClassification::Tracked, normalized) => normalized.ok_or(INGEST_FAILED)?,
        };
        // The domain stores under the CANONICAL relative path. A scanned disk
        // name that normalizes to a different key (e.g. a literal `a%2fb.md`
        // decoding to `a/b.md`) would persist content for a path that does not
        // exist on disk and could clobber the real file at that key. Refuse to
        // capture it — and never retire through it, the canonical key may
        // belong to another live file.
        if normalized != path {
            return Ok(IngestOutcome::NotOwned);
        }
        if !self.policy_tracks(path)? {
            // `.dohc/files.toml` narrowed the path out of engine ownership:
            // retire any stale head (TS: "Stopped tracking by policy") so
            // opted-out content is never left stale-but-authoritative.
            //
            // The driver rebuilds from captured state after a policy change.
            // Narrowed entries get a sentinel hash so unchanged files reach
            // this branch. Retaining those entries also preserves deletion
            // detection for files removed while the workspace was closed.
            //
            // A pending self-write identity must not outlive the exclusion:
            // if the path is tracked again later with the old settled bytes
            // on disk, a stale entry would suppress a genuine external
            // revert.
            self.self_writes.clear_path(&self.workspace_id, path);
            self.retire_head(path, false, Some("Stopped tracking by policy".to_owned()))?;
            return Ok(IngestOutcome::NotOwned);
        }
        if !self.policy_admits_new_file(path) && !self.respelled.contains(path) {
            let recorded = self.actor.has_file_blocking(
                self.workspace_id.clone(),
                self.version_id.clone(),
                path.to_owned(),
            );
            if !recorded.map_err(|_| INGEST_FAILED)? {
                return Ok(IngestOutcome::NotOwned);
            }
        }
        // A Changed observation resolves suppression against what the
        // re-read actually contains: a matching TEXT observation suppresses
        // (consuming that identity and its coalesced predecessors), a
        // non-matching one clears every pending identity, and a
        // binary/untracked resolution clears too — an entry left armed by
        // any of those would later suppress a genuine revert.
        let changed = matches!(reason, IngestReason::Changed);
        let current = self.read_current(path, media_type, path, None, sha256.is_empty())?;
        if matches!(current, CurrentContent::TooLarge)
            && let Some(kept) =
                self.keep_outgrown(path, (size, sha256), false, claim_foreign_head)?
        {
            if changed {
                self.self_writes.clear_path(&self.workspace_id, path);
            }
            return Ok(kept);
        }
        match current {
            CurrentContent::Text(text) => {
                // Report the identity of the bytes actually captured — the
                // re-read can be newer than the plan's scan observation, and
                // the manifest must record reality or a later revert to the
                // scan-time bytes would diff clean and never re-ingest.
                let size = text.len() as u64;
                let sha256 = hex_sha256(text.as_bytes());
                if changed && self.self_writes.consume(&self.workspace_id, path, &sha256) {
                    return Ok(IngestOutcome::Captured { size, sha256 });
                }
                let disposition =
                    self.ingest_text(path, text, &sha256, claim_foreign_head, provenance)?;
                if matches!(disposition, DomainIngest::WriteDeferred)
                    || (size > 0 && matches!(disposition, DomainIngest::HeldAsNewFile))
                {
                    self.remember_deferred_write(path, &sha256);
                }
                match disposition {
                    DomainIngest::Persisted => Ok(IngestOutcome::Captured { size, sha256 }),
                    DomainIngest::NameRefused => Ok(IngestOutcome::NotOwned),
                    // Foreign head left intact: track the disk identity so the
                    // next genuine edit arrives as `Changed` and is captured.
                    DomainIngest::ForeignHead => Ok(IngestOutcome::Captured { size, sha256 }),
                    DomainIngest::HeldAsNewFile => held_new_file_outcome(size),
                    DomainIngest::WriteDeferred => Ok(IngestOutcome::WriteDeferred),
                    DomainIngest::WaitsForSwitch => Ok(IngestOutcome::Captured { size, sha256 }),
                    DomainIngest::WaitsForPull => Ok(IngestOutcome::Deferred),
                    DomainIngest::Held => {
                        self.self_writes.clear_path(&self.workspace_id, path);
                        Ok(IngestOutcome::Held { size, sha256 })
                    }
                }
            }
            // It may have another name by now, which only a scan can tell.
            // Until then its older version isn't deleted.
            CurrentContent::Absent if outgrows_history(path, size) => Err(READ_FAILED),
            CurrentContent::Absent => {
                // Raced a delete between scan and re-read: retire like an
                // ordinary delete (pass provenance; no ownership label), and
                // report NotOwned so the manifest forgets the path. A refused
                // or deferred retire keeps the self-write identity: the file
                // can come back, and the rescan may find dohc's own bytes.
                match self.retire_deleted(path, None)? {
                    RetireOutcome::Retired => {
                        if changed {
                            self.self_writes.clear_path(&self.workspace_id, path);
                        }
                        Ok(IngestOutcome::NotOwned)
                    }
                    RetireOutcome::Deferred => Ok(IngestOutcome::RetireDeferred),
                }
            }
            CurrentContent::TooLarge | CurrentContent::NonOwnable => {
                if changed {
                    self.self_writes.clear_path(&self.workspace_id, path);
                }
                // Still present but no longer engine-ownable (symlink,
                // non-file): retire with the honest TS label so no
                // stale snapshot remains, and report NotOwned so the manifest
                // forgets the path instead of recording the planned ingest.
                //
                // A materialized Y.DOC head is exempt. A Y.Doc is bounded by
                // nothing, so its own settled artifact routinely lands past
                // the capture caps and arrives here as "non-ownable" — but it
                // is the engine's own output, not content that stopped being
                // ownable. Retiring it drops a document the user is actively
                // editing out of the engine on every reconcile.
                //
                // NOTE: the desktop capture layer answers the same question
                // with a different instrument — a `ydoc_docs` marker
                // (`hasYdocMarker`) rather than the head's origin. That is
                // deliberate, not drift. Origin is what this layer already
                // has in hand (the retire executor reads the head anyway);
                // the marker is what the TS layer already has (it lists file
                // metadata anyway). Origin is the stricter of the two — it
                // stops protecting as soon as an ordinary capture claims the
                // head — so this layer protects a subset of what TS protects
                // and self-heals rather than latching.
                let retired = self.retire_head_with(
                    path,
                    false,
                    Some("Stopped tracking non-text content".to_owned()),
                    false,
                    false,
                    None,
                    None,
                )?;
                if !retired {
                    self.unchanged_non_ownable.insert(path.to_owned());
                }
                Ok(IngestOutcome::NotOwned)
            }
            CurrentContent::Binary(bytes) => {
                if changed {
                    self.self_writes.clear_path(&self.workspace_id, path);
                }
                // Engine-ownable binary content persists as a BINHEAD binary
                // head (a text->binary flip replaces the text head in the
                // same transaction — no separate retire). The receipt carries
                // the bytes' identity, which equals the scanner's hash of the
                // same file bytes.
                let size = bytes.len() as u64;
                let sha256 = hex_sha256(&bytes);
                let disposition =
                    self.ingest_binary(path, bytes, &sha256, claim_foreign_head, provenance)?;
                if matches!(disposition, DomainIngest::WriteDeferred)
                    || (size > 0 && matches!(disposition, DomainIngest::HeldAsNewFile))
                {
                    self.remember_deferred_write(path, &sha256);
                }
                match disposition {
                    DomainIngest::Persisted => Ok(IngestOutcome::Captured { size, sha256 }),
                    DomainIngest::NameRefused => Ok(IngestOutcome::NotOwned),
                    DomainIngest::ForeignHead => Ok(IngestOutcome::Captured { size, sha256 }),
                    DomainIngest::HeldAsNewFile => held_new_file_outcome(size),
                    DomainIngest::WriteDeferred => Ok(IngestOutcome::WriteDeferred),
                    DomainIngest::WaitsForSwitch => Ok(IngestOutcome::Captured { size, sha256 }),
                    DomainIngest::WaitsForPull => Ok(IngestOutcome::Deferred),
                    DomainIngest::Held => Ok(IngestOutcome::Held { size, sha256 }),
                }
            }
        }
    }

    fn retire(&mut self, path: &str) -> Result<RetireOutcome, CaptureError> {
        self.retire_path(path, None)
    }

    fn retire_seen(&mut self, path: &str, sha256: &str) -> Result<RetireOutcome, CaptureError> {
        self.retire_path(path, Some(sha256))
    }

    fn retire_respelled(
        &mut self,
        path: &str,
        to: &Respelling,
    ) -> Result<RespelledRetire, CaptureError> {
        let respelled = matches!(
            classify_engine_file_path_normalized(path),
            (PathClassification::Tracked, Some(normalized)) if normalized == path
        ) && matches!(self.path_containment(path), Containment::Contained)
            && std::fs::symlink_metadata(self.shadow_root.join(path))
                .is_ok_and(|metadata| metadata.file_type().is_file())
            && stored_under_other_spelling(&self.shadow_root, path);
        if !respelled {
            return self.retire(path).map(RespelledRetire::from);
        }
        match self.record_respelling(path, to)? {
            Some(settled) => Ok(settled),
            None => self.retire_respelled_head(path, to),
        }
    }

    fn move_seen(&mut self, pair: &MovePair) -> MoveOutcome {
        if pair.outgrown() {
            return match self.record_outgrown_move(pair) {
                Ok(true) => {
                    self.self_writes.clear_path(&self.workspace_id, &pair.from);
                    MoveOutcome {
                        to: Ok(self.settle_outgrown_move(pair)),
                        from: Ok(RetireOutcome::Retired),
                    }
                }
                Ok(false) => move_apart(self, pair),
                // Apart, its old name would be recorded as deleted and nothing
                // new, so it waits, and the run stays clean.
                Err(KEEPS_OLD_NAME) => {
                    self.outgrown.insert(pair.to.clone());
                    MoveOutcome {
                        to: Ok(IngestOutcome::Deferred),
                        from: Ok(RetireOutcome::Deferred),
                    }
                }
                Err(error) => MoveOutcome {
                    to: Err(error),
                    from: Err(error),
                },
            };
        }
        // A move History did not record left nothing to undo, so the add and
        // the delete run as they would without it and report their own
        // errors. A rename committed before an error left the old path with
        // no file, so they then record nothing more.
        if let Ok(true) = self.record_move(pair) {
            self.self_writes.clear_path(&self.workspace_id, &pair.from);
            return MoveOutcome {
                to: Ok(IngestOutcome::Captured {
                    size: pair.size,
                    sha256: pair.sha256.clone(),
                }),
                from: Ok(RetireOutcome::Retired),
            };
        }
        // It grew past the size History keeps since the scan, so capturing it
        // apart would record its old name as deleted and nothing new.
        let grown = std::fs::symlink_metadata(self.shadow_root.join(&pair.to))
            .is_ok_and(|now| now.is_file() && outgrows_history(&pair.to, now.len()));
        if grown {
            return MoveOutcome {
                to: Err(READ_FAILED),
                from: Err(READ_FAILED),
            };
        }
        move_apart(self, pair)
    }
}

enum SecretContent {
    Text(Zeroizing<String>),
    /// Past the size History keeps.
    TooLarge,
    /// Absent, or present but not capturable secret text at this path.
    Untracked,
}

/// Reads all of `reader` into a buffer that is wiped when dropped. A full
/// buffer moves into a larger wiped one: a `Vec` that reallocates frees its
/// old copy without wiping it.
fn read_wiped(mut reader: impl Read, size_hint: usize) -> std::io::Result<Zeroizing<Vec<u8>>> {
    let mut bytes = Zeroizing::new(vec![0; size_hint.saturating_add(1)]);
    let mut filled = 0;
    loop {
        if filled == bytes.len() {
            let mut grown = Zeroizing::new(vec![0; bytes.len().saturating_mul(2)]);
            grown[..filled].copy_from_slice(&bytes);
            bytes = grown;
        }
        match reader.read(&mut bytes[filled..]) {
            Ok(0) => break,
            Ok(read) => filled += read,
            Err(err) if err.kind() == ErrorKind::Interrupted => {}
            Err(err) => return Err(err),
        }
    }
    bytes.truncate(filled);
    Ok(bytes)
}

pub(crate) enum LargeFileRead {
    Bytes(Vec<u8>),
    Missing,
    /// `.dohc/files.toml` leaves it out, or can't be read.
    Excluded,
    /// Text keeps its own cap.
    Text,
    TooLarge {
        byte_length: u64,
    },
}

/// Read a file that a person asked dohc to keep, as the scan reads a tracked
/// large file: never through a link, and never outside the workspace.
pub(crate) fn read_large_file(root: &Path, path: &str) -> Result<LargeFileRead, CaptureError> {
    let media_type = dohc_engine_files::media::media_type_for_path(path);
    if is_text_media_type(media_type, path) {
        return Ok(LargeFileRead::Text);
    }
    let captured_root = CapturedRoot::bind(root)?;
    match path_containment_with_root(root, path, || Ok(captured_root.canonical_path.as_path())) {
        Containment::Contained => {}
        Containment::Absent => return Ok(LargeFileRead::Missing),
        Containment::Escaped => return Err(ESCAPES_ROOT),
    }
    let byte_length = match std::fs::symlink_metadata(root.join(path)) {
        Ok(metadata) => metadata.len(),
        Err(error) if absent_error(&error) => return Ok(LargeFileRead::Missing),
        Err(_) => return Err(READ_FAILED),
    };
    if byte_length > dohc_engine_storage::MAX_BLOB_BYTES as u64 {
        return Ok(LargeFileRead::TooLarge { byte_length });
    }
    let content = read_contained_current(
        root,
        &captured_root.canonical_path,
        path,
        media_type,
        None,
        || Ok(true),
    )?;
    if !captured_root.still_names(root) {
        return Err(ESCAPES_ROOT);
    }
    match content {
        CurrentContent::Binary(bytes) => Ok(LargeFileRead::Bytes(bytes)),
        CurrentContent::Absent | CurrentContent::TooLarge | CurrentContent::NonOwnable => {
            Ok(LargeFileRead::Missing)
        }
        CurrentContent::Text(_) => Ok(LargeFileRead::Text),
    }
}

enum CurrentContent {
    Text(String),
    /// Present, engine-ownable binary bytes.
    Binary(Vec<u8>),
    /// Confirmed absent (raced a delete between scan and re-read).
    Absent,
    /// A regular file past the size History keeps. The older version stays.
    TooLarge,
    /// Present but not engine-ownable at this path (symlink, non-file).
    /// Split from [`CurrentContent::Absent`] so the retire can carry the
    /// honest TS label ("Stopped tracking non-text content") without
    /// mislabeling a plain raced delete.
    NonOwnable,
}

/// Parallel preparation already owns the generation's canonical root, so it
/// can apply the shared strict parent check without touching
/// `StoreCaptureSink`'s non-`Sync` policy state.
fn read_current_with_canonical_root(
    root: &Path,
    captured_root: &CapturedRoot,
    path: &str,
    media_type: &str,
) -> Result<CurrentContent, CaptureError> {
    if !captured_root.still_names(root) {
        return Err(ESCAPES_ROOT);
    }
    match path_containment_with_root(root, path, || Ok(captured_root.canonical_path.as_path())) {
        Containment::Contained => {
            let content = read_contained_current(
                root,
                &captured_root.canonical_path,
                path,
                media_type,
                None,
                // The ordinary path decides about a file past the cap.
                || Ok(false),
            )?;
            captured_root
                .still_names(root)
                .then_some(content)
                .ok_or(ESCAPES_ROOT)
        }
        Containment::Absent => Ok(CurrentContent::Absent),
        Containment::Escaped => Err(ESCAPES_ROOT),
    }
}

/// Read a path whose parent has already passed the generation's containment
/// check. Both the ordinary sink path and the bounded parallel preparation
/// path use this exact reopen, post-open containment, type, and size logic.
fn read_contained_current(
    root: &Path,
    canonical_root: &Path,
    path: &str,
    media_type: &str,
    moved: Option<&MovePair>,
    is_large_file: impl Fn() -> Result<bool, CaptureError>,
) -> Result<CurrentContent, CaptureError> {
    let absolute = root.join(path);
    // Advisory lstat mirror of the TS refusal (symlink leaf and non-file
    // entries are not engine-ownable); the no-follow open below is what
    // actually closes the check-then-open race.
    match std::fs::symlink_metadata(&absolute) {
        Ok(metadata) if !metadata.file_type().is_file() => {
            return Ok(CurrentContent::NonOwnable);
        }
        Ok(_) => {}
        Err(err) if absent_error(&err) => return Ok(CurrentContent::Absent),
        Err(_) => return Err(READ_FAILED),
    }
    let file = match open_no_follow(&absolute) {
        NoFollowOpen::Opened(file) => file,
        NoFollowOpen::Refused => return Ok(CurrentContent::NonOwnable),
        NoFollowOpen::Absent => return Ok(CurrentContent::Absent),
        NoFollowOpen::Failed => return Err(READ_FAILED),
    };
    verify_opened_containment(root, canonical_root, path, &file)?;
    let metadata = file.metadata().map_err(|_| READ_FAILED)?;
    if !metadata.file_type().is_file() {
        return Ok(CurrentContent::NonOwnable);
    }
    // The bytes below are read through the handle checked here, so the file
    // cannot be swapped between the check and the read.
    if moved.is_some_and(|pair| !pair.still_names(&file)) {
        return Ok(CurrentContent::Absent);
    }
    // Between the capture cap and the SCAN cap (64 MiB) the scanner still
    // lists the file, so a grow-past-capture-cap lands here. Past the scan
    // cap the plan classifies it `retained_unread` and the sink is never
    // called. Neither retires: both keep last-known-good rather than
    // false-deleting live user data behind an operational bound.
    let text_media = is_text_media_type(media_type, path);
    let tracked_large =
        !text_media && metadata.len() > MAX_CAPTURE_BINARY_BYTES && is_large_file()?;
    let content_cap = if text_media {
        MAX_CAPTURE_TEXT_BYTES
    } else if tracked_large {
        dohc_engine_storage::MAX_BLOB_BYTES as u64
    } else {
        MAX_CAPTURE_BINARY_BYTES
    };
    // A tracked file that grew after the scan listed it keeps its last version
    // until the next look.
    if metadata.len() > content_cap {
        return if tracked_large {
            Err(READ_FAILED)
        } else {
            Ok(CurrentContent::TooLarge)
        };
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(content_cap.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| READ_FAILED)?;
    if bytes.len() as u64 > content_cap {
        return if tracked_large || !text_media && is_large_file()? {
            Err(READ_FAILED)
        } else {
            Ok(CurrentContent::TooLarge)
        };
    }
    if !text_media {
        return Ok(CurrentContent::Binary(bytes));
    }
    match String::from_utf8(bytes) {
        Ok(text) if text.len() as u64 > MAX_CAPTURE_TEXT_BYTES => {
            // Genuine text over the text cap stays untracked (established TS
            // behavior), even though binary of the same size would be ownable.
            Ok(CurrentContent::TooLarge)
        }
        Ok(text) => Ok(CurrentContent::Text(text)),
        // A text-suffixed path can be binary in disguise (invalid UTF-8); the
        // store accepts that as binary up to the binary cap.
        Err(_) if path.to_ascii_lowercase().ends_with(".excalidraw") => {
            Ok(CurrentContent::NonOwnable)
        }
        Err(err) if err.as_bytes().len() as u64 > MAX_CAPTURE_BINARY_BYTES => {
            Ok(CurrentContent::TooLarge)
        }
        Err(err) => Ok(CurrentContent::Binary(err.into_bytes())),
    }
}

pub(crate) fn absent_error(err: &std::io::Error) -> bool {
    matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

enum Containment {
    Contained,
    Absent,
    Escaped,
}

/// Resolve a path's parent before resolving the root. This preserves the
/// established distinction: an absent path settles as absent, while any other
/// resolution error fails closed. The root resolver stays lazy so an absent
/// path does not introduce an unrelated root-resolution failure.
fn path_containment_with_root<'a>(
    root: &Path,
    rel_path: &str,
    canonical_root: impl FnOnce() -> Result<&'a Path, CaptureError>,
) -> Containment {
    let absolute = root.join(rel_path);
    let Some(parent) = absolute.parent() else {
        return Containment::Escaped;
    };
    let canonical_parent = match parent.canonicalize() {
        Ok(real) => real,
        Err(err) if absent_error(&err) => return Containment::Absent,
        Err(_) => return Containment::Escaped,
    };
    let Ok(canonical_root) = canonical_root() else {
        return Containment::Escaped;
    };
    // A root moved behind a symlink now resolves somewhere other than this
    // cached location and is refused. Replacing a directory in place at the
    // same canonical pathname remains indistinguishable by path, the same
    // identity limitation as the previous per-read resolution.
    contained_parent(canonical_root, rel_path, &canonical_parent)
}

/// The entries whose file the disk stores under that path, or another spelling
/// of its name, or no longer has. One it still reaches through a link or a
/// folder's other spelling was moved, and the scan can't prove that its old
/// path is gone. Nor can it when one of `heads` has the file's new spelling, or
/// the file is now too large to scan.
pub(crate) fn stored_or_gone(
    root: &Path,
    entries: Vec<CaptureManifestSeedEntry>,
    heads: &HashSet<String>,
) -> Vec<CaptureManifestSeedEntry> {
    let mut by_folder: BTreeMap<String, Vec<CaptureManifestSeedEntry>> = BTreeMap::new();
    for entry in entries {
        let folder = entry.path.rsplit_once('/').map_or("", |(folder, _)| folder);
        by_folder.entry(folder.to_owned()).or_default().push(entry);
    }
    let folders: Vec<&String> = by_folder.keys().collect();
    let spellings = dohc_engine_files::reconcile::PageDiskSpellings::new(&folders);
    let max_bytes = ScanBounds::default().max_file_bytes;
    let provable = |path: &str| {
        stored_spelling(root, path).is_none_or(|to| {
            !heads.contains(&to)
                && std::fs::symlink_metadata(root.join(&to))
                    .is_ok_and(|metadata| metadata.len() <= max_bytes)
        })
    };
    let mut kept = Vec::new();
    // One listing a folder: asking the disk how it spells each file costs
    // several times what the scan does.
    for (folder, entries) in by_folder {
        let Some(names) = folder_names(root, &folder, &spellings) else {
            continue;
        };
        kept.extend(entries.into_iter().filter(|entry| {
            let name = entry.path.rsplit('/').next().unwrap_or_default();
            names.contains(OsStr::new(name))
                || StdAbsenceProbe.confirms_absent(root, &entry.path) && provable(&entry.path)
        }));
    }
    kept
}

/// The names the disk lists in `folder`, or no names when it is gone. `None`
/// when the disk reaches it another way or can't list it.
fn folder_names(
    root: &Path,
    folder: &str,
    spellings: &dohc_engine_files::reconcile::PageDiskSpellings,
) -> Option<HashSet<OsString>> {
    let absolute = root.join(folder);
    let listed = if spellings.matches(root, folder) {
        std::fs::read_dir(absolute)
            .and_then(|listed| listed.map(|entry| Ok(entry?.file_name())).collect())
            .map(Some)
    } else {
        std::fs::symlink_metadata(absolute).map(|_| None)
    };
    match listed {
        Err(error) if absent_error(&error) => Some(HashSet::new()),
        listed => listed.ok().flatten(),
    }
}

/// The canonical location `rel_path` would have if NO ancestor were a
/// symlink: the canonical root joined with the lexical segments. Any symlink
/// anywhere in the chain — even one resolving inside the root — makes the
/// real canonical path differ from this, which is exactly the scanner-parity
/// rule (the `Scanner` never descends symlinked directories, so the sink must
/// never read through one either).
fn expected_absolute(real_root: &Path, rel_path: &str) -> PathBuf {
    let mut out = real_root.to_path_buf();
    for segment in rel_path.split('/') {
        out.push(segment);
    }
    out
}

/// Ancestor guard: the canonicalized parent must equal the canonical root
/// joined with the lexical parent segments — not merely resolve somewhere
/// under the root. Strict equality rejects a symlinked ancestor regardless of
/// where it points (off-root exfiltration and in-root aliasing).
/// Unresolvable-for-any-other-reason fails closed as a refusal.
///
/// One difference passes. The scan names a folder as History does, and a disk
/// that ignores case or Unicode normalization can store the same folder under
/// another spelling. No segment that differs may be a link.
fn contained_parent(canonical_root: &Path, rel_path: &str, canonical_parent: &Path) -> Containment {
    let parent_rel = rel_path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    if canonical_parent == expected_absolute(canonical_root, parent_rel)
        || canonical_parent
            .strip_prefix(canonical_root)
            .ok()
            .and_then(Path::to_str)
            .is_some_and(|stored| {
                let stored = if cfg!(windows) {
                    stored.replace('\\', "/")
                } else {
                    stored.to_owned()
                };
                only_respells(canonical_root, parent_rel, &stored)
            })
    {
        Containment::Contained
    } else {
        Containment::Escaped
    }
}

/// Post-open containment recheck: re-resolve the opened path and require its
/// exact name in its lexical location under the canonical root (same strict
/// rule as [`contained_parent`]). Catches an ancestor swapped to a symlink between
/// the pre-open check and the open. On Unix the opened descriptor's
/// (dev, ino) must also match the re-resolved path, so a swap-back cannot
/// hide a foreign descriptor.
fn verify_opened_containment(
    root: &Path,
    canonical_root: &Path,
    rel_path: &str,
    file: &File,
) -> Result<(), CaptureError> {
    let absolute = root.join(rel_path);
    let real = absolute.canonicalize().map_err(|_| ESCAPES_ROOT)?;
    let contained = real.parent().is_some_and(|parent| {
        matches!(
            contained_parent(canonical_root, rel_path, parent),
            Containment::Contained
        )
    });
    if !contained || real.file_name() != absolute.file_name() {
        return Err(ESCAPES_ROOT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let handle = file.metadata().map_err(|_| READ_FAILED)?;
        let resolved = std::fs::metadata(&real).map_err(|_| ESCAPES_ROOT)?;
        if handle.dev() != resolved.dev() || handle.ino() != resolved.ino() {
            return Err(ESCAPES_ROOT);
        }
    }
    #[cfg(windows)]
    {
        let _ = file;
    }
    Ok(())
}

enum NoFollowOpen {
    Opened(File),
    /// The leaf is a symlink/reparse point; not engine-ownable.
    Refused,
    Absent,
    Failed,
}

#[cfg(windows)]
fn open_no_follow(absolute: &Path) -> NoFollowOpen {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    // Open the reparse point itself (never its target), then refuse anything
    // reparse-tagged — symlinks, junctions, and other redirectors alike.
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    match OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(absolute)
    {
        Ok(file) => match file.metadata() {
            Ok(metadata) if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => {
                NoFollowOpen::Refused
            }
            Ok(_) => NoFollowOpen::Opened(file),
            Err(_) => NoFollowOpen::Failed,
        },
        Err(err) if absent_error(&err) => NoFollowOpen::Absent,
        Err(_) => NoFollowOpen::Failed,
    }
}

#[cfg(unix)]
fn open_no_follow(absolute: &Path) -> NoFollowOpen {
    use std::os::unix::fs::OpenOptionsExt;
    // O_NONBLOCK alongside O_NOFOLLOW: opening a FIFO swapped in after the
    // advisory lstat would otherwise BLOCK until a writer appears, hanging
    // the capture worker. A non-blocking open of a FIFO succeeds instantly
    // and the follow-up is_file() check rejects it; regular-file reads are
    // unaffected by the flag.
    match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(absolute)
    {
        Ok(file) => NoFollowOpen::Opened(file),
        Err(err) if err.raw_os_error() == Some(libc::ELOOP) => NoFollowOpen::Refused,
        Err(err) if absent_error(&err) => NoFollowOpen::Absent,
        Err(_) => NoFollowOpen::Failed,
    }
}

#[cfg(test)]
mod tests;
