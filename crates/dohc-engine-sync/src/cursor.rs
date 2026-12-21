use dohc_engine_storage::{EngineStore, FaultInjector, TxnOutcome};
use rusqlite::{Connection, OptionalExtension, params};

use crate::SyncError;
use crate::model::bounded;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorKind {
    RelayFetch,
    SharedChannel,
    ShareView,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayCursor {
    pub cursor: i64,
    pub replication_epoch: String,
    pub stream_identity: String,
    /// Local bases may originate after the initial pull drains or an earlier local push.
    pub bootstrap_complete: bool,
    /// Local-only ownership token for applied settlements and deferred relay work.
    pub settlement_report_id: Option<String>,
    /// Present only on a cursor an ordinary pull pass issued. Every other
    /// cursor carries no authority over that pull's unfinished progress.
    pub ordinary_pull: Option<OrdinaryPullCompletion>,
}

/// The ordinary pull pass a cursor belongs to, so its commit can finish it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrdinaryPullCompletion {
    /// The `sync_identity.ordinary_pull_token` the pass wrote before it
    /// changed anything.
    pub token: String,
    /// The pass reached the end of the relay's log.
    pub terminal: bool,
}

#[derive(Debug)]
pub struct CursorCommit {
    pub sharing_declined: Vec<crate::SharingDeclined>,
    pub writer_cache_changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedPeerPosition {
    pub applied_origin_seq: i64,
    pub dense_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareCursor {
    pub kind: CursorKind,
    pub share_id: String,
    pub cursor: i64,
}

pub fn read_relay_cursor(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<Option<RelayCursor>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    store.read_with(|conn| {
        let value = conn
            .query_row(
            "SELECT cursor, replication_epoch, stream_identity, bootstrap_complete FROM sync_relay_cursors WHERE workspace_id = ?1",
            [workspace_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()
        .map_err(SyncError::corrupt)?;
        value
            .map(|(cursor, replication_epoch, stream_identity, bootstrap_complete)| {
                Ok(RelayCursor {
                    cursor: parse_relay_cursor(&cursor)?,
                    replication_epoch,
                    stream_identity,
                    bootstrap_complete,
                    settlement_report_id: None,
                    ordinary_pull: None,
                })
            })
            .transpose()
    })
}

pub fn commit_relay_cursor(
    store: &mut EngineStore,
    workspace_id: &str,
    cursor: &RelayCursor,
    faults: &dyn FaultInjector,
    leases: &dyn crate::LeaseProbe,
    now_ms: i64,
) -> Result<TxnOutcome<CursorCommit>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    if !(0..=crate::MAX_WIRE_INTEGER).contains(&cursor.cursor) {
        return Err(SyncError::InvalidInput {
            reason: "cursor is outside the wire integer range",
        });
    }
    bounded(
        &cursor.replication_epoch,
        "replication_epoch must be non-empty and bounded",
    )?;
    bounded(
        &cursor.stream_identity,
        "stream_identity must be non-empty and bounded",
    )?;
    let passive = store.is_passive();
    store
        .write_with(faults, |tx| {
            if crate::hosted::is_hosted(tx, workspace_id)? {
                return Err(SyncError::InvalidInput {
                    reason: "a hosted replica commits its position with commit_hosted_cursor",
                });
            }
            let was_enrolled =
                crate::workspace_replicates_with_relay_in_tx(tx, workspace_id)?;
            tx.execute(
                "INSERT INTO sync_relay_cursors (workspace_id,cursor,replication_epoch,stream_identity,bootstrap_complete) \
                 VALUES (?1,?2,?3,?4,?5) ON CONFLICT(workspace_id) DO UPDATE SET \
                 cursor=excluded.cursor,bootstrap_complete=CASE \
                   WHEN sync_relay_cursors.replication_epoch=excluded.replication_epoch \
                    AND sync_relay_cursors.stream_identity=excluded.stream_identity \
                   THEN MAX(sync_relay_cursors.bootstrap_complete,excluded.bootstrap_complete) \
                   ELSE excluded.bootstrap_complete END, \
                 replication_epoch=excluded.replication_epoch,stream_identity=excluded.stream_identity \
                 WHERE sync_relay_cursors.replication_epoch != excluded.replication_epoch \
                    OR sync_relay_cursors.stream_identity != excluded.stream_identity \
                    OR CAST(sync_relay_cursors.cursor AS INTEGER) <= CAST(excluded.cursor AS INTEGER)",
                params![
                    workspace_id,
                    cursor.cursor.to_string(),
                    cursor.replication_epoch,
                    cursor.stream_identity,
                    cursor.bootstrap_complete,
                ],
            )
            .map_err(SyncError::persist)?;
            if passive {
                dohc_engine_storage::replica::advance_frontiers(tx, workspace_id, cursor.cursor, 0)?;
            }
            // Cursor commit is the per-pass level trigger. Re-scan here so an
            // oversized unclaimed base stays visible until it can originate.
            let mut writer_cache_changed = false;
            let sharing_declined = if passive {
                Vec::new()
            } else if was_enrolled {
                // Count writes, including triggers, so ABA changes still invalidate.
                let before_origination = tx.total_changes();
                let declined = crate::enrolment::originate_unclaimed_ydoc_bases_in_tx(
                    tx,
                    workspace_id,
                    leases,
                    now_ms,
                )?;
                writer_cache_changed |= tx.total_changes() != before_origination;
                crate::enrolment::export_covered_heads_in_tx(tx, workspace_id)?;
                declined
            } else {
                // Enrollment can claim lineages until it completes.
                writer_cache_changed = true;
                crate::enrolment::backfill_enrolment_window_in_tx(
                    tx,
                    workspace_id,
                    leases,
                    now_ms,
                )?
            };
            // Drain reports alone change nothing a cached document reads.
            if let Some(report_id) = &cursor.settlement_report_id {
                writer_cache_changed |=
                    release_settlement_report_in_tx(tx, workspace_id, report_id)?;
            }
            // Only the latest pass, under the identity it pulled with, finishes.
            if let Some(OrdinaryPullCompletion {
                token,
                terminal: true,
            }) = &cursor.ordinary_pull
            {
                tx.execute(
                    "UPDATE sync_identity SET ordinary_pull_token=NULL \
                     WHERE workspace_id=?1 AND ordinary_pull_token=?2 \
                       AND replication_epoch=?3 AND stream_identity=?4",
                    params![
                        workspace_id,
                        token,
                        cursor.replication_epoch,
                        cursor.stream_identity
                    ],
                )
                .map_err(SyncError::persist)?;
            }
            Ok::<_, SyncError>(CursorCommit {
                sharing_declined,
                writer_cache_changed,
            })
    })
}

/// Give a pull pass a fresh token before it changes anything, so only its own
/// terminal cursor finishes it. Refuses when the identity it pulled under
/// changed since.
pub(crate) fn begin_ordinary_pull(
    store: &mut EngineStore,
    identity: &crate::SyncIdentity,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<String>, SyncError> {
    store.write_with(faults, |tx| {
        tx.query_row(
            "UPDATE sync_identity SET ordinary_pull_token=lower(hex(randomblob(16))) \
             WHERE workspace_id=?1 AND origin_id=?2 AND replication_epoch=?3 AND stream_identity=?4 \
             RETURNING ordinary_pull_token",
            params![
                identity.workspace_id,
                identity.origin_id,
                identity.replication_epoch,
                identity.stream_identity
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::persist)?
        .ok_or(SyncError::CoordinateDiverged)
    })
}

/// Make an unfinished ordinary pull's applied pages local truth: nothing
/// waits for its terminal commit any more. Applied work, the stored cursor
/// and deferred relay work stay as they are; a later pull starts afresh.
/// Answers whether a pull was unfinished.
pub fn abandon_ordinary_pull(
    store: &mut EngineStore,
    workspace_id: &str,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<bool>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    store.write_with(faults, |tx| {
        let cleared = tx
            .execute(
                "UPDATE sync_identity SET ordinary_pull_token=NULL \
                 WHERE workspace_id=?1 AND ordinary_pull_token IS NOT NULL",
                [workspace_id],
            )
            .map_err(SyncError::persist)?;
        Ok::<bool, SyncError>(cleared > 0)
    })
}

/// An ordinary pull applied pages and has not committed its terminal cursor,
/// so the workspace may hold half of it.
pub fn ordinary_pull_unfinished_in(
    conn: &Connection,
    workspace_id: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_identity \
         WHERE workspace_id=?1 AND ordinary_pull_token IS NOT NULL)",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Drop the deferred work, applied settlements and drain reports a committed
/// pass reported, and answer whether any deferred work or settlement went.
pub(crate) fn release_settlement_report_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    report_id: &str,
) -> Result<bool, SyncError> {
    crate::drain_report::release_in_tx(tx, workspace_id, report_id)?;
    let deferred = tx
        .execute(
            "DELETE FROM relay_deferred_ops WHERE workspace_id=?1 AND report_id=?2",
            params![workspace_id, report_id],
        )
        .map_err(SyncError::persist)?;
    let settled = tx
        .execute(
            "DELETE FROM owner_pending_settlements \
             WHERE workspace_id=?1 AND report_id=?2 AND applied=1",
            params![workspace_id, report_id],
        )
        .map_err(SyncError::persist)?;
    Ok(deferred + settled > 0)
}

fn parse_relay_cursor(value: &str) -> Result<i64, SyncError> {
    value
        .parse::<i64>()
        .ok()
        .filter(|cursor| (0..=crate::MAX_WIRE_INTEGER).contains(cursor))
        .ok_or(SyncError::InvalidInput {
            reason: "persisted relay cursor is invalid",
        })
}

pub fn read_pushed_seq(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
) -> Result<i64, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT pushed_seq FROM sync_relay_push_state WHERE workspace_id=?1 AND origin_id=?2",
            params![workspace_id, origin_id],
            |row| row.get(0),
        )
        .optional()
        .map(|value| value.unwrap_or(-1))
        .map_err(SyncError::corrupt)
    })
}

