//! The durable materialization-**job** ledger. SQLite and the filesystem
//! cannot share one transaction, so the intent to write a file is made
//! durable first: a job row is committed in the same transaction as the
//! canonical state it materializes.
//! A separate filesystem pipeline (`dohc-engine-files::materialize`) then
//! executes pending jobs — temp-write, flush, atomic replace — and marks them
//! complete, replaying idempotently at startup after any crash.
//!
//! This module owns the DB side of that contract: the job row shape, the
//! phase-1 enqueue (composed into a caller's transaction), and the phase-2
//! query/complete/conflict transitions. The filesystem side lives in
//! `dohc-engine-files` (a core-crate portability guardrail keeps direct
//! user-tree filesystem writes out of `dohc-engine-storage`).

use crate::error::StorageError;
use rusqlite::{Connection, OptionalExtension, Transaction};

/// The expected on-disk state of the target immediately before the replace.
/// Revalidated by the filesystem pipeline: a mismatch means an external editor
/// wrote newer content, which must be preserved, never clobbered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Preimage {
    Absent,
    /// The target is expected to still hold exactly this content hash (an
    /// overwrite of known content).
    Present(String),
}

/// Filesystem operation represented by a durable materialization job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaterializationOperation {
    Write,
    Delete,
}

impl MaterializationOperation {
    fn as_str(self) -> &'static str {
        match self {
            MaterializationOperation::Write => "write",
            MaterializationOperation::Delete => "delete",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "write" => Some(MaterializationOperation::Write),
            "delete" => Some(MaterializationOperation::Delete),
            _ => None,
        }
    }
}

/// The status of a materialization job. Only [`JobStatus::Pending`] is replayed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobStatus {
    /// Enqueued, not yet materialized to disk.
    Pending,
    /// Materialized and durably recorded complete.
    Complete,
    /// The preimage revalidation found newer external content; the pipeline
    /// preserved both and did not overwrite. Terminal until a human/agent
    /// resolves it (never silently replayed).
    Conflict,
    /// A delete or newer publication superseded this job before it reached disk.
    /// Terminal; never replayed.
    Cancelled,
}

impl JobStatus {
    fn as_str(self) -> &'static str {
        match self {
            JobStatus::Pending => "pending",
            JobStatus::Complete => "complete",
            JobStatus::Conflict => "conflict",
            JobStatus::Cancelled => "cancelled",
        }
    }
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(JobStatus::Pending),
            "complete" => Some(JobStatus::Complete),
            "conflict" => Some(JobStatus::Conflict),
            "cancelled" => Some(JobStatus::Cancelled),
            _ => None,
        }
    }
}

/// Inputs to phase 1: the durable intent to materialize `content_sha256` at
/// `target_path`. Composed into the caller's canonical-state transaction so the
/// job and the state it reflects commit together or not at all.
#[derive(Debug, Clone)]
pub struct MaterializationJobSpec {
    pub job_id: String,
    pub workspace_id: String,
    pub target_path: String,
    pub content_sha256: String,
    pub preimage: Preimage,
    pub target_generation: i64,
    pub now_ms: i64,
}

/// A job loaded from the ledger for phase-2 execution / replay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializationJob {
    pub job_id: String,
    pub workspace_id: String,
    pub target_path: String,
    pub content_sha256: String,
    pub operation: MaterializationOperation,
    pub preimage: Preimage,
    pub target_generation: i64,
    pub status: JobStatus,
    pub created_at_ms: i64,
}

/// Enqueue a materialization job. The signature demands a `&Transaction`, not a
/// bare `&Connection`, so phase-1 atomicity (the job row + the canonical state
/// it reflects commit together, or neither) is **type-enforced**: enqueuing on
/// an autocommit connection — where each statement would commit independently —
/// is a compile error. Compose this into the same `write_with` transaction that
/// mutates the canonical state (`plan` step 1).
pub fn enqueue_job(
    tx: &Transaction<'_>,
    spec: &MaterializationJobSpec,
) -> Result<(), StorageError> {
    enqueue_operation(tx, spec, MaterializationOperation::Write)
}

/// Enqueue an explicit delete. Kept separate from [`enqueue_job`] so existing
/// write-producing domains cannot accidentally change operation semantics.
pub fn enqueue_delete_job(
    tx: &Transaction<'_>,
    spec: &MaterializationJobSpec,
) -> Result<(), StorageError> {
    enqueue_operation(tx, spec, MaterializationOperation::Delete)
}

const CANCEL_PENDING_JOBS_SCOPED_SQL: &str = "\
UPDATE materialization_jobs SET status = 'cancelled', completed_at_ms = ?3 \
WHERE workspace_id IN (?1, '') AND target_path = ?2 \
  AND status = 'pending' AND operation = 'write'";

const HAS_PENDING_JOB_SCOPED_SQL: &str = "\
SELECT EXISTS (SELECT 1 FROM materialization_jobs \
WHERE workspace_id IN (?1, '') AND target_path = ?2 AND status = 'pending')";

const MAX_COMPLETED_GENERATION_SCOPED_SQL: &str = "\
SELECT MAX(target_generation) FROM materialization_jobs \
WHERE workspace_id IN (?1, '') \
  AND target_path = ?2 AND status = 'complete' \
  AND job_id NOT LIKE 'version-switch-%'";

/// Cancel pending write jobs targeting `path` in the same transaction as the
/// delete that removes the path from `path_aliases`. Preserve a prior
/// pending DELETE for the same path. After the prior delete clears the target,
/// the replay ladder's "target already absent" short-circuit makes a later
/// delete idempotent even if its preimage is stale. An empty `workspace_id` is
/// the legacy global sentinel and matches every workspace's jobs for the path.
pub fn cancel_pending_jobs_for_path(
    tx: &Transaction<'_>,
    workspace_id: &str,
    path: &str,
    now_ms: i64,
) -> Result<usize, StorageError> {
    if workspace_id.is_empty() {
        tx.prepare_cached(
            "UPDATE materialization_jobs SET status = 'cancelled', completed_at_ms = ?2 \
             WHERE status = 'pending' AND operation = 'write' AND target_path = ?1",
        )
        .map_err(StorageError::persist)?
        .execute(rusqlite::params![path, now_ms])
        .map_err(StorageError::persist)
    } else {
        tx.prepare_cached(CANCEL_PENDING_JOBS_SCOPED_SQL)
            .map_err(StorageError::persist)?
            .execute(rusqlite::params![workspace_id, path, now_ms])
            .map_err(StorageError::persist)
    }
}

