//! Two-phase reconcile capture: durably apply operations, then acknowledge them.
//!
//! The default path sends each [`CaptureOp`](crate::reconcile::CaptureOp) to its
//! sink separately. A sink may durably batch a bounded all-ingest plan while
//! preserving one outcome per path. Only successfully applied paths enter the
//! acknowledgement receipt; failed paths retain their prior manifest entry and
//! keep the controller dirty for retry.
//!
//! The crash seam sits after one durable sink unit—an ordinary operation or a
//! committed batch prefix—and before the receipt records that unit. A restart
//! may therefore reapply domain transactions that already committed. That is
//! safe by contract: text/secret writes are
//! content-equality no-ops and deletes are absent-tip no-ops. The manifest is
//! never advanced past an unapplied path, while redundant replay cannot append
//! a second user-visible moment. Together those two halves prevent both lost
//! capture and double-journaling.
//!
//! This crate owns the sequencing and a narrow sink trait. The concrete desktop
//! adapter may route `Tracked` to `VersionedTextStore`, `Secret` to
//! `SecretFileStore`, and skip `Ignored` using [`crate::policy`], without
//! introducing the forbidden files -> domain dependency cycle.

use crate::CancellationToken;
use crate::error::FilesError;
use crate::floor::path_collision_key;
use crate::identity::FileIdentity;
use crate::reconcile::{CaptureOp, IngestReason, ReconcileController, ReconcilePlan, Respelling};
use dohc_engine_storage::FaultInjector;
#[cfg(feature = "fault-injection")]
use dohc_engine_storage::FaultPoint;
use std::borrow::Cow;
use std::collections::{BTreeSet, VecDeque};
use std::sync::Mutex;

/// A contained per-path domain apply failure. It is deliberately content-free.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("capture sink rejected the path: {reason}")]
pub struct CaptureError {
    pub reason: &'static str,
}