pub(crate) fn has_relay_position(conn: &Connection, workspace_id: &str) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_relay_cursors WHERE workspace_id=?1) OR \
                EXISTS(SELECT 1 FROM sync_relay_push_state WHERE workspace_id=?1)",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

pub(crate) fn write_pushed_seq(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    pushed_seq: i64,
    faults: &dyn FaultInjector,
    leases: &dyn crate::LeaseProbe,
    now_ms: i64,
) -> Result<TxnOutcome<Vec<crate::SharingDeclined>>, SyncError> {
    match write_pushed_seq_tracking_backfill(
        store,
        workspace_id,
        origin_id,
        pushed_seq,
        faults,
        leases,
        now_ms,
    )? {
        TxnOutcome::Committed((declined, _)) => Ok(TxnOutcome::Committed(declined)),
        TxnOutcome::Crashed { committed } => Ok(TxnOutcome::Crashed { committed }),
    }
}

/// Like [`write_pushed_seq`], also reporting whether the transaction ran
/// first-time enrolment backfill so callers preserving a warm `WriterDocCache`
/// know to clear it.
pub(crate) fn write_pushed_seq_tracking_backfill(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    pushed_seq: i64,
    faults: &dyn FaultInjector,
    leases: &dyn crate::LeaseProbe,
    now_ms: i64,
) -> Result<TxnOutcome<(Vec<crate::SharingDeclined>, bool)>, SyncError> {
    write_pushed_seq_with_refusals_inner(
        store,
        workspace_id,
        origin_id,
        pushed_seq,
        &[],
        &[],
        &[],
        faults,
        leases,
        now_ms,
    )
}