/// Insert or refresh a durable projection intent. Active-version switching
/// uses stable job ids so the same destination can be projected repeatedly
/// after another version has occupied the workspace folder.
pub fn upsert_projection_job(
    tx: &Transaction<'_>,
    spec: &MaterializationJobSpec,
    operation: MaterializationOperation,
) -> Result<(), StorageError> {
    let (present, preimage_sha): (i64, Option<&str>) = match &spec.preimage {
        Preimage::Absent => (0, None),
        Preimage::Present(sha) => (1, Some(sha.as_str())),
    };
    tx.execute(
        "INSERT INTO materialization_jobs \
         (job_id, workspace_id, target_path, content_sha256, preimage_present, preimage_sha256, \
          target_generation, status, created_at_ms, completed_at_ms, operation) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, NULL, ?9) \
         ON CONFLICT(job_id) DO UPDATE SET \
             workspace_id = excluded.workspace_id, \
             target_path = excluded.target_path, \
             content_sha256 = excluded.content_sha256, \
             preimage_present = excluded.preimage_present, \
             preimage_sha256 = excluded.preimage_sha256, \
             target_generation = excluded.target_generation, \
             status = 'pending', \
             created_at_ms = excluded.created_at_ms, \
             completed_at_ms = NULL, \
             operation = excluded.operation",
        rusqlite::params![
            spec.job_id,
            spec.workspace_id,
            spec.target_path,
            spec.content_sha256,
            present,
            preimage_sha,
            spec.target_generation,
            spec.now_ms,
            operation.as_str(),
        ],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

/// Record a write job that is already satisfied on disk, as `'complete'`.
/// Capture uses this: its bytes came FROM the file, so nothing must ever run —
/// but the completed-generation marker is what lets the materializer's
/// staleness gate supersede an older still-pending job for the same path.
/// Without it, a stale pending job whose preimage matches the just-captured
/// disk bytes could later run and regress disk behind the captured head.
///
/// Upsert, deliberately, for the two legitimate same-id cases:
/// - A rolled-back capture leaves its completed marker behind while the
///   moment's deletion frees its order; the next capture of the path derives
///   the same moment/job id and must reclaim the row (the fresh moment insert
///   succeeding proves the id was free in `moments`, so a surviving job row
///   is a dead remnant, never a live unrelated job).
/// - A deduped capture confirms a head whose creating write's own job may
///   still be pending (its content is by construction the head's sha — the
///   very bytes just verified on disk); flipping it complete records reality
///   and immunizes the path against older stale pending jobs.
pub fn record_completed_job(
    tx: &Transaction<'_>,
    spec: &MaterializationJobSpec,
) -> Result<(), StorageError> {
    let (present, preimage_sha): (i64, Option<&str>) = match &spec.preimage {
        Preimage::Absent => (0, None),
        Preimage::Present(sha) => (1, Some(sha.as_str())),
    };
    tx.execute(
        "INSERT INTO materialization_jobs \
         (job_id, workspace_id, target_path, content_sha256, preimage_present, preimage_sha256, \
          target_generation, status, created_at_ms, completed_at_ms, operation) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'complete', ?8, ?8, 'write') \
         ON CONFLICT(job_id) DO UPDATE SET \
             workspace_id = excluded.workspace_id, \
             target_path = excluded.target_path, \
             content_sha256 = excluded.content_sha256, \
             preimage_present = excluded.preimage_present, \
             preimage_sha256 = excluded.preimage_sha256, \
             target_generation = excluded.target_generation, \
             status = 'complete', \
             completed_at_ms = excluded.completed_at_ms, \
             operation = 'write'",
        rusqlite::params![
            spec.job_id,
            spec.workspace_id,
            spec.target_path,
            spec.content_sha256,
            present,
            preimage_sha,
            spec.target_generation,
            spec.now_ms,
        ],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

/// Record that CAPTURE observed this secret's plaintext in the workspace file.
///
/// That observation — a capture write, a capture retire, or a capture dedupe
/// that verified the bytes already match — is what lets capture claim or retire
/// the secret later. The caller-supplied `metadata_origin` cannot carry it:
/// RPC callers and replication peers choose that string, including the value
/// capture itself writes.
///
/// Scoped by workspace because `secret_moments` is keyed by
/// `(workspace_id, moment_id)` and RPC callers choose their own moment ids, so
/// a bare id can name a different workspace's moment. `after_present = 1`
/// selects write moments: a delete means the plaintext is gone, which grants
/// no ownership.
pub fn stamp_secret_capture_owned(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<(), StorageError> {
    tx.execute(
        "UPDATE secret_moments SET capture_owned = 1 \
         WHERE workspace_id = ?1 AND moment_id = ?2 AND after_present = 1",
        rusqlite::params![workspace_id, moment_id],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

fn enqueue_operation(
    tx: &Transaction<'_>,
    spec: &MaterializationJobSpec,
    operation: MaterializationOperation,
) -> Result<(), StorageError> {
    let (present, preimage_sha): (i64, Option<&str>) = match &spec.preimage {
        Preimage::Absent => (0, None),
        Preimage::Present(sha) => (1, Some(sha.as_str())),
    };
    tx.execute(
        "INSERT INTO materialization_jobs \
         (job_id, workspace_id, target_path, content_sha256, preimage_present, preimage_sha256, \
          target_generation, status, created_at_ms, completed_at_ms, operation) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, NULL, ?9)",
        rusqlite::params![
            spec.job_id,
            spec.workspace_id,
            spec.target_path,
            spec.content_sha256,
            present,
            preimage_sha,
            spec.target_generation,
            spec.now_ms,
            operation.as_str(),
        ],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

fn row_to_job(row: &rusqlite::Row<'_>) -> rusqlite::Result<MaterializationJob> {
    let present: i64 = row.get(4)?;
    let preimage_sha: Option<String> = row.get(5)?;
    let preimage = match (present, preimage_sha) {
        (0, None) => Preimage::Absent,
        (1, Some(sha)) if !sha.is_empty() => Preimage::Present(sha),
        _ => {
            return Err(invalid_job_field(
                4,
                rusqlite::types::Type::Integer,
                "invalid materialization preimage",
            ));
        }
    };
    let status_raw: String = row.get(7)?;
    let status = JobStatus::parse(&status_raw).ok_or_else(|| {
        invalid_job_field(
            7,
            rusqlite::types::Type::Text,
            "unknown materialization status",
        )
    })?;
    let operation_raw: String = row.get(9)?;
    let operation = MaterializationOperation::parse(&operation_raw).ok_or_else(|| {
        invalid_job_field(
            9,
            rusqlite::types::Type::Text,
            "unknown materialization operation",
        )
    })?;
    Ok(MaterializationJob {
        job_id: row.get(0)?,
        workspace_id: row.get(1)?,
        target_path: row.get(2)?,
        content_sha256: row.get(3)?,
        operation,
        preimage,
        target_generation: row.get(6)?,
        status,
        created_at_ms: row.get(8)?,
    })
}

fn invalid_job_field(
    index: usize,
    kind: rusqlite::types::Type,
    message: &'static str,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        index,
        kind,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message,
        )),
    )
}

const JOB_COLUMNS: &str = "job_id, workspace_id, target_path, content_sha256, preimage_present, \
     preimage_sha256, target_generation, status, created_at_ms, operation";

/// Every pending job, oldest first, then by id for determinism. The set the
/// filesystem pipeline replays at startup and executes on enqueue. Checked
/// deletes are left to their own recovery.
pub(crate) fn list_pending_jobs(
    conn: &Connection,
) -> Result<Vec<MaterializationJob>, StorageError> {
    let invalid_status: bool = conn
        .prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM materialization_jobs \
             WHERE status < ?1 \
                OR (status > ?1 AND status < ?2) \
                OR (status > ?2 AND status < ?3) \
                OR (status > ?3 AND status < ?4) \
                OR status > ?4)",
        )
        .map_err(StorageError::corrupt)?
        .query_row(
            [
                JobStatus::Cancelled.as_str(),
                JobStatus::Complete.as_str(),
                JobStatus::Conflict.as_str(),
                JobStatus::Pending.as_str(),
            ],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt)?;
    if invalid_status {
        return Err(StorageError::corrupt(invalid_job_field(
            7,
            rusqlite::types::Type::Text,
            "unknown materialization status",
        )));
    }
    list_jobs(conn, true)
}

pub(crate) fn list_jobs(
    conn: &Connection,
    pending_only: bool,
) -> Result<Vec<MaterializationJob>, StorageError> {
    let filter = if pending_only {
        "WHERE status = 'pending' AND job_id NOT GLOB 'restore-delete-mat_*'"
    } else {
        ""
    };
    // A note's writes can share a timestamp, and their ids sort by hash, so
    // moment order breaks their ties. Every other id sorts before `ydoc-mat_`,
    // as its NULL key does, so the order of other jobs is main's.
    let sql = format!(
        "SELECT {JOB_COLUMNS} FROM materialization_jobs j \
         {filter} ORDER BY created_at_ms ASC, \
         CASE WHEN job_id GLOB 'ydoc-mat_*' THEN \
           (SELECT m.moment_order FROM moments m \
            WHERE m.workspace_id = j.workspace_id AND m.moment_id = substr(j.job_id, 10)) \
         END ASC, job_id ASC"
    );
    let mut stmt = conn.prepare_cached(&sql).map_err(StorageError::corrupt)?;
    let rows = stmt
        .query_map([], row_to_job)
        .map_err(StorageError::corrupt)?;
    let mut jobs = Vec::new();
    for job in rows {
        jobs.push(job.map_err(StorageError::corrupt)?);
    }
    Ok(jobs)
}

/// Pending switch intents in the replay workspace, including legacy unscoped rows.
pub fn pending_switch_jobs_in(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Vec<(String, String)>, StorageError> {
    let mut statement = conn.prepare_cached(
        "SELECT job_id,target_path FROM materialization_jobs WHERE workspace_id IN (?1,'') AND status='pending' AND job_id GLOB 'version-switch-*'"
    ).map_err(StorageError::corrupt_public)?;
    statement
        .query_map([workspace_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(StorageError::corrupt_public)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StorageError::corrupt_public)
}

/// Without statistics SQLite picks the status index and reads every pending
/// job, so the query names its index.
fn pending_merge_deletes_sql() -> String {
    format!(
        "SELECT {JOB_COLUMNS} FROM materialization_jobs \
         INDEXED BY idx_materialization_jobs_pending_delete_preimage \
         WHERE status = 'pending' AND operation = 'delete' AND job_id GLOB 'merge-mat_*' \
           AND workspace_id IN (?1, '') AND preimage_present = 1 AND preimage_sha256 = ?2 \
         ORDER BY created_at_ms ASC, job_id ASC"
    )
}

/// Pending merge deletes in a workspace, including legacy unscoped rows, that
/// expect `preimage_sha256` at their path.
pub(crate) fn pending_merge_deletes_expecting(
    conn: &Connection,
    workspace_id: &str,
    preimage_sha256: &str,
) -> Result<Vec<MaterializationJob>, StorageError> {
    let mut stmt = conn
        .prepare_cached(&pending_merge_deletes_sql())
        .map_err(StorageError::corrupt)?;
    let rows = stmt
        .query_map([workspace_id, preimage_sha256], row_to_job)
        .map_err(StorageError::corrupt)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(StorageError::corrupt)
}

pub(crate) fn has_pending_job_for_path(
    conn: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<bool, StorageError> {
    if workspace_id.is_empty() {
        conn.prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM materialization_jobs \
             WHERE status = 'pending' AND target_path = ?1)",
        )
        .map_err(StorageError::corrupt)?
        .query_row([path], |row| row.get(0))
        .map_err(StorageError::corrupt)
    } else {
        conn.prepare_cached(HAS_PENDING_JOB_SCOPED_SQL)
            .map_err(StorageError::corrupt)?
            .query_row([workspace_id, path], |row| row.get(0))
            .map_err(StorageError::corrupt)
    }
}

/// What the writes still waiting at `path` expect to replace, for each write
/// that ends with `content_sha256` there or leads to one that does.
///
/// Which of them runs next is not known here. The store can also hold waiting
/// writes that will never run, such as one of a version that is not active. So
/// the caller compares the file on disk with all of these.
pub fn pending_write_preimages(
    conn: &Connection,
    workspace_id: &str,
    path: &str,
    content_sha256: &str,
) -> Result<Vec<Preimage>, StorageError> {
    let done = max_completed_generation_for_path(conn, workspace_id, path)?;
    let sql = format!(
        "SELECT {JOB_COLUMNS} FROM materialization_jobs \
         WHERE workspace_id IN (?1, '') AND target_path = ?2 \
           AND status = 'pending' AND operation = 'write' \
         ORDER BY created_at_ms, rowid"
    );
    let mut waiting: Vec<MaterializationJob> = conn
        .prepare(&sql)
        .and_then(|mut select| {
            select
                .query_map([workspace_id, path], row_to_job)?
                .collect()
        })
        .map_err(StorageError::corrupt)?;
    // A newer write that is done replaced the others.
    waiting.retain(|job| {
        job.job_id.starts_with("version-switch-")
            || done.is_none_or(|done| done <= job.target_generation)
    });
    let mut expected = Vec::new();
    let mut leads_to_it = vec![content_sha256.to_owned()];
    while let Some(index) = waiting
        .iter()
        .position(|job| leads_to_it.contains(&job.content_sha256))
    {
        let preimage = waiting.remove(index).preimage;
        if let Preimage::Present(sha256) = &preimage {
            leads_to_it.push(sha256.clone());
        }
        expected.push(preimage);
    }
    Ok(expected)
}

/// Change what a waiting job expects to find at its path.
pub fn set_job_preimage(
    tx: &Transaction<'_>,
    job_id: &str,
    preimage: &Preimage,
) -> Result<(), StorageError> {
    let sha256 = match preimage {
        Preimage::Absent => None,
        Preimage::Present(sha256) => Some(sha256),
    };
    tx.execute(
        "UPDATE materialization_jobs SET preimage_present = ?2, preimage_sha256 = ?3 \
         WHERE job_id = ?1",
        rusqlite::params![job_id, sha256.is_some(), sha256],
    )
    .map(drop)
    .map_err(StorageError::persist)
}

/// Load a single job by id.
pub fn load_job(
    conn: &Connection,
    job_id: &str,
) -> Result<Option<MaterializationJob>, StorageError> {
    let sql = format!("SELECT {JOB_COLUMNS} FROM materialization_jobs WHERE job_id = ?1");
    conn.query_row(&sql, [job_id], row_to_job)
        .optional()
        .map_err(StorageError::corrupt)
}

/// Transition a job to a terminal status. Idempotent: re-marking an already
/// terminal job to the same status is a no-op (the pipeline replay may mark a
/// job complete that a prior run already completed).
fn set_status(
    conn: &Connection,
    job_id: &str,
    status: JobStatus,
    now_ms: i64,
) -> Result<(), StorageError> {
    conn.execute(
        "UPDATE materialization_jobs SET status = ?2, completed_at_ms = ?3 WHERE job_id = ?1",
        rusqlite::params![job_id, status.as_str(), now_ms],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

/// Mark a job complete (its content is durably on disk).
///
/// Deliberately does not stamp secret capture ownership. The materializer
/// writing a secret's plaintext to disk is the engine projecting API state
/// outward, not capture observing the user's file; treating it as ownership
/// would let a disk delete retire an API-written secret. Ownership is stamped
/// only where capture itself observed the file — see
/// [`stamp_secret_capture_owned`].
pub fn mark_complete(conn: &Connection, job_id: &str, now_ms: i64) -> Result<(), StorageError> {
    set_status(conn, job_id, JobStatus::Complete, now_ms)?;
    crate::held_outside_changes::end_replaced_in(conn, job_id)
}

pub(crate) fn mark_cancelled(
    conn: &Connection,
    job_id: &str,
    now_ms: i64,
) -> Result<(), StorageError> {
    set_status(conn, job_id, JobStatus::Cancelled, now_ms)
}

/// The publication job id of moment `m`, from its recorded kind: binary
/// writes prefix the moment id with `binary-mat_` (the domain's
/// `binary_write_job_id`), text writes with `authored-mat_`. A job is that
/// moment's only when its workspace and generation also match the moment.
pub const MOMENT_PUBLICATION_JOB_SQL: &str = "CASE m.after_content_kind WHEN 'binary' \
     THEN 'binary-mat_' || m.moment_id ELSE 'authored-mat_' || m.moment_id END";

/// Record that the keyed write this job publishes never reached disk.
pub(crate) fn record_superseded_publication(
    conn: &Connection,
    job: &MaterializationJob,
) -> Result<(), StorageError> {
    conn.execute(
        &format!(
            "UPDATE engine_requests SET publication_outcome = 'superseded' \
             WHERE kind = 'versioned' AND publication_outcome IS NULL AND result_seq = \
             (SELECT m.moment_order FROM moments m WHERE m.workspace_id = ?1 \
              AND m.moment_order = ?2 AND {MOMENT_PUBLICATION_JOB_SQL} = ?3)"
        ),
        rusqlite::params![job.workspace_id, job.target_generation, job.job_id],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

/// Mark a job in conflict (newer external content was preserved; not clobbered).
pub(crate) fn mark_conflict(
    conn: &Connection,
    job_id: &str,
    now_ms: i64,
) -> Result<(), StorageError> {
    set_status(conn, job_id, JobStatus::Conflict, now_ms)
}

/// Requeue a conflict after the caller has proved that its conflicting disk
/// preimage is gone. The status predicate prevents an older recovery attempt
/// from reviving a job that another writer already completed or cancelled.
pub(crate) fn requeue_conflict(conn: &Connection, job_id: &str) -> Result<bool, StorageError> {
    conn.execute(
        "UPDATE materialization_jobs SET status = 'pending', completed_at_ms = NULL \
         WHERE job_id = ?1 AND status = 'conflict'",
        [job_id],
    )
    .map(|changed| changed == 1)
    .map_err(StorageError::persist)
}

/// Where a displaced file stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplacementState {
    /// The displaced file holds bytes the store does not have, and has not
    /// gone back to its path yet. Recovery puts it back.
    Open,
    /// The displaced file held bytes the store does not have, and could not
    /// go back to its path. It stays in the staging directory and this row is
    /// the evidence of that outside change until the engine captures it.
    Kept,
}

impl DisplacementState {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "open" => Some(DisplacementState::Open),
            "kept" => Some(DisplacementState::Kept),
            _ => None,
        }
    }
}

/// Inputs to [`open_displacement`] and [`keep_displacement`], for a file the
/// materializer moved off `target_path` into its staging directory.
#[derive(Debug, Clone)]
pub struct DisplacementSpec {
    pub job_id: String,
    pub workspace_id: String,
    /// Empty for a staged file no job identifies.
    pub target_path: String,
    /// File name, in the staging directory, the target moved to.
    pub displaced_name: String,
    /// The bytes the job expected to move aside, its preimage. Empty when no
    /// job identifies the file.
    pub expected_sha256: String,
    /// The bytes the job writes, or `None` for a delete.
    pub content_sha256: Option<String>,
    pub now_ms: i64,
}

/// A file the materializer moved off a target path whose bytes the store does
/// not have.
///
/// A moved file the store holds needs no row: it is deleted, and a crash
/// before that leaves a staged file whose name recovery decodes. Bytes the
/// store lacks get an `open` row before anything else happens to them. The
/// file then goes back to its path and the row is deleted, or the row turns
/// `kept` when the file cannot go back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Displacement {
    pub displacement_id: i64,
    pub job_id: String,
    pub workspace_id: String,
    pub target_path: String,
    pub displaced_name: String,
    pub expected_sha256: String,
    pub content_sha256: Option<String>,
    pub state: DisplacementState,
    /// For a kept file, the hash of the bytes it held when inspected. `None`
    /// when they could not be read whole: over the cap, not a regular file,
    /// unreadable, or still open for writing by another program. Replay
    /// inspects such a file again.
    pub displaced_sha256: Option<String>,
    pub created_at_ms: i64,
}

/// How [`resolve_displacement`] ends a row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplacementResolution<'a> {
    /// Delete the row: nothing is left at the displaced name.
    Discard,
    /// Keep the row as the evidence of an outside change.
    Keep { displaced_sha256: Option<&'a str> },
}

const DISPLACEMENT_COLUMNS: &str = "displacement_id, job_id, workspace_id, target_path, \
     displaced_name, expected_sha256, content_sha256, state, displaced_sha256, created_at_ms";

fn row_to_displacement(row: &rusqlite::Row<'_>) -> rusqlite::Result<Displacement> {
    let state_raw: String = row.get(7)?;
    let state = DisplacementState::parse(&state_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            7,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "unknown displacement state",
            )),
        )
    })?;
    Ok(Displacement {
        displacement_id: row.get(0)?,
        job_id: row.get(1)?,
        workspace_id: row.get(2)?,
        target_path: row.get(3)?,
        displaced_name: row.get(4)?,
        expected_sha256: row.get(5)?,
        content_sha256: row.get(6)?,
        state,
        displaced_sha256: row.get(8)?,
        created_at_ms: row.get(9)?,
    })
}

/// Which rows come first.
#[derive(Clone, Copy)]
enum Order {
    /// For evidence: in the order the outside changes happened.
    OldestFirst,
    /// For recovery: the last file moved off a path held its newest bytes, so
    /// it goes back first and an older displaced file then finds the name
    /// taken instead of taking it.
    NewestFirst,
}

fn query_displacements(
    conn: &Connection,
    filter: &str,
    order: Order,
    params: impl rusqlite::Params,
) -> Result<Vec<Displacement>, StorageError> {
    let direction = match order {
        Order::OldestFirst => "ASC",
        Order::NewestFirst => "DESC",
    };
    let sql = format!(
        "SELECT {DISPLACEMENT_COLUMNS} FROM materialization_displacements \
         WHERE {filter} ORDER BY displacement_id {direction}"
    );
    let mut stmt = conn.prepare_cached(&sql).map_err(StorageError::corrupt)?;
    let rows = stmt
        .query_map(params, row_to_displacement)
        .map_err(StorageError::corrupt)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(StorageError::corrupt)
}

/// Record that a staged file holds bytes the store does not have, before the
/// materializer moves anything to put it back. Returns the row id later
/// transitions name.
///
/// The engine runs with `synchronous = NORMAL`, where an operating-system
/// crash can lose recent commits while file renames survive. This commit alone
/// runs with `synchronous = FULL`, which syncs the WAL, so no rename that
/// follows outlives the row that says the file must not be deleted. Every
/// earlier commit is synced with it. The connection's own setting is restored
/// after.
pub(crate) fn open_displacement(
    conn: &Connection,
    spec: &DisplacementSpec,
) -> Result<i64, StorageError> {
    Ok(open_displacements(conn, std::slice::from_ref(spec))?[0])
}

/// Adopt a recovery sweep's unknown files with one WAL sync.
pub(crate) fn open_displacements(
    conn: &Connection,
    specs: &[DisplacementSpec],
) -> Result<Vec<i64>, StorageError> {
    if specs.is_empty() {
        return Ok(Vec::new());
    }
    with_full_commit(conn, |tx| {
        let mut ids = Vec::with_capacity(specs.len());
        for spec in specs {
            tx.execute(
                "INSERT INTO materialization_displacements \
             (job_id, workspace_id, target_path, displaced_name, expected_sha256, content_sha256, \
              state, displaced_sha256, created_at_ms, resolved_at_ms) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', NULL, ?7, NULL)",
                rusqlite::params![
                    spec.job_id,
                    spec.workspace_id,
                    spec.target_path,
                    spec.displaced_name,
                    spec.expected_sha256,
                    spec.content_sha256,
                    spec.now_ms,
                ],
            )
            .map_err(StorageError::persist)?;
            ids.push(tx.last_insert_rowid());
        }
        Ok(ids)
    })
}

/// Record a staged file that stays where it is as a `kept` row, in an
/// FULL commit before resolving it as kept.
pub(crate) fn keep_displacement(
    conn: &Connection,
    spec: &DisplacementSpec,
    displaced_sha256: Option<&str>,
) -> Result<(), StorageError> {
    let id = open_displacement(conn, spec)?;
    resolve_displacement(
        conn,
        id,
        DisplacementResolution::Keep { displaced_sha256 },
        None,
        spec.now_ms,
    )
}

/// Names held by displacement rows, including retained copies.
pub(crate) fn displacement_names(
    conn: &Connection,
) -> Result<std::collections::HashSet<String>, StorageError> {
    let mut query = conn
        .prepare("SELECT displaced_name FROM materialization_displacements")
        .map_err(StorageError::corrupt)?;
    query
        .query_map([], |row| row.get(0))
        .map_err(StorageError::corrupt)?
        .collect::<Result<_, _>>()
        .map_err(StorageError::corrupt)
}

/// End a row and, in the same transaction, give its job a terminal status if
/// the job is still pending.
pub(crate) fn resolve_displacement(
    conn: &Connection,
    displacement_id: i64,
    resolution: DisplacementResolution<'_>,
    job: Option<(&str, JobStatus)>,
    now_ms: i64,
) -> Result<(), StorageError> {
    let tx = conn
        .unchecked_transaction()
        .map_err(StorageError::persist)?;
    match resolution {
        DisplacementResolution::Discard => tx.execute(
            "DELETE FROM materialization_displacements WHERE displacement_id = ?1",
            [displacement_id],
        ),
        DisplacementResolution::Keep { displaced_sha256 } => tx.execute(
            "UPDATE materialization_displacements \
             SET state = 'kept', displaced_sha256 = ?2, resolved_at_ms = ?3 \
             WHERE displacement_id = ?1",
            rusqlite::params![displacement_id, displaced_sha256, now_ms],
        ),
    }
    .map_err(StorageError::persist)?;
    if let Some((job_id, status)) = job {
        tx.execute(
            "UPDATE materialization_jobs SET status = ?2, completed_at_ms = ?3 \
             WHERE job_id = ?1 AND status = 'pending'",
            rusqlite::params![job_id, status.as_str(), now_ms],
        )
        .map_err(StorageError::persist)?;
    }
    tx.commit().map_err(StorageError::persist)
}

/// Rows a replay must look at, newest first: every open row, and every kept
/// row whose bytes could not be read.
pub(crate) fn list_unsettled_displacements(
    conn: &Connection,
) -> Result<Vec<Displacement>, StorageError> {
    query_displacements(
        conn,
        "state = 'open' OR (state = 'kept' AND displaced_sha256 IS NULL)",
        Order::NewestFirst,
        [],
    )
}

/// Open rows for one path, from any job, newest first. An empty
/// `workspace_id` on either side matches every workspace.
pub(crate) fn list_unsettled_displacements_for_path(
    conn: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Vec<Displacement>, StorageError> {
    query_displacements(
        conn,
        "state = 'open' AND target_path = ?2 \
         AND (?1 = '' OR workspace_id = ?1 OR workspace_id = '')",
        Order::NewestFirst,
        [workspace_id, path],
    )
}

/// Every row of one job, in any state, newest first.
pub(crate) fn list_displacements_for_job(
    conn: &Connection,
    job_id: &str,
) -> Result<Vec<Displacement>, StorageError> {
    query_displacements(conn, "job_id = ?1", Order::NewestFirst, [job_id])
}

/// Kept rows for one workspace, oldest first. They are the outside changes the
/// engine has not captured yet.
pub(crate) fn list_kept_displacements(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Vec<Displacement>, StorageError> {
    query_displacements(
        conn,
        "state = 'kept' AND (workspace_id = ?1 OR workspace_id = '')",
        Order::OldestFirst,
        [workspace_id],
    )
}

/// Whether an open row names `path`: a replace moved bytes the store lacks
/// off that path and has not put them back yet, so its absence on disk is not
/// a delete. Staged files without a row are the materializer's to find. An
/// empty `workspace_id` on either side matches every workspace.
pub(crate) fn path_is_displaced(
    conn: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<bool, StorageError> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM materialization_displacements \
         WHERE state = 'open' AND target_path = ?2 \
           AND (?1 = '' OR workspace_id = ?1 OR workspace_id = ''))",
        [workspace_id, path],
        |row| row.get(0),
    )
    .map_err(StorageError::corrupt)
}

/// Whether the store holds content with this hash, as a text or binary blob.
pub fn holds_content(conn: &Connection, sha256: &str) -> Result<bool, StorageError> {
    conn.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM blobs WHERE sha256 = ?1) \
             OR EXISTS (SELECT 1 FROM binary_blobs WHERE sha256 = ?1)",
    )
    .map_err(StorageError::corrupt)?
    .query_row([sha256], |row| row.get(0))
    .map_err(StorageError::corrupt)
}