/// How a sink disposed of a planned ingest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IngestOutcome {
    /// The observed content was captured. The sink reports the size and
    /// lowercase-hex sha256 of the bytes it actually persisted — the manifest
    /// must record those, not the plan's scan-time observation: a re-reading
    /// sink can capture newer bytes than the scan hashed (rapid writes
    /// coalescing, or a change landing before the watcher was live), and a
    /// manifest recording the stale scan hash would silently skip the
    /// re-ingest if the file later reverted to those exact bytes.
    Captured { size: u64, sha256: String },
    /// The path is durably not engine-owned (policy-untracked, no longer
    /// engine-ownable content, or an unsafe name). The op is acknowledged —
    /// the disposition is settled, not retryable — but the manifest must
    /// forget the path rather than record it as captured, so a later
    /// ownership change (policy widened, content became ownable) re-ingests
    /// on the next scan instead of reading as already-captured.
    NotOwned,
    /// A live document session holds a new file, and its own settle records
    /// the content. The op is neither acknowledged nor failed, and the run
    /// stays clean. The manifest drops any entry it had for the path, so every
    /// later scan offers it again, even with bytes an earlier file there had.
    /// The capture driver asks for that scan once a session releases its
    /// lease. The copy of a file a pull took out of History waits the same
    /// way, until the pull is done.
    Deferred,
    /// An outside write waits for the document session. Keep the prior
    /// manifest entry so release retries it as a change to the recorded head.
    WriteDeferred,
    /// The file was gone when the sink read it, and retiring its record waits
    /// for a live document session, as with [`RetireOutcome::Deferred`]. The
    /// manifest keeps the path's entry, or the controller keeps the path as a
    /// retire candidate when it has none, so a later scan retires it.
    RetireDeferred,
    /// The bytes were durably observed but could not be recorded. A separate
    /// hold protects them; acknowledging this identity must not claim capture.
    Held { size: u64, sha256: String },
    /// The store holds a move to this path, and the file could not be read
    /// there. The manifest follows it with no hash, and the run fails, so
    /// another scan finds what became of it before anything relies on this one.
    MovedUnread { size: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldObservation {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// The actual content identity an applied ingest persisted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedIngest {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// Result of attempting one bounded batch prefix.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchIngestResult {
    /// The returned outcomes committed together and align with the same-size
    /// prefix of the requested operations.
    Committed(Vec<Result<IngestOutcome, CaptureError>>),
    /// The sink could not certify a commit for this many leading operations.
    /// They remain dirty and the capture crash seam must not be polled.
    Uncertain { attempted: usize },
}

/// The narrow downstream contract. The default path applies one idempotent
/// domain transaction per operation. A sink may override [`Self::ingest_batch`]
/// when it can commit a bounded all-ingest plan atomically while returning one
/// durable outcome per path.
pub trait CaptureSink {
    fn ingest(
        &mut self,
        path: &str,
        size: u64,
        sha256: &str,
        media_type: &str,
        reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError>;

    fn retire(&mut self, path: &str) -> Result<RetireOutcome, CaptureError>;

    /// [`Self::retire`] for a path capture last saw holding `sha256`.
    fn retire_seen(&mut self, path: &str, sha256: &str) -> Result<RetireOutcome, CaptureError> {
        let _ = sha256;
        self.retire(path)
    }

    /// Let go of `path`, a tracked spelling the reconcile proved respelled to
    /// `to`: the old spelling still opens the file, which is stored under the
    /// new one, and the plan ingests the new spelling. A sink that can keep the
    /// file's History records a rename. Otherwise the old spelling retires, and
    /// a head capture does not own may retire when it still holds the bytes
    /// found at `to`. [`RespelledRetire::Waits`] when it must wait, as while an
    /// editor has the file open; the new spelling then waits too.
    fn retire_respelled(
        &mut self,
        path: &str,
        to: &Respelling,
    ) -> Result<RespelledRetire, CaptureError> {
        let _ = to;
        self.retire(path).map(RespelledRetire::from)
    }

    /// Apply a file capture last saw at `pair.from` that the disk now shows
    /// at `pair.to` instead. A sink that can keep the file's History records
    /// a rename. Otherwise, and by default, the new path is captured as added
    /// and the old one retired, as two separate operations would be.
    fn move_seen(&mut self, pair: &MovePair) -> MoveOutcome {
        move_apart(self, pair)
    }

    /// Try one bounded all-ingest prefix. `None` asks the capture loop to use
    /// the ordinary contract for the first op, then try again. A committed
    /// result is one durability boundary; its non-empty outcomes must align
    /// with a prefix of `ops`. An uncertain result likewise consumes a
    /// non-empty prefix, but certifies no commit and therefore receives no
    /// post-commit crash poll.
    fn ingest_batch(&mut self, _ops: &[CaptureOp]) -> Option<BatchIngestResult> {
        None
    }
}

/// A file capture last saw at `from` that the disk now shows at `to`, with
/// the same bytes, or past the size History keeps whatever its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MovePair {
    pub from: String,
    pub to: String,
    pub size: u64,
    /// The bytes the scan found at `to`, which capture last saw at `from`
    /// unless the pair is [`Self::outgrown`]. Empty for a file past the size
    /// the scan reads.
    pub sha256: String,
    /// The media type of `to`.
    pub media_type: String,
    /// Which file the scan found at `to`, and its mtime then.
    pub file_identity: FileIdentity,
    pub mtime_ms: i64,
}

impl MovePair {
    /// Whether the file is past the size History keeps, so what moves is the
    /// older version History has.
    pub fn outgrown(&self) -> bool {
        crate::bounds::outgrows_history(&self.to, self.size)
    }

    /// Whether `file`, opened at `to`, is still the file the scan found
    /// there, unchanged: the same identity, size and mtime, and no other
    /// name. For an [`Self::outgrown`] one the identity is enough, because
    /// none of its bytes are recorded.
    pub fn still_names(&self, file: &std::fs::File) -> bool {
        if self.outgrown() {
            return FileIdentity::of_file(file) == Some(self.file_identity);
        }
        file.metadata().is_ok_and(|metadata| {
            metadata.len() == self.size && crate::hash::mtime_ms(&metadata) == self.mtime_ms
        }) && FileIdentity::of_file(file) == Some(self.file_identity)
            && crate::identity::link_count(file) == Some(1)
    }
}

/// How a sink disposed of a [`MovePair`]: one outcome for each path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveOutcome {
    pub to: Result<IngestOutcome, CaptureError>,
    pub from: Result<RetireOutcome, CaptureError>,
}