/// Advance an origin's push cursor together with the refusals the relay
/// returned for the batch it acknowledged, so a crash keeps both or neither.
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_pushed_seq_with_refusals(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    pushed_seq: i64,
    refusals: &[crate::SettlementPublicationRefusal],
    hosted_refusals: &[crate::HostedPushRefusal],
    batch: &[crate::ReplicationEnvelope],
    faults: &dyn FaultInjector,
    leases: &dyn crate::LeaseProbe,
    now_ms: i64,
) -> Result<TxnOutcome<Vec<crate::SharingDeclined>>, SyncError> {
    match write_pushed_seq_with_refusals_inner(
        store,
        workspace_id,
        origin_id,
        pushed_seq,
        refusals,
        hosted_refusals,
        batch,
        faults,
        leases,
        now_ms,
    )? {
        TxnOutcome::Committed((declined, _)) => Ok(TxnOutcome::Committed(declined)),
        TxnOutcome::Crashed { committed } => Ok(TxnOutcome::Crashed { committed }),
    }
}

#[allow(clippy::too_many_arguments)]
fn write_pushed_seq_with_refusals_inner(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    pushed_seq: i64,
    refusals: &[crate::SettlementPublicationRefusal],
    hosted_refusals: &[crate::HostedPushRefusal],
    batch: &[crate::ReplicationEnvelope],
    faults: &dyn FaultInjector,
    leases: &dyn crate::LeaseProbe,
    now_ms: i64,
) -> Result<TxnOutcome<(Vec<crate::SharingDeclined>, bool)>, SyncError> {
    if !(-1..=crate::MAX_WIRE_INTEGER).contains(&pushed_seq) {
        return Err(SyncError::InvalidInput {
            reason: "pushed_seq is outside the wire integer range",
        });
    }
    let passive = store.is_passive();
    store
        .write_with(faults, |tx| {
            crate::settlement_publication::push_refusals_in_tx(tx,workspace_id,refusals)?;
            crate::hosted::record_push_refusals_in_tx(tx, workspace_id, hosted_refusals)?;
            // Commit the relay's consumed payload with the acknowledged cursor.
            for op in batch {
                if let Some(stored) = crate::relay::without_recording_claim(&op.op_kind, &op.payload) {
                    let json = String::from_utf8(crate::relay::canonical_json_bytes(&stored)?)
                        .map_err(SyncError::corrupt)?;
                    tx.execute("UPDATE replication_log SET payload_json=?1 WHERE workspace_id=?2 AND origin_id=?3 AND origin_seq=?4",
                        params![json, workspace_id, origin_id, op.origin_seq]).map_err(SyncError::persist)?;
                }
            }
            let was_enrolled =
                crate::workspace_replicates_with_relay_in_tx(tx, workspace_id)?;
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) VALUES (?1,?2,?3) \
                 ON CONFLICT(workspace_id,origin_id) DO UPDATE SET pushed_seq=MAX(pushed_seq,excluded.pushed_seq)",
                params![workspace_id, origin_id, pushed_seq],
            )
            .map_err(SyncError::persist)?;
            if passive || was_enrolled {
                // Cursor commit owns the recurring scan. A pushed-origin
                // update must not repeat that full-state work.
                Ok((Vec::new(), false))
            } else {
                let declined =
                    crate::enrolment::backfill_enrolment_window_in_tx(tx, workspace_id, leases, now_ms)?;
                Ok((declined, true))
            }
        })
}