/// The number of pending jobs (cheap gauge for tests / startup logging).
pub(crate) fn pending_job_count(conn: &Connection) -> Result<i64, StorageError> {
    conn.query_row(
        "SELECT COUNT(*) FROM materialization_jobs WHERE status = 'pending'",
        [],
        |r| r.get(0),
    )
    .map_err(StorageError::corrupt)
}

/// The highest ordinary moment-order `target_generation` among complete jobs
/// for `path` in `workspace_id`, including legacy rows whose workspace
/// coordinate predates the column, or `None` if nothing has been materialized
/// there yet. An empty caller coordinate is itself a legacy global job, so its
/// fence spans every workspace. Active version projections (`version-switch-`
/// jobs) use snapshot timestamps, which are a different namespace and
/// therefore cannot participate in this ordering fence. The
/// materialization pipeline uses this to skip a pending ordinary job whose
/// generation is superseded by an already-materialized newer generation for
/// the same path (concurrent/out-of-order jobs must never regress a path).
pub(crate) fn max_completed_generation_for_path(
    conn: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<Option<i64>, StorageError> {
    // MAX over an empty set yields a single NULL row → `None`.
    if workspace_id.is_empty() {
        conn.prepare_cached(
            "SELECT MAX(target_generation) FROM materialization_jobs \
             WHERE target_path = ?1 AND status = 'complete' \
               AND job_id NOT LIKE 'version-switch-%'",
        )
        .map_err(StorageError::corrupt)?
        .query_row([path], |r| r.get::<_, Option<i64>>(0))
        .map_err(StorageError::corrupt)
    } else {
        conn.prepare_cached(MAX_COMPLETED_GENERATION_SCOPED_SQL)
            .map_err(StorageError::corrupt)?
            .query_row([workspace_id, path], |r| r.get::<_, Option<i64>>(0))
            .map_err(StorageError::corrupt)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetainedDisplacement {
    pub displacement_id: i64,
    pub job_id: String,
    pub workspace_id: String,
    pub target_path: String,
    pub source_path: String,
    pub device: String,
    pub inode: String,
    pub digest: String,
    pub size: i64,
    pub mtime: String,
    pub ctime: String,
    pub changed_at_ms: i64,
    /// The source's volume cannot refuse to unlink a file a process has open,
    /// so the sweep never releases it. Only an explicit delete does.
    pub busy_check_unsupported: bool,
}

/// What `release_blocked` records for a volume that cannot refuse to unlink
/// an open file.
const BUSY_CHECK_UNSUPPORTED: &str = "busy-check-unsupported";

const RETAINED_COLUMNS: &str = "displacement_id,job_id,workspace_id,target_path,source_path,device,inode,digest,size,mtime,ctime,changed_at_ms,release_blocked IS NOT NULL";

fn retained_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RetainedDisplacement> {
    Ok(RetainedDisplacement {
        displacement_id: r.get(0)?,
        job_id: r.get(1)?,
        workspace_id: r.get(2)?,
        target_path: r.get(3)?,
        source_path: r.get(4)?,
        device: r.get(5)?,
        inode: r.get(6)?,
        digest: r.get(7)?,
        size: r.get(8)?,
        mtime: r.get(9)?,
        ctime: r.get(10)?,
        changed_at_ms: r.get(11)?,
        busy_check_unsupported: r.get(12)?,
    })
}

fn release_blocked(row: &RetainedDisplacement) -> Option<&'static str> {
    row.busy_check_unsupported.then_some(BUSY_CHECK_UNSUPPORTED)
}

pub(crate) fn retained_rows(
    conn: &Connection,
    after: i64,
) -> Result<Vec<RetainedDisplacement>, StorageError> {
    let mut q = conn
        .prepare_cached(&format!("SELECT {RETAINED_COLUMNS} FROM materialization_retained WHERE displacement_id>?1 ORDER BY displacement_id LIMIT 128"))
        .map_err(StorageError::corrupt)?;
    q.query_map([after], retained_row)
        .map_err(StorageError::corrupt)?
        .collect::<Result<_, _>>()
        .map_err(StorageError::corrupt)
}

/// The retained row with `id`, if it is still retained.
pub(crate) fn retained_row_by_id(
    conn: &Connection,
    id: i64,
) -> Result<Option<RetainedDisplacement>, StorageError> {
    use rusqlite::OptionalExtension;
    conn.prepare_cached(&format!(
        "SELECT {RETAINED_COLUMNS} FROM materialization_retained WHERE displacement_id=?1"
    ))
    .map_err(StorageError::corrupt)?
    .query_row([id], retained_row)
    .optional()
    .map_err(StorageError::corrupt)
}

/// How many of a workspace's retained originals the sweep can never release,
/// and their logical size in bytes. Read from the rows alone.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RetainedSummary {
    pub count: i64,
    pub bytes: i64,
}

pub(crate) fn retained_summary(
    conn: &Connection,
    workspace_id: &str,
) -> Result<RetainedSummary, StorageError> {
    conn.prepare_cached(
        "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM materialization_retained \
         WHERE workspace_id=?1 AND release_blocked IS NOT NULL",
    )
    .map_err(StorageError::corrupt)?
    .query_row([workspace_id], |r| {
        Ok(RetainedSummary {
            count: r.get(0)?,
            bytes: r.get(1)?,
        })
    })
    .map_err(StorageError::corrupt)
}

/// A workspace's retained originals the sweep can never release, oldest
/// first, after `after`, whose quiet period ended by `quiet_before_ms`.
/// Unfinished jobs and holds are the caller's to check.
pub(crate) fn blocked_retained_rows(
    conn: &Connection,
    workspace_id: &str,
    quiet_before_ms: i64,
    after: i64,
    limit: i64,
) -> Result<Vec<RetainedDisplacement>, StorageError> {
    conn.prepare_cached(&format!(
        "SELECT {RETAINED_COLUMNS} FROM materialization_retained \
         WHERE workspace_id=?1 AND release_blocked IS NOT NULL AND changed_at_ms<=?2 \
           AND displacement_id>?3 \
         ORDER BY displacement_id LIMIT ?4"
    ))
    .map_err(StorageError::corrupt)?
    .query_map(
        rusqlite::params![workspace_id, quiet_before_ms, after, limit],
        retained_row,
    )
    .map_err(StorageError::corrupt)?
    .collect::<Result<_, _>>()
    .map_err(StorageError::corrupt)
}

/// Whether recovery may still need `row`'s original: its job has not
/// finished, or an open or kept displacement names the same staged file.
pub(crate) fn retained_original_needed(
    conn: &Connection,
    row: &RetainedDisplacement,
) -> Result<bool, StorageError> {
    let name = row.source_path.rsplit('/').next().unwrap_or_default();
    conn.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM materialization_jobs \
             WHERE job_id=?1 AND status='pending') \
         OR EXISTS (SELECT 1 FROM materialization_displacements \
             WHERE job_id=?1 AND displaced_name=?2)",
    )
    .map_err(StorageError::corrupt)?
    .query_row([row.job_id.as_str(), name], |r| r.get(0))
    .map_err(StorageError::corrupt)
}