/// Capture `pair.to` as added, then retire `pair.from`, as for any other
/// change: [`CaptureSink::move_seen`] when the move is not recorded.
pub fn move_apart<S: CaptureSink + ?Sized>(sink: &mut S, pair: &MovePair) -> MoveOutcome {
    let to = sink.ingest(
        &pair.to,
        pair.size,
        &pair.sha256,
        &pair.media_type,
        IngestReason::Added,
    );
    let from = sink.retire_seen(&pair.from, &pair.sha256);
    MoveOutcome { to, from }
}

/// How a sink disposed of a planned retire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetireOutcome {
    Retired,
    /// A live document session holds the file, so the store keeps it until
    /// the session lets go. As with [`IngestOutcome::Deferred`], the op is
    /// neither acknowledged nor failed and the run stays clean. The manifest
    /// keeps the path, so the rescan the capture driver asks for once the
    /// session releases its lease retires it.
    Deferred,
}

/// How a sink disposed of a respelled path's retire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RespelledRetire {
    Retired,
    /// Refused for now. The path stays dirty for a later pass.
    Waits,
}

/// A retire that must wait for an editor makes the new spelling wait too.
impl From<RetireOutcome> for RespelledRetire {
    fn from(outcome: RetireOutcome) -> Self {
        match outcome {
            RetireOutcome::Retired => Self::Retired,
            RetireOutcome::Deferred => Self::Waits,
        }
    }
}

const RESPELLED_RETIRE_WAITS: CaptureError = CaptureError {
    reason: "respelled-retire-waits",
};

/// Bounded receipt from the apply phase.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureApplyResult {
    /// Paths safe for the controller to acknowledge as applied (captured
    /// ingests and completed retires).
    pub applied_paths: Vec<String>,
    /// The actual content identity of each applied ingest, in plan order.
    /// The manifest records these, never the plan's scan-time hash.
    pub captured: Vec<CapturedIngest>,
    /// Ingest paths the sink settled as [`IngestOutcome::NotOwned`]. They are
    /// acknowledged, but the controller manifest drops them instead of
    /// recording the plan's hash.
    pub not_owned_paths: Vec<String>,
    /// Sink failures, in deterministic plan order. These remain dirty.
    pub failed_applies: Vec<String>,
    /// Ops the sink deferred to a live document session, in plan order. They
    /// do not degrade the run, and their manifest entries are dropped unless
    /// they are in [`Self::deferred_retires`].
    pub deferred_paths: Vec<String>,
    /// The deferred paths whose record waits to be retired. Their manifest
    /// entries stay, or become retire candidates when there are none, so the
    /// next scan retires them.
    pub deferred_retires: Vec<String>,
    /// Outside writes waiting for a session, with their prior manifest kept.
    pub deferred_writes: Vec<String>,
    pub held_observations: Vec<HeldObservation>,
    /// The last path in the durable unit committed immediately before the
    /// injected crash. The whole plan remains unacknowledged, so a restarted
    /// controller safely retries that unit and any earlier committed units.
    pub crashed_after_durable_boundary: Option<String>,
    /// Scan degradation or any contained apply failure.
    pub degraded: bool,
}

impl CaptureApplyResult {
    /// Whether the apply phase reached the end without the crash seam firing.
    pub fn completed(&self) -> bool {
        self.crashed_after_durable_boundary.is_none()
    }
}

