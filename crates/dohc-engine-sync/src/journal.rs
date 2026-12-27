use dohc_engine_storage::{EngineStore, FaultInjector, FaultPoint, TxnOutcome};
use rusqlite::{OptionalExtension, Transaction, params};

use crate::SyncError;
use crate::model::{MAX_PULL_OPS, ReplicationEnvelope, bounded, push_op_bytes};

fn relay_identity_component(value: &str, reason: &'static str) -> Result<(), SyncError> {
    bounded(value, reason)?;
    if value.trim() != value || value.starts_with('\u{feff}') || value.ends_with('\u{feff}') {
        return Err(SyncError::InvalidInput { reason });
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncIdentity {
    pub workspace_id: String,
    pub origin_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdoptJoinIdentityOutcome {
    Adopted,
    AlreadyMatched,
}

#[derive(Debug, Clone, Copy)]
pub struct ShareViewIdentity<'a> {
    pub origin_id: &'a str,
    pub replication_epoch: &'a str,
    pub stream_identity: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareViewIdentityOutcome {
    Recorded,
    AlreadyRecorded,
}

#[cfg(test)]
pub(crate) fn crashes(faults: &dyn FaultInjector, point: FaultPoint) -> bool {
    faults.poll(point) == dohc_engine_storage::FaultAction::Crash
}

#[cfg(not(test))]
pub(crate) fn crashes(_faults: &dyn FaultInjector, _point: FaultPoint) -> bool {
    false
}

/// Whether `workspace_id` actually replicates with a relay, read inside the
/// caller's transaction.
///
/// A `sync_identity` row does not answer this. `local_replication_coordinate`
/// (`dohc-engine-domain/src/chats.rs`) mints one on every ordinary chat
/// write, so a workspace that has never seen a relay still has an identity,
/// and gating anything cloud-shaped on it promotes private local documents.
///
/// A durable relay position does answer it. `sync_relay_cursors` advances only
/// when a pull cursor commits and `sync_relay_push_state` only when a push
/// succeeds; both run behind `relay-not-configured`, which the desktop
/// satisfies only for a workspace the user explicitly enabled cloud sync on.
/// A hosted replica answers `true` from its creation: its position lives in
/// `hosted_replicas`. The identity is checked as well because
/// [`journal_local_op_in_tx`] refuses without one, and that refusal would
/// roll the user's edit back with it.
///
/// This answers for the owner lane only.
/// [`workspace_journals_file_moments_in_tx`] holds the share-lane term. This
/// predicate is narrower than `adopt_join_identity`'s "pristine local
/// replication state" check, which must refuse on any prior replication
/// activity. Do not widen one to match the other.
///
/// This reads past contact, not current enrolment. A freshly enrolled
/// workspace answers `false` until its first push or pull commits; the
/// deferred drain, the non-leased apply path, and the enrolment backfill retry
/// origination after that. Nothing deletes a position row, so the answer stays
/// `true` after sign-out or unbind.
pub fn workspace_replicates_with_relay_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
) -> Result<bool, SyncError> {
    workspace_replicates_with_relay(tx, workspace_id)
}

/// [`workspace_replicates_with_relay_in_tx`] for a reader outside a write
/// transaction, so a caller can skip opening one when the answer is `false`.
pub fn workspace_replicates_with_relay(
    conn: &rusqlite::Connection,
    workspace_id: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_identity WHERE workspace_id = ?1) \
           AND (EXISTS(SELECT 1 FROM sync_relay_cursors WHERE workspace_id = ?1) \
             OR EXISTS(SELECT 1 FROM sync_relay_push_state WHERE workspace_id = ?1) \
             OR EXISTS(SELECT 1 FROM hosted_replicas WHERE workspace_id = ?1))",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether no relay has taken `workspace_id`'s notes or will hand it notes
/// from elsewhere: it replicates with none, and its sync identity is absent
/// or one minted here that no relay has accepted yet. A join records its
/// identity accepted, so a joined workspace is never local before its first
/// pull.
pub fn workspace_is_local_only(
    conn: &rusqlite::Connection,
    workspace_id: &str,
) -> Result<bool, SyncError> {
    if workspace_replicates_with_relay(conn, workspace_id)? {
        return Ok(false);
    }
    conn.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM sync_identity            WHERE workspace_id = ?1 AND claim_state IS NOT 'pending')",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether `workspace_id` journals file moments for replication: the owner
/// relay lane, or an Edit share view's proposal lane.
///
/// Deliberately narrower than [`workspace_replicates_with_relay_in_tx`]. An
/// Edit share can carry file moments through proposals and nothing else, so
/// the Y.Doc lanes, the conflict outbox and cursor advancement keep the
/// owner-lane answer. Journaling anything a proposal cannot carry would leave
/// rows in the recipient's database that nothing ever drains: a
/// `ydoc.update` there would accumulate forever.
///
/// The share-lane term is `share_view_file_lane`, and it is a fact rather
/// than a proxy: [`record_share_view_identity`] writes that row only for an
/// Edit grant, which is the only level whose file changes a share can drain.
/// View and Comment record neither through it. A Comment view's first own
/// chat post mints a pending identity with no lane row.
///
/// `EXISTS(sync_identity)` must never stand in for that. An identity row
/// alone cannot tell a share view that may send file changes from one that
/// may not, so a read-only share carrying an unrelated identity would
/// journal file moments.
///
/// The identity a journal append needs still exists whenever this answers
/// true, because the lane row and the identity are written in one
/// transaction. `journal_local_payload_json_in_tx` refuses without an
/// identity, and the refusal rolls the user's edit back with it.
pub fn workspace_journals_file_moments_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
) -> Result<bool, SyncError> {
    if workspace_replicates_with_relay_in_tx(tx, workspace_id)? {
        return Ok(true);
    }
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM share_view_file_lane WHERE workspace_id = ?1)",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Transaction-composable local journal append for callers that must commit
/// an op in the same transaction as a domain mutation (the live-session
/// `ydoc.update` delta: blob-before-log holds because the CRDT append stored
/// the blob earlier in this transaction). This requires an existing sync
/// identity. An exact replicated lineage cannot exist without one.
///
/// On a hosted replica it refuses a rich-text `ydoc.update` that is not a
/// base: those come only from the note's live journal.
pub fn journal_local_op_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    op_kind: &str,
    payload: &serde_json::Value,
    now_ms: i64,
) -> Result<i64, SyncError> {
    journal_local_op_coordinate_in_tx(tx, workspace_id, op_kind, payload, now_ms)
        .map(|(_, origin_seq)| origin_seq)
}