/// Record whether row `row`'s volume can refuse to unlink an open file, as
/// read from its source's descriptor, unless the row changed since.
pub(crate) fn record_retained_busy_check(
    conn: &Connection,
    row: &RetainedDisplacement,
    unsupported: bool,
) -> Result<(), StorageError> {
    conn.execute(
        "UPDATE materialization_retained SET release_blocked=?2 \
         WHERE displacement_id=?1 AND device=?3 AND inode=?4 AND digest=?5 AND changed_at_ms=?6",
        rusqlite::params![
            row.displacement_id,
            unsupported.then_some(BUSY_CHECK_UNSUPPORTED),
            row.device,
            row.inode,
            row.digest,
            row.changed_at_ms
        ],
    )
    .map_err(StorageError::persist)?;
    Ok(())
}

/// What dohc saved for a staged Windows file before it made the file
/// private.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StagedDacl {
    /// The file's own DACL, in SDDL, to give back when it leaves staging.
    Saved(String),
    /// Why dohc left the file's DACL as it is.
    Left(String),
}

pub(crate) fn with_full_commit<T>(
    conn: &Connection,
    f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T, StorageError>,
) -> Result<T, StorageError> {
    crate::durability::with_full_synchronous(conn, |conn| {
        #[cfg(any(test, feature = "test-support"))]
        let changes = conn.total_changes();
        let tx = conn
            .unchecked_transaction()
            .map_err(StorageError::persist)?;
        let value = f(&tx)?;
        tx.commit().map_err(StorageError::persist)?;
        #[cfg(any(test, feature = "test-support"))]
        crate::durability::watch::committed(conn, changes);
        Ok(value)
    })
}