#[cfg(feature = "fault-injection")]
#[inline]
fn should_crash(faults: &dyn FaultInjector) -> bool {
    faults.poll(FaultPoint::CaptureAfterOpApplyBeforeAck) == dohc_engine_storage::FaultAction::Crash
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
fn should_crash(_faults: &dyn FaultInjector) -> bool {
    false
}

/// Apply a prepared plan. Sink errors are contained and surfaced in the
/// receipt; independent paths continue.
pub fn apply_reconcile_plan(
    plan: &ReconcilePlan,
    sink: &mut dyn CaptureSink,
    faults: &dyn FaultInjector,
) -> CaptureApplyResult {
    apply_reconcile_plan_cancellable(plan, sink, faults, &CancellationToken::new(), None)
}

/// The most waiting paths an import keeps. Further requests are dropped, and
/// those callers open once the import settles.
const MAX_IMPORT_PRIORITY_REQUESTS: usize = 16;

/// Lets callers waiting on single paths steer a running import of new files.
///
/// A request moves its path's pending ingest ahead of the rest of an all-Added
/// plan and applies it alone. `committed` runs after every durable unit, so a
/// caller that subscribed before its last check knows when to check again.
/// Both are advisory: a dropped request or wake only delays the caller until
/// the import settles.
pub struct ImportPriority {
    requested: Mutex<VecDeque<String>>,
    committed: Box<dyn Fn() + Send + Sync>,
}

impl ImportPriority {
    pub fn new(committed: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            requested: Mutex::new(VecDeque::new()),
            committed: Box::new(committed),
        }
    }

    pub fn request(&self, path: &str) {
        let mut requested = self
            .requested
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if requested.len() < MAX_IMPORT_PRIORITY_REQUESTS && !requested.iter().any(|p| p == path) {
            requested.push_back(path.to_owned());
        }
    }

    fn take(&self) -> Option<String> {
        self.requested
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pop_front()
    }
}