pub(crate) fn rewind_pushed_seq(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    pushed_seq: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<()>, SyncError> {
    if !(-1..=crate::MAX_WIRE_INTEGER).contains(&pushed_seq) {
        return Err(SyncError::InvalidInput {
            reason: "pushed_seq is outside the wire integer range",
        });
    }
    store.write_with(faults, |tx| {
        tx.execute(
            "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) VALUES (?1,?2,?3) \
             ON CONFLICT(workspace_id,origin_id) DO UPDATE SET pushed_seq=excluded.pushed_seq",
            params![workspace_id, origin_id, pushed_seq],
        )
        .map_err(SyncError::persist)?;
        Ok::<(), SyncError>(())
    })
}

pub fn read_shared_peer_position(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
    origin_id: &str,
) -> Result<SharedPeerPosition, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT applied_origin_seq,dense_seq FROM shared_channel_peers \
             WHERE workspace_id=?1 AND share_id=?2 AND origin_id=?3",
            params![workspace_id, share_id, origin_id],
            |row| {
                Ok(SharedPeerPosition {
                    applied_origin_seq: row.get(0)?,
                    dense_seq: row.get(1)?,
                })
            },
        )
        .optional()
        .map(|value| {
            value.unwrap_or(SharedPeerPosition {
                applied_origin_seq: -1,
                dense_seq: -1,
            })
        })
        .map_err(SyncError::corrupt)
    })
}

pub fn read_share_cursor(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
    kind: CursorKind,
) -> Result<i64, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    bounded(share_id, "share_id must be non-empty and bounded")?;
    let table = share_cursor_table(kind)?;
    store.read_with(|conn| {
        let sql = format!("SELECT cursor FROM {table} WHERE workspace_id=?1 AND share_id=?2");
        let value = conn
            .query_row(&sql, params![workspace_id, share_id], |row| {
                row.get::<_, String>(0)
            })
            .optional()
            .map_err(SyncError::corrupt)?;
        value.map_or(Ok(0), |cursor| parse_share_cursor(&cursor))
    })
}