pub(crate) fn retain(conn: &Connection, row: &RetainedDisplacement) -> Result<i64, StorageError> {
    // A lost row is reconstructed from the staged name during recovery.
    // Keep the ordinary NORMAL commit off the per-save fsync path.
    conn.execute("INSERT INTO materialization_retained(job_id,workspace_id,target_path,source_path,device,inode,digest,size,mtime,ctime,changed_at_ms,release_blocked) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12) ON CONFLICT(source_path) DO NOTHING",rusqlite::params![row.job_id,row.workspace_id,row.target_path,row.source_path,row.device,row.inode,row.digest,row.size,row.mtime,row.ctime,row.changed_at_ms,release_blocked(row)]).map_err(StorageError::persist)?;
    conn.query_row(
        "SELECT displacement_id FROM materialization_retained WHERE source_path=?1",
        [&row.source_path],
        |r| r.get(0),
    )
    .map_err(StorageError::corrupt)
}

pub(crate) fn record_retained_read(
    conn: &Connection,
    old: &RetainedDisplacement,
    new: &RetainedDisplacement,
    bytes: &[u8],
    now_ms: i64,
) -> Result<(), StorageError> {
    if crate::hex_sha256(bytes) != new.digest || bytes.len() > crate::MAX_MATERIALIZE_BYTES {
        return Err(StorageError::InvalidInput {
            reason: "retained read bytes do not match the bounded digest",
        });
    }
    // A read version can be overwritten before recovery or source release.
    // FULL keeps those exact bytes even when the staged inode later changes.
    with_full_commit(conn, |tx| {
        let updated=tx.execute("UPDATE materialization_retained SET digest=?2,size=?3,mtime=?4,ctime=?5,changed_at_ms=?6,device=?9,inode=?10,release_blocked=?11 WHERE displacement_id=?1 AND digest=?7 AND changed_at_ms=?8",rusqlite::params![old.displacement_id,new.digest,new.size,new.mtime,new.ctime,now_ms,old.digest,old.changed_at_ms,new.device,new.inode,release_blocked(new)]).map_err(StorageError::persist)?;
        if updated == 1 && new.digest != old.digest {
            tx.execute("INSERT OR IGNORE INTO materialization_displacement_reads(workspace_id,displacement_id,job_id,target_path,sha256,bytes,observed_at_ms) VALUES(?1,?2,?3,?4,?5,?6,?7)",rusqlite::params![old.workspace_id,format!("retained:{}",old.displacement_id),old.job_id,old.target_path,new.digest,bytes,now_ms]).map_err(StorageError::persist)?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EngineStore, NoFaults, hex_sha256};

    /// Each write is its id, the bytes it expects, the bytes it ends with, its
    /// generation and whether it is done. `head` is what History has.
    #[test]
    fn waiting_writes_expect_what_leads_to_the_head() {
        type Write = (&'static str, Option<&'static str>, &'static str, i64, bool);
        let case = |head: &str, writes: &[Write]| {
            let dir = dohc_test_scratch::ScratchDir::new_named("waiting-write").unwrap();
            let mut store = EngineStore::open(&dir.join("engine.db"), 1).unwrap();
            for (_, _, ends_with, _, _) in writes {
                store.put_binary_blob(ends_with.as_bytes()).unwrap();
            }
            store
                .write_with(&NoFaults, |tx| {
                    for (now, (id, expects, ends_with, generation, done)) in (1..).zip(writes) {
                        let spec = MaterializationJobSpec {
                            job_id: (*id).to_owned(),
                            workspace_id: "ws".to_owned(),
                            target_path: "film.mov".to_owned(),
                            content_sha256: hex_sha256(ends_with.as_bytes()),
                            preimage: expects.map_or(Preimage::Absent, |bytes| {
                                Preimage::Present(hex_sha256(bytes.as_bytes()))
                            }),
                            target_generation: *generation,
                            now_ms: now,
                        };
                        if *done {
                            record_completed_job(tx, &spec)?;
                        } else {
                            enqueue_job(tx, &spec)?;
                        }
                    }
                    Ok::<_, StorageError>(())
                })
                .unwrap();
            store
                .read_with(|conn| {
                    pending_write_preimages(conn, "ws", "film.mov", &hex_sha256(head.as_bytes()))
                })
                .unwrap()
        };
        let present = |bytes: &str| Preimage::Present(hex_sha256(bytes.as_bytes()));

        assert_eq!(
            case("b", &[("write", Some("a"), "b", 1, false)]),
            [present("a")]
        );
        // Two that both still wait. The disk has what the first expects.
        let both = [
            ("first", Some("a"), "b", 1, false),
            ("second", Some("b"), "c", 2, false),
        ];
        assert_eq!(case("c", &both), [present("b"), present("a")]);
        // The second was rolled back.
        let rolled_back = [both[0], ("rollback-restore_1", Some("c"), "b", 3, false)];
        assert_eq!(case("b", &rolled_back), [present("a"), present("c")]);
        // A newer save replaced the only one.
        let replaced = [
            ("old", Some("a"), "b", 1, false),
            ("saved", Some("b"), "c", 2, true),
        ];
        assert_eq!(case("c", &replaced), []);
        let saved_back = [replaced[0], replaced[1], ("again", Some("c"), "b", 3, true)];
        assert_eq!(case("b", &saved_back), []);
        // It replaced a version switch, and a newer write waits.
        let after_a_switch = [
            ("version-switch-mat_1", Some("a"), "b", 900, false),
            ("saved", Some("b"), "c", 2, true),
            ("newer", Some("c"), "d", 3, false),
        ];
        assert_eq!(case("d", &after_a_switch), [present("c")]);
        // A version that is not active has its deleted file waiting to return,
        // with other bytes or the same ones.
        let write = ("write", Some("a"), "b", 1, false);
        let elsewhere = |bytes| ("rollback-restore_1", None, bytes, 2, false);
        assert_eq!(case("b", &[write, elsewhere("other")]), [present("a")]);
        assert_eq!(
            case("b", &[write, elsewhere("b")]),
            [present("a"), Preimage::Absent]
        );
        // The write expects no file.
        assert_eq!(
            case("b", &[("write", None, "b", 1, false)]),
            [Preimage::Absent]
        );
    }

    /// Each save replaces what was saved for the file, a reason or a DACL,
    /// and the folder it is in, and an unknown reason is refused.
    #[test]
    fn a_staged_dacl_holds_the_last_save() {
        let dir = dohc_test_scratch::ScratchDir::new_named("staged-dacls").unwrap();
        let store = crate::EngineStore::open(&dir.join("engine.db"), 1).unwrap();
        let saved = |dacl: &str| StagedDacl::Saved(dacl.to_owned());
        let left = |reason: &str| StagedDacl::Left(reason.to_owned());
        store
            .save_staged_dacl("a", "x", &saved("D:AI(A;ID;FR;;;BU)"), 1)
            .unwrap();
        store
            .save_staged_dacl("a", "y", &saved("D:P(A;;FA;;;SY)"), 2)
            .unwrap();
        assert_eq!(
            store.staged_dacl("a").unwrap(),
            Some(saved("D:P(A;;FA;;;SY)"))
        );
        store
            .save_staged_dacl("a", "x", &left("hard-links"), 3)
            .unwrap();
        assert_eq!(store.staged_dacl("a").unwrap(), Some(left("hard-links")));

        store
            .save_staged_dacl("b", "x", &left("hard-links"), 1)
            .unwrap();
        assert_eq!(store.staged_dacl("b").unwrap(), Some(left("hard-links")));
        store
            .save_staged_dacl("b", "x", &left("other-owner"), 2)
            .unwrap();
        assert_eq!(store.staged_dacl("b").unwrap(), Some(left("other-owner")));
        store.save_staged_dacl("b", "x", &saved("D:"), 3).unwrap();
        assert_eq!(store.staged_dacl("b").unwrap(), Some(saved("D:")));

        assert!(
            store
                .save_staged_dacl("c", "x", &left("unknown"), 1)
                .is_err()
        );
        store.save_staged_dacl("c", "y", &saved("D:"), 1).unwrap();
        assert_eq!(store.staged_dacls_in("x").unwrap(), ["a", "b"]);
        assert_eq!(store.staged_dacls_in("y").unwrap(), ["c"]);
        store.forget_staged_dacls(&["a".to_owned()]).unwrap();
        assert_eq!(store.staged_dacl("a").unwrap(), None);
        assert_eq!(store.staged_dacls_in("x").unwrap(), ["b"]);
    }

    #[test]
    fn scoped_materialization_queries_use_workspace_path_status_index_and_preserve_semantics() {
        let dir = dohc_test_scratch::ScratchDir::new_named("mat-index").unwrap();
        let mut store = crate::EngineStore::open(&dir.join("engine.db"), 1).unwrap();
        let sha = store.put_binary_blob(b"payload").unwrap();

        // Verify EXPLAIN QUERY PLAN uses idx_materialization_jobs_workspace_path_status_generation
        // for all three scoped queries.
        store
            .read_with(|conn| {
                for (name, sql, params) in [
                    (
                        "max_completed_generation_for_path",
                        format!("EXPLAIN QUERY PLAN {MAX_COMPLETED_GENERATION_SCOPED_SQL}"),
                        vec!["ws-1", "a.md"],
                    ),
                    (
                        "has_pending_job_for_path",
                        format!("EXPLAIN QUERY PLAN {HAS_PENDING_JOB_SCOPED_SQL}"),
                        vec!["ws-1", "a.md"],
                    ),
                    (
                        "cancel_pending_jobs_for_path",
                        format!("EXPLAIN QUERY PLAN {CANCEL_PENDING_JOBS_SCOPED_SQL}"),
                        vec!["ws-1", "a.md", "99"],
                    ),
                ] {
                    let mut stmt = conn.prepare(&sql).map_err(StorageError::corrupt)?;
                    let plan: Vec<String> = stmt
                        .query_map(rusqlite::params_from_iter(params), |row| row.get(3))
                        .map_err(StorageError::corrupt)?
                        .collect::<Result<_, _>>()
                        .map_err(StorageError::corrupt)?;
                    assert!(
                        plan.iter().any(|detail| detail
                            .contains("idx_materialization_jobs_workspace_path_status_generation")),
                        "{name} plan did not use workspace_path_status_generation index: {plan:#?}"
                    );
                }
                Ok::<_, StorageError>(())
            })
            .unwrap();

        // Populate jobs covering legacy '' rows, unrelated workspaces, high-timestamp
        // version-switch-* exclusions, and pending write vs delete cancellation.
        store
            .write_with(&crate::NoFaults, |tx| {
                let mut stmt = tx
                    .prepare(
                        "INSERT INTO materialization_jobs \
                         (job_id, workspace_id, target_path, content_sha256, \
                          preimage_present, preimage_sha256, target_generation, \
                          status, created_at_ms, completed_at_ms, operation) \
                         VALUES (?1, ?2, ?3, ?4, 0, NULL, ?5, ?6, ?5, ?7, ?8)",
                    )
                    .map_err(StorageError::persist)?;
                for row in [
                    (
                        "j-ws1-10",
                        "ws-1",
                        "a.md",
                        10_i64,
                        "complete",
                        Some(10_i64),
                        "write",
                    ),
                    (
                        "version-switch-mat_999999",
                        "ws-1",
                        "a.md",
                        999_999,
                        "complete",
                        Some(999_999),
                        "write",
                    ),
                    ("j-legacy-25", "", "a.md", 25, "complete", Some(25), "write"),
                    (
                        "j-ws2-50",
                        "ws-2",
                        "a.md",
                        50,
                        "complete",
                        Some(50),
                        "write",
                    ),
                    (
                        "version-switch-only",
                        "ws-3",
                        "b.md",
                        500_000,
                        "complete",
                        Some(500_000),
                        "write",
                    ),
                    ("p-ws1-write", "ws-1", "c.md", 1, "pending", None, "write"),
                    ("p-legacy-write", "", "c.md", 2, "pending", None, "write"),
                    ("p-ws1-delete", "ws-1", "c.md", 3, "pending", None, "delete"),
                    ("p-ws2-write", "ws-2", "c.md", 4, "pending", None, "write"),
                ] {
                    stmt.execute(rusqlite::params![
                        row.0, row.1, row.2, &sha, row.3, row.4, row.5, row.6
                    ])
                    .map_err(StorageError::persist)?;
                }
                Ok::<_, StorageError>(())
            })
            .unwrap();

        store
            .read_with(|conn| {
                // Legacy '' row (25) outranks ws-1 (10), switch row (999999) ignored, ws-2 (50) isolated.
                assert_eq!(
                    max_completed_generation_for_path(conn, "ws-1", "a.md")?,
                    Some(25)
                );
                // ws-2 (50) outranks legacy '' (25).
                assert_eq!(
                    max_completed_generation_for_path(conn, "ws-2", "a.md")?,
                    Some(50)
                );
                // Empty caller workspace spans all workspaces -> 50.
                assert_eq!(
                    max_completed_generation_for_path(conn, "", "a.md")?,
                    Some(50)
                );
                // Switch-only path yields None.
                assert_eq!(
                    max_completed_generation_for_path(conn, "ws-3", "b.md")?,
                    None
                );
                assert!(has_pending_job_for_path(conn, "ws-1", "c.md")?);
                assert!(has_pending_job_for_path(conn, "", "c.md")?);
                assert!(!has_pending_job_for_path(conn, "ws-1", "missing.md")?);
                Ok::<_, StorageError>(())
            })
            .unwrap();

        // Scoped cancel for ws-1 cancels ws-1 and legacy '' pending writes, preserves ws-1 delete and ws-2 write.
        store
            .write_with(&crate::NoFaults, |tx| {
                let cancelled = cancel_pending_jobs_for_path(tx, "ws-1", "c.md", 1000)?;
                assert_eq!(cancelled, 2);
                Ok::<_, StorageError>(())
            })
            .unwrap();
        store
            .read_with(|conn| {
                assert_eq!(
                    load_job(conn, "p-ws1-write")?.unwrap().status,
                    JobStatus::Cancelled
                );
                assert_eq!(
                    load_job(conn, "p-legacy-write")?.unwrap().status,
                    JobStatus::Cancelled
                );
                assert_eq!(
                    load_job(conn, "p-ws1-delete")?.unwrap().status,
                    JobStatus::Pending
                );
                assert_eq!(
                    load_job(conn, "p-ws2-write")?.unwrap().status,
                    JobStatus::Pending
                );
                Ok::<_, StorageError>(())
            })
            .unwrap();

        // Empty caller workspace cancels remaining ws-2 pending write while still preserving pending delete.
        store
            .write_with(&crate::NoFaults, |tx| {
                let cancelled = cancel_pending_jobs_for_path(tx, "", "c.md", 2000)?;
                assert_eq!(cancelled, 1);
                Ok::<_, StorageError>(())
            })
            .unwrap();
        store
            .read_with(|conn| {
                assert_eq!(
                    load_job(conn, "p-ws2-write")?.unwrap().status,
                    JobStatus::Cancelled
                );
                assert_eq!(
                    load_job(conn, "p-ws1-delete")?.unwrap().status,
                    JobStatus::Pending
                );
                Ok::<_, StorageError>(())
            })
            .unwrap();
    }
}