/// Apply a prepared plan, stopping cooperatively between bounded sink calls.
/// The unprocessed suffix is reported failed so acknowledgement leaves it
/// dirty for the next startup instead of losing it during close.
///
/// `priority` reorders only a plan of Added ingests, which are independent of
/// each other. A plan with retires keeps its order, so a respelled path's
/// retire still runs before its new spelling's ingest.
pub fn apply_reconcile_plan_cancellable(
    plan: &ReconcilePlan,
    sink: &mut dyn CaptureSink,
    faults: &dyn FaultInjector,
    cancel: &CancellationToken,
    priority: Option<&ImportPriority>,
) -> CaptureApplyResult {
    let mut receipt = Receipt::with_capacity(plan.ops.len());
    let reorderable = priority.is_some()
        && !plan.ops.iter().any(|op| crate::is_access_marker(op.path()))
        && plan.ops.iter().all(|op| {
            matches!(
                op,
                CaptureOp::Ingest {
                    reason: IngestReason::Added,
                    ..
                }
            )
        });
    let committed = || {
        if let Some(priority) = priority {
            (priority.committed)();
        }
    };
    let mut ops = Cow::Borrowed(plan.ops.as_slice());
    // Peers must receive a respelled path's retire before the new spelling's
    // ingest: on a disk that ignores case, a later retire deletes the new
    // file. When that retire has to wait, so does the ingest. Respelled
    // retires come first in a plan, so the set is complete once they ran.
    let mut unretired: BTreeSet<String> = BTreeSet::new();
    let next_waiting = |ops: &[CaptureOp], from: usize, unretired: &BTreeSet<String>| {
        if unretired.is_empty() {
            return ops.len();
        }
        ops[from..]
            .iter()
            .position(|op| {
                matches!(op, CaptureOp::Ingest { path, .. }
                    if unretired.contains(&path_collision_key(path)))
            })
            .map_or(ops.len(), |offset| from + offset)
    };
    // The next move's ingest at or after `from`. A plan with moves has
    // retires, so it is never reordered, and the boundary only moves forward.
    let next_move = |ops: &[CaptureOp], from: usize| {
        if plan.moves.is_empty() {
            return ops.len();
        }
        ops[from..]
            .iter()
            .position(
                |op| matches!(op, CaptureOp::Ingest { path, .. } if plan.moves.contains_key(path)),
            )
            .map_or(ops.len(), |offset| from + offset)
    };
    let mut move_boundary = next_move(&ops, 0);
    let mut waiting = ops.len();
    let mut waits_known = true;
    let mut cursor = 0;
    while cursor < ops.len() {
        if cancel.is_cancelled() {
            receipt.fail_all(&ops[cursor..]);
            break;
        }
        let mut alone = false;
        if reorderable
            && let Some(path) = priority.and_then(ImportPriority::take)
            && let Some(offset) = ops[cursor..].iter().position(|op| op.path() == path)
        {
            ops.to_mut()[cursor..=cursor + offset].rotate_right(1);
            alone = true;
        }
        // Only ingests wait, so the boundary is found once the loop reaches
        // one, after every respelled retire before it ran.
        if !waits_known && matches!(&ops[cursor], CaptureOp::Ingest { .. }) {
            waiting = next_waiting(&ops, cursor, &unretired);
            waits_known = true;
        }
        if cursor == waiting {
            // A move waits whole, so its old path is never retired alone.
            let unit = if move_at(plan, &ops, cursor).is_some() {
                2
            } else {
                1
            };
            receipt.fail_all(&ops[cursor..cursor + unit]);
            cursor += unit;
            waiting = next_waiting(&ops, cursor, &unretired);
            continue;
        }
        // A move is one unit: its new path's ingest, with its old path's
        // retire right after it.
        if let Some(pair) = move_at(plan, &ops, cursor) {
            let outcome = sink.move_seen(&pair);
            let applied = outcome.to.is_ok() || outcome.from.is_ok();
            if applied && should_crash(faults) {
                return receipt.crashed(&pair.to);
            }
            receipt.fold(&ops[cursor], outcome.to.map(Applied::from));
            receipt.fold(&ops[cursor + 1], outcome.from.map(Applied::from));
            if applied {
                committed();
            }
            cursor += 2;
            continue;
        }
        let marker_write = crate::is_access_marker(ops[cursor].path())
            && matches!(&ops[cursor], CaptureOp::Ingest { .. });
        let batchable = !alone
            && !marker_write
            && matches!(
                ops[cursor],
                CaptureOp::Ingest {
                    reason: IngestReason::Added,
                    ..
                }
            );
        // A batch stops before a move.
        if batchable && move_boundary < cursor {
            move_boundary = next_move(&ops, cursor);
        }
        let batch_end = waiting.min(move_boundary);
        if batchable && batch_end > cursor {
            match sink.ingest_batch(&ops[cursor..batch_end]) {
                Some(BatchIngestResult::Committed(outcomes)) => {
                    let count = outcomes.len();
                    if !valid_batch_prefix(&ops[cursor..batch_end], count) {
                        receipt.fail_all(&ops[cursor..]);
                        break;
                    }
                    let boundary = &ops[cursor + count - 1];
                    if should_crash(faults) {
                        return receipt.crashed(boundary.path());
                    }
                    for (op, outcome) in ops[cursor..cursor + count].iter().zip(outcomes) {
                        receipt.fold(op, outcome.map(Applied::from));
                    }
                    committed();
                    cursor += count;
                    continue;
                }
                Some(BatchIngestResult::Uncertain { attempted }) => {
                    if !valid_batch_prefix(&ops[cursor..batch_end], attempted) {
                        receipt.fail_all(&ops[cursor..]);
                        break;
                    }
                    receipt.fail_all(&ops[cursor..cursor + attempted]);
                    cursor += attempted;
                    continue;
                }
                None => {}
            }
        }

        let op = &ops[cursor];
        let outcome = match op {
            CaptureOp::Ingest {
                path,
                size,
                sha256,
                // Manifest bookkeeping consumed at acknowledgement; the sink
                // contract never sees it.
                mtime_ms: _,
                media_type,
                reason,
            } => sink
                .ingest(path, *size, sha256, media_type, *reason)
                .map(Applied::from),
            CaptureOp::Retire { path } => match plan.respelled_retires.get(path) {
                Some(to) => match sink.retire_respelled(path, to) {
                    Ok(RespelledRetire::Retired) => Ok(Applied::Retired),
                    Ok(RespelledRetire::Waits) => {
                        unretired.insert(path_collision_key(path));
                        waits_known = false;
                        Err(RESPELLED_RETIRE_WAITS)
                    }
                    Err(error) => Err(error),
                },
                None => match plan.removed_sha256.get(path) {
                    Some(sha256) => sink.retire_seen(path, sha256),
                    None => sink.retire(path),
                }
                .map(Applied::from),
            },
        };
        if outcome.is_ok() && should_crash(faults) {
            return receipt.crashed(op.path());
        }
        let applied = outcome.is_ok();
        if marker_write && !matches!(outcome, Ok(Applied::Ingested { .. })) {
            receipt.fail_all(&ops[cursor..]);
            break;
        }
        receipt.fold(op, outcome);
        if applied {
            committed();
        }
        cursor += 1;
    }
    receipt.finish(plan.degraded)
}