pub fn commit_share_cursor(
    store: &mut EngineStore,
    workspace_id: &str,
    cursor: &ShareCursor,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<()>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    bounded(&cursor.share_id, "share_id must be non-empty and bounded")?;
    if !(0..=crate::MAX_WIRE_INTEGER).contains(&cursor.cursor) {
        return Err(SyncError::InvalidInput {
            reason: "cursor is outside the wire integer range",
        });
    }
    let table = share_cursor_table(cursor.kind)?;
    store.write_with(faults, |tx| {
        let sql = format!(
            "INSERT INTO {table} (workspace_id,share_id,cursor) VALUES (?1,?2,?3) \
             ON CONFLICT(workspace_id,share_id) DO UPDATE SET cursor=excluded.cursor \
             WHERE CAST({table}.cursor AS INTEGER) <= CAST(excluded.cursor AS INTEGER)"
        );
        tx.execute(
            &sql,
            params![workspace_id, cursor.share_id, cursor.cursor.to_string()],
        )
        .map_err(SyncError::persist)?;
        Ok::<(), SyncError>(())
    })
}

/// The relay log's head that this share view's first page named, if a page has
/// named one.
pub(crate) fn read_share_view_fence(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
) -> Result<Option<i64>, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT log_head FROM share_view_fences WHERE workspace_id=?1 AND share_id=?2",
            params![workspace_id, share_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })
}

/// Store the head a share view's first page named. A stored head stays.
pub(crate) fn record_share_view_fence(
    store: &mut EngineStore,
    workspace_id: &str,
    share_id: &str,
    log_head: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<()>, SyncError> {
    if !(0..=crate::MAX_WIRE_INTEGER).contains(&log_head) {
        return Err(SyncError::InvalidInput {
            reason: "log head is outside the wire integer range",
        });
    }
    store.write_with(faults, |tx| {
        tx.execute(
            "INSERT INTO share_view_fences (workspace_id,share_id,log_head) VALUES (?1,?2,?3) \
             ON CONFLICT(workspace_id,share_id) DO NOTHING",
            params![workspace_id, share_id, log_head],
        )
        .map_err(SyncError::persist)?;
        Ok::<(), SyncError>(())
    })
}

fn share_cursor_table(kind: CursorKind) -> Result<&'static str, SyncError> {
    match kind {
        CursorKind::SharedChannel => Ok("shared_channel_cursors"),
        CursorKind::ShareView => Ok("share_view_cursors"),
        CursorKind::RelayFetch => Err(SyncError::InvalidInput {
            reason: "relay cursor cannot use a share cursor table",
        }),
    }
}

fn parse_share_cursor(value: &str) -> Result<i64, SyncError> {
    value
        .parse::<i64>()
        .ok()
        .filter(|cursor| (0..=crate::MAX_WIRE_INTEGER).contains(cursor))
        .ok_or(SyncError::InvalidInput {
            reason: "persisted share cursor is invalid",
        })
}

pub(crate) fn advance_shared_peer_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    share_id: &str,
    origin_id: &str,
    source_seq: i64,
) -> Result<i64, SyncError> {
    let current: Option<SharedPeerPosition> = tx
        .query_row(
            "SELECT applied_origin_seq,dense_seq FROM shared_channel_peers \
             WHERE workspace_id=?1 AND share_id=?2 AND origin_id=?3",
            params![workspace_id, share_id, origin_id],
            |row| {
                Ok(SharedPeerPosition {
                    applied_origin_seq: row.get(0)?,
                    dense_seq: row.get(1)?,
                })
            },
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    if let Some(position) = &current {
        if source_seq <= position.applied_origin_seq {
            return Ok(position.dense_seq);
        }
    } else if source_seq < 0 {
        return Err(SyncError::InvalidInput {
            reason: "shared source sequence is invalid",
        });
    }
    let dense = current
        .as_ref()
        .map_or(-1, |position| position.dense_seq)
        .checked_add(1)
        .ok_or(SyncError::CoordinateDiverged)?;
    tx.execute(
        "INSERT INTO shared_channel_peers (workspace_id,share_id,origin_id,applied_origin_seq,dense_seq) \
         VALUES (?1,?2,?3,?4,?5) ON CONFLICT(workspace_id,share_id,origin_id) DO UPDATE SET \
         applied_origin_seq=excluded.applied_origin_seq,dense_seq=excluded.dense_seq",
        params![workspace_id, share_id, origin_id, source_seq, dense],
    )
    .map_err(SyncError::persist)?;
    Ok(dense)
}