/// [`journal_local_op_in_tx`], answering the op's origin and sequence. A
/// hosted replica writes each document on its own line.
pub fn journal_local_op_coordinate_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    op_kind: &str,
    payload: &serde_json::Value,
    now_ms: i64,
) -> Result<(String, i64), SyncError> {
    if op_kind == "ydoc.update"
        && payload["contentKind"] == "richdoc"
        && payload["isBaseState"] != true
        && crate::hosted::is_hosted(tx, workspace_id)?
    {
        return Err(SyncError::InvalidInput {
            reason: dohc_engine_domain::HOSTED_REPLICA_WRITE_REFUSED,
        });
    }
    let payload_json = serde_json::to_string(payload).map_err(|_| SyncError::InvalidInput {
        reason: "payload is not valid JSON",
    })?;
    journal_local_payload_json_in_tx(tx, workspace_id, op_kind, &payload_json, now_ms)
}

pub(crate) fn journal_live_update_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    payload: &serde_json::Value,
    now_ms: i64,
) -> Result<(String, i64), SyncError> {
    journal_local_payload_json_in_tx(
        tx,
        workspace_id,
        "ydoc.update",
        &payload.to_string(),
        now_ms,
    )
}

/// Append an already serialized payload without changing its bytes.
///
/// Pending conflict bundles use this path because their canonical shadow
/// payloads must match the later top-level envelopes exactly.
pub(crate) fn journal_local_payload_json_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    op_kind: &str,
    payload_json: &str,
    now_ms: i64,
) -> Result<(String, i64), SyncError> {
    validate_local_payload_json(workspace_id, op_kind, payload_json)?;
    check_moment_store(op_kind)?;
    let origin_id: String = tx
        .query_row(
            "SELECT origin_id FROM sync_identity WHERE workspace_id = ?1",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .ok_or(SyncError::InvalidInput {
            reason: "no sync identity for a replicated journal append",
        })?;
    let (origin_id, origin_seq) =
        next_local_coordinate(tx, workspace_id, origin_id, op_kind, payload_json)?;
    tx.execute(
        "INSERT INTO replication_log          (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported)          VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
        params![workspace_id, origin_id, origin_seq, op_kind, payload_json, now_ms],
    )
    .map_err(SyncError::persist)?;
    Ok((origin_id, origin_seq))
}

type MomentStoreCheck = fn(again: bool) -> Result<(), SyncError>;

thread_local! {
    static MOMENT_STORE_CHECK: std::cell::Cell<Option<MomentStoreCheck>> = const { std::cell::Cell::new(None) };
    static WORKSPACE_FOLDER: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Install the actor's store identity check and the folder its workspace's
/// files are in on its writer thread. The check looks once per command, or
/// on every call that asks it to look again.
pub fn install_moment_store_check(check: MomentStoreCheck, folder: std::path::PathBuf) {
    MOMENT_STORE_CHECK.set(Some(check));
    WORKSPACE_FOLDER.set(Some(folder));
}

/// The folder this thread's workspace has its files in, when it has one.
pub(crate) fn workspace_folder() -> Option<std::path::PathBuf> {
    WORKSPACE_FOLDER.with_borrow(Clone::clone)
}

/// Refuse when this thread's store is no longer the one in its folder. `again`
/// looks even when this command already has.
pub(crate) fn check_store(again: bool) -> Result<(), SyncError> {
    MOMENT_STORE_CHECK
        .get()
        .map_or(Ok(()), |check| check(again))
}

fn check_moment_store(op_kind: &str) -> Result<(), SyncError> {
    if op_kind == "moment.append" {
        check_store(false)?;
    }
    Ok(())
}

/// The coordinate of this replica's next own op. A hosted replica counts in
/// its rows, and refuses an op it may not write; any other replica continues
/// its journal at its origin.
fn next_local_coordinate(
    tx: &Transaction<'_>,
    workspace_id: &str,
    origin_id: String,
    op_kind: &str,
    payload_json: &str,
) -> Result<(String, i64), SyncError> {
    if let Some(coordinate) =
        crate::hosted::allocate_outbound_seq_in_tx(tx, workspace_id, op_kind, payload_json)?
    {
        return Ok(coordinate);
    }
    let previous: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(origin_seq), -1) FROM replication_log \
             WHERE workspace_id = ?1 AND origin_id = ?2",
            params![workspace_id, origin_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !(-1..crate::MAX_WIRE_INTEGER).contains(&previous) {
        return Err(SyncError::CoordinateDiverged);
    }
    Ok((origin_id, previous + 1))
}

pub(crate) fn validate_local_payload_json(
    workspace_id: &str,
    op_kind: &str,
    payload_json: &str,
) -> Result<serde_json::Value, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    if op_kind.is_empty() || op_kind.len() > crate::model::MAX_OP_KIND_BYTES {
        return Err(SyncError::InvalidInput {
            reason: "op_kind must be non-empty and bounded",
        });
    }
    let payload = serde_json::from_str::<serde_json::Value>(payload_json).map_err(|_| {
        SyncError::InvalidInput {
            reason: "payload is not valid JSON",
        }
    })?;
    if !payload.is_object() {
        return Err(SyncError::InvalidInput {
            reason: "payload must be a JSON object",
        });
    }
    if payload_json.len() > crate::MAX_PAYLOAD_JSON_BYTES {
        return Err(SyncError::InvalidInput {
            reason: "payload exceeds the relay limit",
        });
    }
    Ok(payload)
}

#[allow(clippy::too_many_arguments)]
pub fn journal_local_replication_op(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    replication_epoch: &str,
    stream_identity: &str,
    op_kind: &str,
    payload: &serde_json::Value,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<i64>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    bounded(origin_id, "origin_id must be non-empty and bounded")?;
    bounded(
        replication_epoch,
        "replication_epoch must be non-empty and bounded",
    )?;
    bounded(
        stream_identity,
        "stream_identity must be non-empty and bounded",
    )?;
    if op_kind.is_empty() || op_kind.len() > crate::model::MAX_OP_KIND_BYTES {
        return Err(SyncError::InvalidInput {
            reason: "op_kind must be non-empty and bounded",
        });
    }
    let payload_json = serde_json::to_string(payload).map_err(|_| SyncError::InvalidInput {
        reason: "payload is not valid JSON",
    })?;
    if payload_json.len() > crate::MAX_PAYLOAD_JSON_BYTES {
        return Err(SyncError::InvalidInput {
            reason: "payload exceeds the relay limit",
        });
    }

    let outcome = store.write_with(faults, |tx| {
        tx.execute(
            "INSERT OR IGNORE INTO sync_identity \
             (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms, claim_state) \
             VALUES (?1, ?2, ?3, ?4, ?5, 'pending')",
            params![workspace_id, origin_id, replication_epoch, stream_identity, now_ms],
        )
        .map_err(SyncError::persist)?;
        let identity: (String, String, String) = tx
            .query_row(
                "SELECT origin_id, replication_epoch, stream_identity FROM sync_identity \
                 WHERE workspace_id = ?1",
                [workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(SyncError::corrupt)?;
        if identity != (origin_id.to_owned(), replication_epoch.to_owned(), stream_identity.to_owned()) {
            return Err(SyncError::CoordinateDiverged);
        }
        check_moment_store(op_kind)?;
        let (origin_id, origin_seq) = next_local_coordinate(
            tx,
            workspace_id,
            origin_id.to_owned(),
            op_kind,
            &payload_json,
        )?;
        tx.execute(
            "INSERT INTO replication_log \
             (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![workspace_id, origin_id, origin_seq, op_kind, payload_json, now_ms],
        )
        .map_err(SyncError::persist)?;
        if crashes(faults, FaultPoint::SyncDuringJournalTxn) {
            return Err(SyncError::FaultCrash);
        }
        Ok::<i64, SyncError>(origin_seq)
    });
    match outcome {
        Err(SyncError::FaultCrash) => Ok(TxnOutcome::Crashed { committed: false }),
        other => other,
    }
}

pub fn read_sync_identity(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<Option<SyncIdentity>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    store.read_with(|conn| {
        conn.query_row(
            "SELECT origin_id, replication_epoch, stream_identity FROM sync_identity \
             WHERE workspace_id = ?1",
            [workspace_id],
            |row| {
                Ok(SyncIdentity {
                    workspace_id: workspace_id.to_owned(),
                    origin_id: row.get(0)?,
                    replication_epoch: row.get(1)?,
                    stream_identity: row.get(2)?,
                })
            },
        )
        .optional()
        .map_err(SyncError::corrupt)
    })
}

/// Adopt the relay's existing workspace coordinate before a fresh join pulls.
/// An existing different local coordinate is never replaced. An absent
/// coordinate can be created only while every durable replication position is
/// pristine. The new origin is local to this machine; the epoch and stream
/// remain the relay's shared coordinate.
pub fn adopt_join_identity(
    store: &mut EngineStore,
    workspace_id: &str,
    new_origin_id: &str,
    replication_epoch: &str,
    stream_identity: &str,
    created_at_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<AdoptJoinIdentityOutcome>, SyncError> {
    create_sync_identity(
        store,
        workspace_id,
        new_origin_id,
        replication_epoch,
        stream_identity,
        created_at_ms,
        IdentityKind::Join,
        faults,
    )
}

/// Make a pristine workspace a hosted replica under the relay's existing
/// coordinate: one with no replication state, files, history or chats. Its
/// origin must carry [`SERVICE_HOST_ORIGIN_PREFIX`], and no other replica
/// may: the relay accepts that prefix only on the hosted feed. An ordinary
/// replica never becomes hosted, nor the reverse. It creates the main version
/// too, as opening a passive store does.
///
/// [`SERVICE_HOST_ORIGIN_PREFIX`]: crate::SERVICE_HOST_ORIGIN_PREFIX
pub fn create_hosted_replica(
    store: &mut EngineStore,
    workspace_id: &str,
    new_origin_id: &str,
    replication_epoch: &str,
    stream_identity: &str,
    created_at_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<AdoptJoinIdentityOutcome>, SyncError> {
    if store.is_passive() {
        return Err(SyncError::InvalidInput {
            reason: crate::PASSIVE_STORE_CANNOT_HOST,
        });
    }
    create_sync_identity(
        store,
        workspace_id,
        new_origin_id,
        replication_epoch,
        stream_identity,
        created_at_ms,
        IdentityKind::Hosted,
        faults,
    )
}

/// Persist a locally minted identity before contacting the relay to claim it.
pub fn create_claim_identity(
    store: &mut EngineStore,
    workspace_id: &str,
    new_origin_id: &str,
    replication_epoch: &str,
    stream_identity: &str,
    created_at_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<AdoptJoinIdentityOutcome>, SyncError> {
    if store.is_passive() {
        return Err(SyncError::InvalidInput {
            reason: "passive stores adopt a join identity",
        });
    }
    create_sync_identity(
        store,
        workspace_id,
        new_origin_id,
        replication_epoch,
        stream_identity,
        created_at_ms,
        IdentityKind::Claim,
        faults,
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IdentityKind {
    Join,
    Claim,
    Hosted,
}

#[allow(clippy::too_many_arguments)]
fn create_sync_identity(
    store: &mut EngineStore,
    workspace_id: &str,
    new_origin_id: &str,
    replication_epoch: &str,
    stream_identity: &str,
    created_at_ms: i64,
    kind: IdentityKind,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<AdoptJoinIdentityOutcome>, SyncError> {
    let hosted = kind == IdentityKind::Hosted;
    if new_origin_id.starts_with(crate::SERVICE_HOST_ORIGIN_PREFIX) != hosted {
        return Err(SyncError::InvalidInput {
            reason: "only a hosted replica writes under a service-host origin",
        });
    }
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    relay_identity_component(
        new_origin_id,
        "origin_id must be 1-512 UTF-8 bytes, ECMAScript-trimmed, and contain no ASCII controls",
    )?;
    relay_identity_component(
        replication_epoch,
        "replication_epoch must be 1-512 UTF-8 bytes, ECMAScript-trimmed, and contain no ASCII controls",
    )?;
    relay_identity_component(
        stream_identity,
        "stream_identity must be 1-512 UTF-8 bytes, ECMAScript-trimmed, and contain no ASCII controls",
    )?;

    store.write_with(faults, |tx| {
        let current: Option<(String, String, String)> = tx
            .query_row(
                "SELECT origin_id, replication_epoch, stream_identity \
                 FROM sync_identity WHERE workspace_id = ?1",
                [workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        if let Some((_, epoch, stream)) = current {
            if epoch == replication_epoch && stream == stream_identity {
                if crate::hosted::is_hosted(tx, workspace_id)? != hosted {
                    return Err(SyncError::InvalidInput {
                        reason: "a replica cannot change between hosted and ordinary",
                    });
                }
                if kind == IdentityKind::Join {
                    tx.execute("UPDATE sync_identity SET claim_state=NULL, claim_account_id=NULL WHERE workspace_id=?1", [workspace_id])
                        .map_err(SyncError::persist)?;
                }
                return Ok(AdoptJoinIdentityOutcome::AlreadyMatched);
            }
            return Err(SyncError::InvalidInput {
                reason: "join identity adoption found a different local sync identity",
            });
        }

        let has_replication_state: i64 = tx
            .query_row(
                "SELECT \
                   EXISTS(SELECT 1 FROM replication_log WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM replication_peers WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM sync_relay_cursors WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM sync_relay_push_state WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM shared_channel_cursors WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM shared_channel_peers WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM shared_channel_push_state WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM share_view_cursors WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM chat_pending_replication WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM replication_pending_conflict_bundles \
                     WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM ydoc_deferred_updates WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM ydoc_base_relay_candidates WHERE workspace_id = ?1) OR \
                   EXISTS(SELECT 1 FROM ydoc_recovery_decisions WHERE workspace_id = ?1)",
                [workspace_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if has_replication_state != 0 {
            return Err(SyncError::InvalidInput {
                reason: "join identity adoption requires pristine local replication state",
            });
        }
        // A hosted replica refuses every local write, so local work in it
        // could never change again.
        if hosted {
            let holds_work: bool = tx
                .query_row(
                    "SELECT \
                       EXISTS(SELECT 1 FROM file_objects WHERE workspace_id = ?1) OR \
                       EXISTS(SELECT 1 FROM moments WHERE workspace_id = ?1) OR \
                       EXISTS(SELECT 1 FROM secret_moments WHERE workspace_id = ?1) OR \
                       EXISTS(SELECT 1 FROM chat_channels WHERE workspace_id = ?1)",
                    [workspace_id],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?;
            if holds_work {
                return Err(SyncError::InvalidInput {
                    reason: crate::HOSTED_REPLICA_NOT_PRISTINE,
                });
            }
        }

        tx.execute(
            "INSERT INTO sync_identity \
             (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms, claim_state) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                workspace_id,
                new_origin_id,
                replication_epoch,
                stream_identity,
                created_at_ms,
                (kind == IdentityKind::Claim).then_some("pending")
            ],
        )
        .map_err(SyncError::persist)?;
        if hosted {
            tx.execute(
                "INSERT INTO hosted_replicas (workspace_id, created_at_ms) VALUES (?1, ?2)",
                params![workspace_id, created_at_ms],
            )
            .map_err(SyncError::persist)?;
            // Every hosted row applies to `main`. The feed cannot be relied on
            // to serve `workspace.init`: after an epoch rotation it never does.
            dohc_engine_domain::ensure_main_version_in_tx(tx, workspace_id, "main", created_at_ms)
                .map_err(crate::ydoc_apply::map_domain_hard_error)?;
        }
        Ok(AdoptJoinIdentityOutcome::Adopted)
    })
}

/// Record an editable share view's own replica identity and file-moment lane.
///
/// A share view replicates through a SHARE, not the owner lane, so it holds
/// `share_view_cursors` long before it holds an identity — which is exactly
/// the state [`adopt_join_identity`] refuses, and rightly: that primitive
/// adopts an OWNER's coordinate onto a pristine replica, and a share view is
/// neither pristine nor adopting anyone's coordinate. This is a different
/// thing, so it is a different function.
///
/// The origin is a REPLICA id local to this machine. The proposal lane uses
/// it to identify this replica's file moments. The epoch and stream are
/// owner-lane fields a share view never sends; they are stored because the
/// row requires them.
///
/// The caller has already applied the level gate: only Edit reaches this
/// function. Recording the identity and file lane together makes it
/// impossible to create the stale Comment-only identity shape this function
/// once supported for the removed received-chat push lane. A Comment view's
/// chat now mints its own identity on its first post, as a member's does, and
/// `push_share_view_groups` sends it. An op the relay refuses on its own is
/// set aside; a push refused whole, as when the share ended or a membership
/// dropped to View, leaves the posts queued. A received canvas at View sets
/// its unsent Comments aside.
///
/// Idempotent by design — the caller runs it on every open and every refresh.
/// An existing identity wins, so a later call cannot re-mint an origin and
/// split this replica's log in two.
pub fn record_share_view_identity(
    store: &mut EngineStore,
    workspace_id: &str,
    identity: ShareViewIdentity<'_>,
    created_at_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<ShareViewIdentityOutcome>, SyncError> {
    let ShareViewIdentity {
        origin_id,
        replication_epoch,
        stream_identity,
    } = identity;
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    relay_identity_component(
        origin_id,
        "origin_id must be 1-512 UTF-8 bytes, ECMAScript-trimmed, and contain no ASCII controls",
    )?;
    relay_identity_component(
        replication_epoch,
        "replication_epoch must be 1-512 UTF-8 bytes, ECMAScript-trimmed, and contain no ASCII controls",
    )?;
    relay_identity_component(
        stream_identity,
        "stream_identity must be 1-512 UTF-8 bytes, ECMAScript-trimmed, and contain no ASCII controls",
    )?;

    store.write_with(faults, |tx| {
        let recorded: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_identity WHERE workspace_id = ?1)",
                [workspace_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if !recorded {
            tx.execute(
                "INSERT INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    workspace_id,
                    origin_id,
                    replication_epoch,
                    stream_identity,
                    created_at_ms
                ],
            )
            .map_err(SyncError::persist)?;
        }
        tx.execute(
            "INSERT OR IGNORE INTO share_view_file_lane \
             (workspace_id, recorded_at_ms) VALUES (?1, ?2)",
            params![workspace_id, created_at_ms],
        )
        .map_err(SyncError::persist)?;
        Ok(if recorded {
            ShareViewIdentityOutcome::AlreadyRecorded
        } else {
            ShareViewIdentityOutcome::Recorded
        })
    })
}

pub fn list_replication_ops(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
    after_seq: i64,
    limit: usize,
) -> Result<Vec<ReplicationEnvelope>, SyncError> {
    list_replication_ops_within(store, workspace_id, origin_id, after_seq, limit, usize::MAX)
}

/// The ops after `after_seq` that go in one append of at most `max_bytes`,
/// and at least one when any waits.
pub(crate) fn list_replication_ops_within(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
    after_seq: i64,
    limit: usize,
    max_bytes: usize,
) -> Result<Vec<ReplicationEnvelope>, SyncError> {
    bounded(workspace_id, "workspace_id must be non-empty and bounded")?;
    bounded(origin_id, "origin_id must be non-empty and bounded")?;
    if !(-1..=crate::MAX_WIRE_INTEGER).contains(&after_seq) || limit == 0 || limit > MAX_PULL_OPS {
        return Err(SyncError::InvalidInput {
            reason: "replication page bounds are invalid",
        });
    }
    let sql_limit = i64::try_from(limit).map_err(|_| SyncError::InvalidInput {
        reason: "replication page bounds are invalid",
    })?;
    store.read_with(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT origin_seq, op_kind, payload_json, recorded_at_ms FROM replication_log \
                 WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq > ?3 \
                 ORDER BY origin_seq LIMIT ?4",
            )
            .map_err(SyncError::corrupt)?;
        let rows = stmt
            .query_map(
                params![workspace_id, origin_id, after_seq, sql_limit],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .map_err(SyncError::corrupt)?;
        let mut out = Vec::with_capacity(limit);
        let mut bytes = 0_usize;
        for row in rows {
            let (origin_seq, op_kind, payload_json, recorded_at_ms) =
                row.map_err(SyncError::corrupt)?;
            bytes = bytes.saturating_add(push_op_bytes(&op_kind, payload_json.len()));
            if bytes > max_bytes && !out.is_empty() {
                break;
            }
            let payload =
                serde_json::from_str(&payload_json).map_err(|_| SyncError::CoordinateDiverged)?;
            out.push(ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: workspace_id.to_owned(),
                origin_id: origin_id.to_owned(),
                origin_seq,
                relay_seq: None,
                op_kind,
                payload,
                recorded_at_ms,
            });
        }
        Ok(out)
    })
}

pub fn read_replication_acked_seq(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
) -> Result<i64, SyncError> {
    store.read_with(|conn| read_ack_conn(conn, workspace_id, origin_id))
}

pub(crate) fn read_ack_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
) -> Result<i64, SyncError> {
    read_ack_conn(tx, workspace_id, origin_id)
}

fn read_ack_conn(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    origin_id: &str,
) -> Result<i64, SyncError> {
    conn.query_row(
        "SELECT acked_seq FROM replication_peers WHERE workspace_id = ?1 AND origin_id = ?2",
        params![workspace_id, origin_id],
        |row| row.get(0),
    )
    .optional()
    .map(|value| value.unwrap_or(-1))
    .map_err(SyncError::corrupt)
}

/// Move `origin_id`'s ack from `acked` over the run of its coordinates the
/// journal holds, which may have applied ahead of held work.
pub(crate) fn advance_ack_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
    acked: i64,
) -> Result<(), SyncError> {
    let end: i64 = tx
        .query_row(
            "WITH RECURSIVE run(seq) AS (SELECT ?3 UNION ALL SELECT run.seq+1 FROM run \
             JOIN replication_log l ON l.workspace_id=?1 AND l.origin_id=?2 AND l.origin_seq=run.seq+1) \
             SELECT MAX(seq) FROM run",
            params![workspace_id, origin_id, acked],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if end > acked {
        ack_tx(tx, workspace_id, origin_id, end)?;
    }
    Ok(())
}

pub(crate) fn ack_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
) -> Result<(), SyncError> {
    if !(0..=crate::MAX_WIRE_INTEGER).contains(&origin_seq) {
        return Err(SyncError::InvalidInput {
            reason: "origin_seq is outside the wire integer range",
        });
    }
    tx.execute(
        "INSERT INTO replication_peers (workspace_id, origin_id, acked_seq) VALUES (?1, ?2, ?3) \
         ON CONFLICT(workspace_id, origin_id) DO UPDATE SET \
           acked_seq = MAX(acked_seq, excluded.acked_seq), \
           retry_origin_seq = CASE \
             WHEN retry_origin_seq <= excluded.acked_seq THEN NULL ELSE retry_origin_seq END, \
           retry_count = CASE \
             WHEN retry_origin_seq <= excluded.acked_seq THEN 0 ELSE retry_count END",
        params![workspace_id, origin_id, origin_seq],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}