/// The move the plan pairs at `cursor`: an added path's ingest that the
/// plan moves from the path retired right after it.
fn move_at(plan: &ReconcilePlan, ops: &[CaptureOp], cursor: usize) -> Option<MovePair> {
    let CaptureOp::Ingest {
        path: to,
        size,
        sha256,
        mtime_ms,
        media_type,
        reason: IngestReason::Added,
    } = ops.get(cursor)?
    else {
        return None;
    };
    let from = plan.moves.get(to)?;
    let CaptureOp::Retire { path } = ops.get(cursor + 1)? else {
        return None;
    };
    (path == from).then_some(())?;
    Some(MovePair {
        from: from.clone(),
        to: to.clone(),
        size: *size,
        sha256: sha256.clone(),
        media_type: (*media_type).to_owned(),
        file_identity: *plan.file_identities.get(to)?,
        mtime_ms: *mtime_ms,
    })
}

fn valid_batch_prefix(ops: &[CaptureOp], count: usize) -> bool {
    count > 0
        && count <= ops.len()
        && ops[..count]
            .iter()
            .all(|op| matches!(op, CaptureOp::Ingest { path, reason: IngestReason::Added, .. } if !crate::is_access_marker(path)))
}

enum Applied {
    Ingested { size: u64, sha256: String },
    Retired,
    NotOwned,
    Deferred,
    DeferredWrite,
    DeferredRetire,
    Held { size: u64, sha256: String },
    MovedUnread { size: u64 },
}

impl From<RetireOutcome> for Applied {
    fn from(outcome: RetireOutcome) -> Self {
        match outcome {
            RetireOutcome::Retired => Self::Retired,
            RetireOutcome::Deferred => Self::DeferredRetire,
        }
    }
}

impl From<IngestOutcome> for Applied {
    fn from(outcome: IngestOutcome) -> Self {
        match outcome {
            IngestOutcome::Captured { size, sha256 } => Self::Ingested { size, sha256 },
            IngestOutcome::NotOwned => Self::NotOwned,
            IngestOutcome::Deferred => Self::Deferred,
            IngestOutcome::WriteDeferred => Self::DeferredWrite,
            IngestOutcome::RetireDeferred => Self::DeferredRetire,
            IngestOutcome::Held { size, sha256 } => Self::Held { size, sha256 },
            IngestOutcome::MovedUnread { size } => Self::MovedUnread { size },
        }
    }
}

struct Receipt {
    applied_paths: Vec<String>,
    captured: Vec<CapturedIngest>,
    not_owned_paths: Vec<String>,
    failed_applies: Vec<String>,
    deferred_paths: Vec<String>,
    deferred_retires: Vec<String>,
    deferred_writes: Vec<String>,
    held_observations: Vec<HeldObservation>,
}

impl Receipt {
    fn with_capacity(capacity: usize) -> Self {
        Self {
            applied_paths: Vec::with_capacity(capacity),
            captured: Vec::with_capacity(capacity),
            not_owned_paths: Vec::new(),
            failed_applies: Vec::new(),
            deferred_paths: Vec::new(),
            deferred_retires: Vec::new(),
            deferred_writes: Vec::new(),
            held_observations: Vec::new(),
        }
    }

    fn fold(&mut self, op: &CaptureOp, outcome: Result<Applied, CaptureError>) {
        match outcome {
            Ok(Applied::Ingested { size, sha256 }) => {
                self.applied_paths.push(op.path().to_owned());
                self.captured.push(CapturedIngest {
                    path: op.path().to_owned(),
                    size,
                    sha256,
                });
            }
            Ok(Applied::MovedUnread { size }) => {
                self.failed_applies.push(op.path().to_owned());
                let sha256 = String::new();
                self.fold(op, Ok(Applied::Ingested { size, sha256 }));
            }
            Ok(Applied::Retired) => self.applied_paths.push(op.path().to_owned()),
            Ok(Applied::NotOwned) => self.not_owned_paths.push(op.path().to_owned()),
            Ok(Applied::Deferred) => self.deferred_paths.push(op.path().to_owned()),
            Ok(Applied::DeferredWrite) => {
                self.deferred_paths.push(op.path().to_owned());
                self.deferred_writes.push(op.path().to_owned());
            }
            Ok(Applied::DeferredRetire) => {
                self.deferred_paths.push(op.path().to_owned());
                self.deferred_retires.push(op.path().to_owned());
            }
            Ok(Applied::Held { size, sha256 }) => self.held_observations.push(HeldObservation {
                path: op.path().to_owned(),
                size,
                sha256,
            }),
            Err(_) => self.failed_applies.push(op.path().to_owned()),
        }
    }

    fn fail_all(&mut self, ops: &[CaptureOp]) {
        self.failed_applies
            .extend(ops.iter().map(|op| op.path().to_owned()));
    }

    fn crashed(self, boundary_path: &str) -> CaptureApplyResult {
        CaptureApplyResult {
            applied_paths: self.applied_paths,
            captured: self.captured,
            not_owned_paths: self.not_owned_paths,
            failed_applies: self.failed_applies,
            deferred_paths: self.deferred_paths,
            deferred_retires: self.deferred_retires,
            deferred_writes: self.deferred_writes,
            held_observations: self.held_observations,
            crashed_after_durable_boundary: Some(boundary_path.to_owned()),
            degraded: true,
        }
    }

    fn finish(self, scan_degraded: bool) -> CaptureApplyResult {
        let degraded = scan_degraded || !self.failed_applies.is_empty();
        CaptureApplyResult {
            applied_paths: self.applied_paths,
            captured: self.captured,
            not_owned_paths: self.not_owned_paths,
            failed_applies: self.failed_applies,
            deferred_paths: self.deferred_paths,
            deferred_retires: self.deferred_retires,
            deferred_writes: self.deferred_writes,
            held_observations: self.held_observations,
            crashed_after_durable_boundary: None,
            degraded,
        }
    }
}

/// Apply a plan and, only when the phase reaches its end, acknowledge the
/// successful paths into the controller's manifest/generation.
pub fn apply_then_ack(
    controller: &mut ReconcileController,
    plan: &ReconcilePlan,
    sink: &mut dyn CaptureSink,
    faults: &dyn FaultInjector,
) -> Result<CaptureApplyResult, FilesError> {
    controller.ensure_plan_fresh(plan)?;
    let result = apply_reconcile_plan(plan, sink, faults);
    if result.completed() {
        controller.acknowledge_capture(plan, &result)?;
    }
    Ok(result)
}
