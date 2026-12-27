use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use dohc_engine_domain::{
    AGENT_CHANNEL_NAME, AGENT_CHANNEL_WIRE_ID, ChatActorKind, ChatChannelKind, ChatThreadLane,
    DeleteTextFile, GENERAL_CHANNEL_WIRE_ID, LinkedChatStore, MAX_SECRET_FILE_BYTES,
    SECRET_IV_BYTES, SECRET_TAG_BYTES, SendMessage, StartChannelThread, VersionedTextStore,
    channel_slug_for_name,
};
use dohc_engine_storage::{EngineStore, FaultPoint, NoFaults, TxnOutcome};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path, open_store};
use rusqlite::{OptionalExtension, params};
use serde_json::json;

use crate::*;

fn envelope(origin: &str, seq: i64, kind: &str, payload: serde_json::Value) -> ReplicationEnvelope {
    ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: "ws".to_owned(),
        origin_id: origin.to_owned(),
        origin_seq: seq,
        op_kind: kind.to_owned(),
        payload,
        recorded_at_ms: 2_000,
        relay_seq: Some(seq),
    }
}

macro_rules! refused {
    ($($method:ident($request:ty) -> $response:ty;)*) => {
        $(fn $method(&self, _req: $request) -> Result<$response, RelayError> {
            Err(RelayError::InvalidResponse)
        })*
    };
}

pub(crate) use refused;

fn head_text(b: &EngineStore, object: &str) -> Option<String> {
    b.read_with(|conn| {
        conn.query_row(
            "SELECT bl.text FROM snapshots s JOIN blobs bl ON bl.sha256=s.blob_sha256 \
             WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id=?1",
            [object],
            |row| row.get(0),
        )
        .optional()
    })
    .expect("head text")
}

/// A base carries its own claim as the update hash. Later updates name both.
fn plaintext_update(
    origin: &str,
    sequence: i64,
    object: &str,
    path: &str,
    claim: &str,
    delta: Option<&str>,
) -> ReplicationEnvelope {
    envelope(
        origin,
        sequence,
        "ydoc.update",
        json!({
            "versionId": "main", "objectId": object, "path": path, "contentKind": "plaintext",
            "updateBlobSha256": delta.unwrap_or(claim), "lineageClaimId": claim, "isBaseState": delta.is_none(),
        }),
    )
}

#[track_caller]
fn applied<T: std::fmt::Debug>(result: Result<ApplyOutcome<T>, SyncError>) -> T {
    match result {
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(value),
            refusals,
            sharing_declined,
        }) if refusals.is_empty() && sharing_declined.is_empty() => value,
        other => panic!("expected clean application, got {other:?}"),
    }
}

macro_rules! assert_invalid_refusal {
    ($result:expr $(, $message:literal)?) => {
        assert!(matches!(
            $result,
            Ok(ApplyOutcome {
                primary: ApplyDisposition::Refused(ReplicationRefusal {
                    reason: RefusalReason::InvalidInput { .. },
                    ..
                }),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ) $(, $message)?)
    };
}

pub(crate) fn claim_observed_owner(
    store: &mut EngineStore,
    object: &str,
    path: &str,
    original: &[u8],
) -> (
    dohc_engine_collab::owner_outbox::draft::ObservedOwnerBinding,
    Vec<u8>,
) {
    use dohc_engine_collab::owner_outbox::{OwnerOutboxLimits, draft::ObservedOwnerBinding};
    use dohc_engine_collab::{ContentKind, DocKey, LiveObjectBinding};
    let key = DocKey::new("ws", "main", object).unwrap();
    dohc_engine_collab::claim_base(store, &key, ContentKind::Richdoc, original, &NoFaults, 2)
        .unwrap();
    let checkpoint = store
        .read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))
        .unwrap()
        .encode_full_state();
    let observed = ObservedOwnerBinding {
        binding: LiveObjectBinding {
            workspace_id: "ws".into(),
            main_version_id: "main".into(),
            object_id: object.into(),
            lineage_claim_id: dohc_engine_storage::hex_sha256(original),
            current_path: path.into(),
            selector_paths: vec![path.into()],
            restore_fence_generation: 0,
        },
        relay_database_namespace: "relay".into(),
        revision: 1,
        accepted_cursor: 0,
        native_head_sequence: store
            .read_with(|conn| dohc_engine_collab::read_marker_in(conn, &key))
            .unwrap()
            .unwrap()
            .head_update_seq,
        checkpoint_digest: dohc_engine_storage::hex_sha256(&checkpoint),
        limits: OwnerOutboxLimits {
            max_pending_bytes: 1_000_000,
            max_pending_age_ms: 60_000,
        },
    };
    (observed, checkpoint)
}

/// A store with the local identity journaled at sequence zero and a main version.
fn open_synced_store() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    (scratch, path, engine)
}

fn seed_blob(engine: &mut EngineStore, text: &str) -> String {
    let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha, text.len() as i64, text],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .expect("seed blob");
    sha
}

pub(crate) fn seed_text_head(
    engine: &mut EngineStore,
    object_id: &str,
    path: &str,
    text: &str,
) -> String {
    seed_text_head_at(
        engine,
        object_id,
        path,
        text,
        1,
        &format!("seed-{object_id}"),
    )
}

fn seed_text_head_at(
    engine: &mut EngineStore,
    object_id: &str,
    path: &str,
    text: &str,
    updated_at_ms: i64,
    moment: &str,
) -> String {
    let sha = seed_blob(engine, text);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws',?1,1)",
                [object_id],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO snapshots \
                 (workspace_id,version_id,object_id,path,blob_sha256,updated_at_ms,latest_moment_id,metadata_origin,content_kind,binary_sha256) \
                 VALUES ('ws','main',?1,?2,?3,?4,?5,'api','text',NULL)",
                params![object_id, path, sha, updated_at_ms, moment],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
                 VALUES ('ws','main',?1,?2)",
                params![path, object_id],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed text head");
    sha
}

fn insert_probe(tx: &rusqlite::Transaction<'_>, op: &ReplicationEnvelope) -> Result<(), SyncError> {
    tx.execute(
        "INSERT OR REPLACE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
        params![op.origin_id, op.op_kind.len() as i64, op.op_kind],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

#[test]
fn live_binding_refusal_rolls_back_mutation_persists_acks_and_allows_next_envelope() {
    let (_scratch, _path, mut engine) = open_store();
    let text = "refused peer edit";
    let digest = dohc_engine_storage::hex_sha256(text.as_bytes());
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO blobs(sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![digest, text.len() as i64, text],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let refused = envelope(
        "adopted-owner-peer",
        0,
        "moment.append",
        json!({
            "momentId":"refused-peer-moment", "versionId":"main", "objectId":"peer-object",
            "objectCreatedAtMs":1, "path":"peer.md", "recordedAtMs":2000, "operation":"write",
            "payloadBeforeBlobSha256":null, "payloadBeforePath":null,
            "payloadAfterBlobSha256":digest, "payloadAfterPath":"peer.md",
            "metadata":{"origin":"sync"}, "beforePresent":"absent"
        }),
    );
    let outcome = apply_envelope_with(&mut engine, &refused, &NoFaults, |tx, op| {
        insert_probe(tx, op)?;
        Err::<(), _>(SyncError::LiveDocumentBindingActive)
    })
    .expect("binding refusal must not abort the pull");
    let ApplyDisposition::Refused(refusal) = outcome.primary else {
        panic!("expected a persisted refusal");
    };
    assert_eq!(
        refusal.reason.message(),
        "live document binding is still active"
    );
    let (mutations, refusals, journaled): (i64, i64, i64) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row("SELECT COUNT(*) FROM blobs WHERE sha256='adopted-owner-peer'", [], |row| row.get(0))?,
                conn.query_row("SELECT COUNT(*) FROM replication_pending_refusals WHERE origin_id='adopted-owner-peer' AND origin_seq=0 AND reason_message='live document binding is still active'", [], |row| row.get(0))?,
                conn.query_row("SELECT COUNT(*) FROM replication_log WHERE origin_id='adopted-owner-peer' AND origin_seq=0", [], |row| row.get(0))?,
            ))
        })
        .expect("committed refusal and rolled back mutation");
    assert_eq!((mutations, refusals, journaled), (0, 1, 1));
    let retained: String = engine.read_with(|conn| conn.query_row(
        "SELECT text_sha256 FROM replication_refused_moment_blobs WHERE workspace_id='ws' AND origin_id='adopted-owner-peer' AND origin_seq=0 AND role='payload-after'",
        [], |row|row.get(0),
    )).expect("refused moment retains its source blob");
    assert_eq!(retained, digest);
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "adopted-owner-peer").expect("ack"),
        0
    );
    assert_eq!(
        apply_envelope_with(
            &mut engine,
            &refused,
            &NoFaults,
            |_, _| -> Result<(), SyncError> {
                panic!("redelivery must not rerun the refused mutation")
            }
        )
        .expect("redelivery")
        .primary,
        ApplyDisposition::Skipped,
    );
    let mut next = envelope(
        "adopted-owner-peer",
        1,
        "moment.append",
        refused.payload.clone(),
    );
    next.payload["momentId"] = json!("next-peer-moment");
    assert_eq!(
        apply_envelope_with(&mut engine, &next, &NoFaults, insert_probe)
            .expect("next envelope")
            .primary,
        ApplyDisposition::Applied(())
    );
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "adopted-owner-peer").expect("next ack"),
        1
    );
}

fn decision_payload(state: &str, at_ms: i64, resolver: Option<&str>) -> serde_json::Value {
    let mut payload = json!({
        "threadId": "thread",
        "messageId": "message",
        "state": state,
        "atMs": at_ms,
    });
    if let Some(resolver) = resolver {
        payload["resolvedByMessageId"] = json!(resolver);
    }
    payload
}

fn refuse_larger_push<'a>(
    largest: &Option<(usize, RelayError)>,
    payloads: impl Iterator<Item = &'a serde_json::Value>,
) -> Result<(), RelayError> {
    let sent: usize = payloads.map(|payload| payload.to_string().len()).sum();
    match largest {
        Some((bytes, error)) if sent > *bytes => Err(error.clone()),
        _ => Ok(()),
    }
}

fn read_at(store: &mut EngineStore, path: &str) -> Option<String> {
    VersionedTextStore::new(store)
        .read_text("ws", "main", path)
        .unwrap()
        .map(|snapshot| snapshot.text)
}

pub(crate) fn page(ops: Vec<ReplicationEnvelope>, cursor: i64, more: bool) -> PullResponse {
    PullResponse {
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops,
        next_cursor: cursor,
        has_more: more,
    }
}

#[derive(Default)]
pub(crate) struct FakeRelay {
    claims: Mutex<Vec<ClaimRequest>>,
    claim_refusal: Mutex<Option<RelayError>>,
    reference_bindings: Mutex<BTreeMap<String, WorkReferenceMapping>>,
    /// The largest request the way to the relay carries, and what a larger
    /// one ends with: no answer in time on a slow link, or a refusal.
    pub(crate) largest_push: Option<(usize, RelayError)>,
    pushes: Mutex<Vec<PushRequest>>,
    seed_claims: Mutex<Vec<SeedClaimRequest>>,
    pub(crate) pull: Mutex<Option<PullResponse>>,
}

impl FakeRelay {
    fn existing_work_reference(
        &self,
        target: &dohc_engine_domain::work_references::WorkTarget,
    ) -> WorkReferenceMapping {
        self.reference_bindings
            .lock()
            .unwrap()
            .values()
            .find(|mapping| &mapping.target == target)
            .expect("registered target")
            .clone()
    }
    pub(crate) fn pushed_requests(&self) -> Vec<PushRequest> {
        self.pushes.lock().unwrap().clone()
    }
    pub(crate) fn seed_claims(&self) -> Vec<SeedClaimRequest> {
        self.seed_claims.lock().unwrap().clone()
    }
}

impl RelayTransport for FakeRelay {
    fn claim_ydoc_seeds(&self, req: SeedClaimRequest) -> Result<Vec<SeedClaimResult>, RelayError> {
        let results = vec![SeedClaimResult::Kept; req.claims.len()];
        self.seed_claims.lock().unwrap().push(req);
        Ok(results)
    }
    fn push(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        refuse_larger_push(&self.largest_push, req.ops.iter().map(|op| &op.payload))?;
        self.pushes.lock().expect("push lock").push(req.clone());
        let accepted = req.ops.len();
        let current_max_origin_seq = req.ops.last().map_or(req.after_seq, |op| op.origin_seq);
        let mut bindings = self.reference_bindings.lock().unwrap();
        let registered_references = req
            .work_references
            .iter()
            .map(|mapping| {
                if let Some(existing) = bindings.get(&mapping.reference) {
                    assert_eq!(&existing.target, &mapping.target);
                }
                bindings
                    .entry(mapping.reference.clone())
                    .or_insert_with(|| mapping.clone());
                mapping.reference.clone()
            })
            .collect();
        Ok(PushResponse {
            registered_references,
            settlement_refusals: Vec::new(),
            hosted_refusals: Vec::new(),
            accepted,
            inserted: accepted,
            skipped: 0,
            current_max_origin_seq,
        })
    }
    fn pull(&self, _req: PullRequest) -> Result<PullResponse, RelayError> {
        let mut page = self
            .pull
            .lock()
            .expect("pull lock")
            .clone()
            .ok_or(RelayError::InvalidResponse)?;
        assign_fixture_relay_sequences(&mut page);
        Ok(page)
    }
    fn lookup_log_coordinate(
        &self,
        _req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
    fn probe(&self, _req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        Ok(ProbeResponse { has_content: false })
    }
    fn claim_workspace(&self, req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
        self.claims.lock().unwrap().push(req);
        match self.claim_refusal.lock().unwrap().clone() {
            Some(error) => Err(error),
            None => Ok(ClaimResponse),
        }
    }
    fn rotate_epoch(&self, _req: EpochRequest) -> Result<EpochResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
    fn blobs_have(&self, _req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        Ok(BlobHaveResponse {
            missing: Vec::new(),
        })
    }
    fn upload_blob(&self, _req: BlobUploadRequest) -> Result<(), RelayError> {
        Ok(())
    }
    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        Ok(BlobDownloadBatchResponse {
            results: req
                .blobs
                .iter()
                .map(|_| Err(RelayError::BlobMissing))
                .collect(),
        })
    }
    fn upload_key_envelope(
        &self,
        _req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        Ok(KeyEnvelopeResponse {
            etag: "etag".to_owned(),
        })
    }
    fn download_key_envelope(
        &self,
        _req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        Err(RelayError::KeyEnvelopeMissing)
    }
    fn shared_channel_pull(
        &self,
        _req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
    fn share_log_push(&self, _req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
    fn share_view_pull(&self, _req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
    fn share_blob(&self, _req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
        Err(RelayError::ShareUnavailable)
    }

    fn share_blob_upload(&self, _req: ShareBlobUploadRequest) -> Result<(), RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_proposal_submit(
        &self,
        _req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_collection_write(
        &self,
        _req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
}

pub(super) struct PagedRelay {
    origin_max_probe_elapsed: Mutex<Vec<std::time::Duration>>,
    pub(super) pages: BTreeMap<i64, PullResponse>,
    blobs: BTreeMap<String, Vec<u8>>,
    /// Served in parts, and what each part's download answers instead, once.
    large_files: BTreeMap<String, Vec<u8>>,
    part_faults: Mutex<BTreeMap<usize, Result<Vec<u8>, RelayError>>>,
    /// What another process does to a store while a part downloads, once.
    outside: Mutex<Option<(usize, std::path::PathBuf, String)>>,
    coordinates: Mutex<BTreeMap<(String, i64), LogCoordinateResponse>>,
    pulls: Mutex<Vec<(i64, usize)>>,
    pub(super) coordinate_lookups: Mutex<Vec<(String, i64)>>,
    pushes: Mutex<Vec<PushRequest>>,
    download_batches: Mutex<Vec<BlobDownloadBatchRequest>>,
}

impl PagedRelay {
    pub(super) fn new(pages: impl IntoIterator<Item = (i64, PullResponse)>) -> Self {
        let pages = pages
            .into_iter()
            .map(|(cursor, mut page)| {
                assign_fixture_relay_sequences(&mut page);
                (cursor, page)
            })
            .collect();
        Self {
            pages,
            origin_max_probe_elapsed: Mutex::new(Vec::new()),
            blobs: BTreeMap::new(),
            large_files: BTreeMap::new(),
            part_faults: Mutex::new(BTreeMap::new()),
            outside: Mutex::default(),
            coordinates: Mutex::new(BTreeMap::new()),
            pulls: Mutex::new(Vec::new()),
            coordinate_lookups: Mutex::new(Vec::new()),
            pushes: Mutex::new(Vec::new()),
            download_batches: Mutex::new(Vec::new()),
        }
    }

    pub(super) fn with_coordinate(
        mut self,
        origin_id: &str,
        origin_seq: i64,
        response: LogCoordinateResponse,
    ) -> Self {
        self.coordinates
            .get_mut()
            .expect("coordinate responses")
            .insert((origin_id.to_owned(), origin_seq), response);
        self
    }
}

impl PagedRelay {
    fn large_file(
        &self,
        file: &[u8],
        part: Option<usize>,
    ) -> Result<BlobDownloadResponse, RelayError> {
        let mut parts = file.chunks(dohc_engine_storage::FILE_PART_BYTES);
        let Some(part) = part else {
            return Ok(BlobDownloadResponse {
                bytes: Vec::new(),
                parts: Some(FileParts {
                    byte_length: file.len() as u64,
                    part_sha256s: parts.map(dohc_engine_storage::hex_sha256).collect(),
                }),
            });
        };
        let outside = self
            .outside
            .lock()
            .unwrap()
            .take_if(|(at, _, _)| *at == part);
        if let Some((_, path, sql)) = outside {
            let store = rusqlite::Connection::open(path).unwrap();
            store.execute_batch(&sql).unwrap();
        }
        let fault = self.part_faults.lock().unwrap().remove(&part);
        let bytes = fault.unwrap_or_else(|| Ok(parts.nth(part).unwrap().to_vec()))?;
        Ok(BlobDownloadResponse { bytes, parts: None })
    }
}

fn assign_fixture_relay_sequences(page: &mut PullResponse) {
    let Ok(count) = i64::try_from(page.ops.len()) else {
        return;
    };
    let first = page.next_cursor.saturating_sub(count).saturating_add(1);
    for (index, op) in page.ops.iter_mut().enumerate() {
        op.relay_seq = i64::try_from(index)
            .ok()
            .and_then(|offset| first.checked_add(offset));
    }
}

impl RelayTransport for PagedRelay {
    fn push(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        let started = std::time::Instant::now();
        let accepted = req.ops.len();
        self.pushes.lock().unwrap().push(req.clone());
        let mut coordinates = self.coordinates.lock().expect("coordinate responses");
        // Check the whole batch before inserting, as the relay does for a cloned origin.
        for op in &req.ops {
            if let Some(
                LogCoordinateResponse::Present(existing)
                | LogCoordinateResponse::PresentBelowEpochFloor(existing),
            ) = coordinates.get(&(op.origin_id.clone(), op.origin_seq))
                && (existing.workspace_id != op.workspace_id
                    || existing.op_kind != op.op_kind
                    || existing.payload != op.payload
                    || existing.recorded_at_ms != op.recorded_at_ms)
            {
                return Err(RelayError::Conflict);
            }
        }
        let mut inserted = 0;
        for op in req.ops {
            let mut pulled = op;
            pulled.relay_seq = Some(100 + pulled.origin_seq);
            let coordinate = (pulled.origin_id.clone(), pulled.origin_seq);
            if !matches!(
                coordinates.get(&coordinate),
                Some(
                    LogCoordinateResponse::Present(_)
                        | LogCoordinateResponse::PresentBelowEpochFloor(_)
                )
            ) {
                coordinates.insert(coordinate, LogCoordinateResponse::Present(pulled));
                inserted += 1;
            }
        }
        let current_max_origin_seq = coordinates
            .iter()
            .filter_map(|((origin, seq), response)| {
                (origin == &req.origin_id
                    && matches!(
                        response,
                        LogCoordinateResponse::Present(_)
                            | LogCoordinateResponse::PresentBelowEpochFloor(_)
                    ))
                .then_some(*seq)
            })
            .max()
            .unwrap_or(-1);
        if accepted == 0 {
            self.origin_max_probe_elapsed
                .lock()
                .unwrap()
                .push(started.elapsed());
        }
        Ok(PushResponse {
            registered_references: Vec::new(),
            settlement_refusals: Vec::new(),
            hosted_refusals: Vec::new(),
            accepted,
            inserted,
            skipped: accepted - inserted,
            current_max_origin_seq,
        })
    }

    fn pull(&self, req: PullRequest) -> Result<PullResponse, RelayError> {
        self.pulls
            .lock()
            .expect("pull calls")
            .push((req.cursor, req.limit));
        let mut page = self
            .pages
            .get(&req.cursor)
            .cloned()
            .ok_or(RelayError::InvalidResponse)?;
        if !req.include_work_references {
            page.work_references.clear();
            page.next_reference_after = None;
            page.reference_has_more = false;
        }
        Ok(page)
    }

    fn lookup_log_coordinate(
        &self,
        req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        self.coordinate_lookups
            .lock()
            .expect("coordinate lookups")
            .push((req.origin_id.clone(), req.origin_seq));
        self.coordinates
            .lock()
            .expect("coordinate responses")
            .get(&(req.origin_id, req.origin_seq))
            .cloned()
            .ok_or(RelayError::InvalidResponse)
    }

    fn probe(&self, _req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        Ok(ProbeResponse { has_content: false })
    }

    fn claim_workspace(&self, _req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
        Ok(ClaimResponse)
    }

    fn rotate_epoch(&self, _req: EpochRequest) -> Result<EpochResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn blobs_have(&self, _req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        Ok(BlobHaveResponse {
            missing: Vec::new(),
        })
    }

    fn upload_blob(&self, _req: BlobUploadRequest) -> Result<(), RelayError> {
        Ok(())
    }

    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        self.download_batches
            .lock()
            .expect("blob download batches")
            .push(req.clone());
        Ok(BlobDownloadBatchResponse {
            results: req
                .blobs
                .into_iter()
                .map(|blob| {
                    if let Some(file) = self.large_files.get(&blob.sha256) {
                        return self.large_file(file, blob.part);
                    }
                    self.blobs
                        .get(&blob.sha256)
                        .cloned()
                        .map(|bytes| BlobDownloadResponse { bytes, parts: None })
                        .ok_or(RelayError::BlobMissing)
                })
                .collect(),
        })
    }

    fn upload_key_envelope(
        &self,
        _req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn download_key_envelope(
        &self,
        _req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        Err(RelayError::KeyEnvelopeMissing)
    }

    fn shared_channel_pull(
        &self,
        _req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_log_push(&self, _req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_view_pull(&self, _req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_blob(&self, _req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
        Err(RelayError::ShareUnavailable)
    }

    fn share_blob_upload(&self, _req: ShareBlobUploadRequest) -> Result<(), RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_proposal_submit(
        &self,
        _req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn share_collection_write(
        &self,
        _req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }
}

type ViewLog = Box<dyn Fn(i64) -> Result<ShareViewResponse, RelayError>>;

struct PagedShareRelay {
    shared_pages: BTreeMap<i64, SharedChannelResponse>,
    view_pages: BTreeMap<i64, ShareViewResponse>,
    /// Answers a view's pull from this cursor in place of `view_pages`.
    view_log: Option<ViewLog>,
    reference_pulls: Mutex<Vec<(bool, Option<String>)>>,
    shared_pushes: Mutex<Vec<ShareLogPushRequest>>,
    view_pulls: Mutex<Vec<(i64, usize)>>,
    after_view_pull: Option<Box<dyn Fn()>>,
    view_blobs: BTreeMap<String, Vec<u8>>,
    /// What the transport answers for a blob instead of serving it. The real
    /// HTTP transport stops reading at its own bound and reports
    /// `BlobTooLarge` on a body it never finished (`blob_body_overflow`), and
    /// nothing else in this file can produce that shape.
    view_blob_errors: BTreeMap<String, RelayError>,
    view_blobs_answered_per_batch: usize,
    share_blob_calls: Mutex<Vec<String>>,
    /// `proposal_calls` records the ORDER the submit lane touches
    /// the transport in, which is the property the blob ordering test needs
    /// and neither typed vector can state on its own.
    proposal_calls: Mutex<Vec<String>>,
    blob_uploads: Mutex<Vec<ShareBlobUploadRequest>>,
    proposal_submits: Mutex<Vec<ShareProposalSubmitRequest>>,
    collection_writes: Mutex<Vec<ShareCollectionWriteRequest>>,
    /// What the relay answers each direct write, in order. A write past the
    /// end is written.
    collection_write_answers:
        Mutex<std::collections::VecDeque<Result<ShareCollectionWriteResponse, RelayError>>>,
    /// Threads the share log refuses. As the relay does, it refuses a whole
    /// batch that holds an op on one of them and stores nothing of it.
    refused_threads: std::collections::BTreeSet<String>,
    /// As a Room does, refuse a post, reaction, decision or attachment on a
    /// thread the share log never took the create of.
    threads_required: bool,
    /// The share took no appends any more, as at View: the relay refuses every
    /// push whole as read-only.
    read_only: std::sync::atomic::AtomicBool,
    /// What the share log holds, by share and origin, numbered as the relay
    /// numbers it: an op it already holds is skipped when sent again
    /// unchanged and is a conflict when changed, and a gap is a conflict.
    share_logs: Mutex<BTreeMap<(String, String), Vec<ShareReplicationEnvelope>>>,
    /// The relay stores the next push, and its answer never arrives.
    lose_next_answer: std::sync::atomic::AtomicBool,
    /// The next push fails with this before the relay stores anything.
    fail_next_push: Mutex<Option<RelayError>>,
    /// As in [`FakeRelay`].
    largest_push: Option<(usize, RelayError)>,
}

impl PagedShareRelay {
    fn new(
        shared_pages: impl IntoIterator<Item = (i64, SharedChannelResponse)>,
        view_pages: impl IntoIterator<Item = (i64, ShareViewResponse)>,
    ) -> Self {
        Self {
            shared_pages: shared_pages.into_iter().collect(),
            view_pages: view_pages.into_iter().collect(),
            view_log: None,
            reference_pulls: Mutex::new(Vec::new()),
            shared_pushes: Mutex::new(Vec::new()),
            view_pulls: Mutex::new(Vec::new()),
            after_view_pull: None,
            view_blobs: BTreeMap::new(),
            view_blob_errors: BTreeMap::new(),
            view_blobs_answered_per_batch: crate::MAX_SHARE_BLOB_BATCH,
            share_blob_calls: Mutex::new(Vec::new()),
            proposal_calls: Mutex::new(Vec::new()),
            blob_uploads: Mutex::new(Vec::new()),
            proposal_submits: Mutex::new(Vec::new()),
            collection_writes: Mutex::new(Vec::new()),
            collection_write_answers: Mutex::new(std::collections::VecDeque::new()),
            refused_threads: std::collections::BTreeSet::new(),
            threads_required: false,
            read_only: std::sync::atomic::AtomicBool::new(false),
            share_logs: Mutex::new(BTreeMap::new()),
            lose_next_answer: std::sync::atomic::AtomicBool::new(false),
            fail_next_push: Mutex::new(None),
            largest_push: None,
        }
    }

    /// The ops the share log holds for one origin, in sequence.
    fn share_log(&self, share_id: &str, origin_id: &str) -> Vec<ShareReplicationEnvelope> {
        self.share_logs
            .lock()
            .expect("share logs")
            .get(&(share_id.to_owned(), origin_id.to_owned()))
            .cloned()
            .unwrap_or_default()
    }

    fn with_view_blobs(mut self, blobs: impl IntoIterator<Item = (String, Vec<u8>)>) -> Self {
        self.view_blobs = blobs.into_iter().collect();
        self
    }

    fn with_view_blob_errors(
        mut self,
        errors: impl IntoIterator<Item = (String, RelayError)>,
    ) -> Self {
        self.view_blob_errors = errors.into_iter().collect();
        self
    }
}

impl RelayTransport for PagedShareRelay {
    fn push(&self, _req: PushRequest) -> Result<PushResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn pull(&self, _req: PullRequest) -> Result<PullResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn lookup_log_coordinate(
        &self,
        _req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn probe(&self, _req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn claim_workspace(&self, _req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn rotate_epoch(&self, _req: EpochRequest) -> Result<EpochResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn blobs_have(&self, _req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn upload_blob(&self, _req: BlobUploadRequest) -> Result<(), RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn download_blobs(
        &self,
        _req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn upload_key_envelope(
        &self,
        _req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn download_key_envelope(
        &self,
        _req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        Err(RelayError::InvalidResponse)
    }

    fn shared_channel_pull(
        &self,
        req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError> {
        self.reference_pulls
            .lock()
            .unwrap()
            .push((req.include_work_references, req.reference_after.clone()));
        self.shared_pages
            .get(&req.cursor)
            .cloned()
            .ok_or(RelayError::InvalidResponse)
    }

    fn share_log_push(&self, req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
        refuse_larger_push(&self.largest_push, req.ops.iter().map(|op| &op.payload))?;
        if let Some(error) = self.fail_next_push.lock().expect("next push").take() {
            return Err(error);
        }
        if self.read_only.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(RelayError::ShareReadOnly);
        }
        if req.ops.iter().any(|op| {
            op.payload["threadId"]
                .as_str()
                .is_some_and(|thread| self.refused_threads.contains(thread))
        }) {
            return Err(RelayError::ShareOperationRejected);
        }
        let accepted = req.ops.len();
        let mut logs = self.share_logs.lock().expect("share logs");
        let log = logs
            .entry((req.share_id.clone(), req.origin_id.clone()))
            .or_default();
        let mut held = log.clone();
        let mut inserted = 0;
        for op in &req.ops {
            if self.threads_required
                && op.op_kind != "chat.thread.create"
                && let Some(thread) = op.payload["threadId"].as_str()
                && !held.iter().chain(&req.ops).any(|created| {
                    created.op_kind == "chat.thread.create"
                        && created.payload["threadId"] == thread
                        && created.origin_seq < op.origin_seq
                })
            {
                return Err(RelayError::ShareOperationRejected);
            }
            let seq = usize::try_from(op.origin_seq).map_err(|_| RelayError::Conflict)?;
            match held.get(seq) {
                Some(existing) if existing == op => {}
                Some(_) => return Err(RelayError::Conflict),
                None if seq == held.len() => {
                    held.push(op.clone());
                    inserted += 1;
                }
                None => return Err(RelayError::Conflict),
            }
        }
        *log = held;
        let current_max_origin_seq = i64::try_from(log.len()).expect("log length") - 1;
        drop(logs);
        self.shared_pushes
            .lock()
            .expect("shared push calls")
            .push(req);
        if self
            .lose_next_answer
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(RelayError::Partitioned);
        }
        Ok(PushResponse {
            registered_references: Vec::new(),
            settlement_refusals: Vec::new(),
            hosted_refusals: Vec::new(),
            accepted,
            inserted,
            skipped: accepted - inserted,
            current_max_origin_seq,
        })
    }

    fn share_view_pull(&self, req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
        self.reference_pulls
            .lock()
            .unwrap()
            .push((req.include_work_references, req.reference_after.clone()));
        self.view_pulls
            .lock()
            .expect("view pull calls")
            .push((req.cursor, req.limit));
        if let Some(after_view_pull) = &self.after_view_pull {
            after_view_pull();
        }
        if let Some(log) = &self.view_log {
            return log(req.cursor);
        }
        self.view_pages
            .get(&req.cursor)
            .cloned()
            .ok_or(RelayError::InvalidResponse)
    }

    fn share_blob(&self, req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
        self.share_blob_calls
            .lock()
            .expect("share blob calls")
            .push(req.sha256.clone());
        if let Some(error) = self.view_blob_errors.get(&req.sha256) {
            return Err(error.clone());
        }
        self.view_blobs
            .get(&req.sha256)
            .cloned()
            .map(|bytes| BlobDownloadResponse { bytes, parts: None })
            .ok_or(RelayError::InvalidResponse)
    }

    fn share_blobs(
        &self,
        requests: Vec<ShareBlobRequest>,
    ) -> Result<Vec<Result<BlobDownloadResponse, RelayError>>, RelayError> {
        Ok(requests
            .into_iter()
            .take(self.view_blobs_answered_per_batch)
            .map(|request| self.share_blob(request))
            .collect())
    }

    fn share_blob_upload(&self, req: ShareBlobUploadRequest) -> Result<(), RelayError> {
        self.proposal_calls
            .lock()
            .expect("proposal calls")
            .push(format!("blob:{}", req.sha256));
        self.blob_uploads.lock().expect("blob uploads").push(req);
        Ok(())
    }

    fn share_proposal_submit(
        &self,
        req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError> {
        self.proposal_calls
            .lock()
            .expect("proposal calls")
            .push("submit".to_owned());
        let ops = req.ops.len();
        self.proposal_submits
            .lock()
            .expect("proposal submits")
            .push(req);
        Ok(ShareProposalSubmitResponse {
            proposal_id: "proposal-1".to_owned(),
            ops,
        })
    }

    fn share_collection_write(
        &self,
        req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError> {
        self.proposal_calls
            .lock()
            .expect("proposal calls")
            .push("write".to_owned());
        let paths = req
            .changes
            .iter()
            .filter_map(|change| change.after_path.clone())
            .collect();
        self.collection_writes
            .lock()
            .expect("collection writes")
            .push(req);
        self.collection_write_answers
            .lock()
            .expect("collection write answers")
            .pop_front()
            .unwrap_or(Ok(ShareCollectionWriteResponse::Written { paths }))
    }
}

fn seed_identity(engine: &mut EngineStore) {
    adopt_join_identity(
        engine, "ws", "local", "epoch-1", "stream-1", 1_000, &NoFaults,
    )
    .expect("server-issued identity");
    let outcome = journal_local_replication_op(
        engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "probe.local",
        &json!({}),
        1_000,
        &NoFaults,
    )
    .expect("identity");
    assert_eq!(outcome, TxnOutcome::Committed(0));
}

#[test]
fn restored_backup_drains_its_older_reference_outbox() {
    use dohc_engine_domain::work_references::{
        WorkTargetInput, make_work_reference, pending_work_references,
    };
    let (_scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    let made = make_work_reference(
        &mut engine,
        "ws",
        &WorkTargetInput::TransactionalCollection {
            dataset_id: "00000000-0000-4000-8000-000000000001".into(),
            table_id: "00000000-0000-4000-8000-000000000002".into(),
        },
        1,
        &NoFaults,
    )
    .unwrap();
    drop(engine);
    let backup = path.with_file_name("backup.db");
    std::fs::copy(&path, &backup).unwrap();
    let mut engine = EngineStore::open(&path, 2).unwrap();
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "DELETE FROM work_references WHERE reference=?1",
                [&made.reference],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let newer = make_work_reference(
        &mut engine,
        "ws",
        &WorkTargetInput::TransactionalCollection {
            dataset_id: "00000000-0000-4000-8000-000000000001".into(),
            table_id: "00000000-0000-4000-8000-000000000002".into(),
        },
        2,
        &NoFaults,
    )
    .unwrap();
    assert_ne!(newer.reference, made.reference);
    let client = RelaySyncClient::new(FakeRelay::default());
    client
        .push_workspace(&mut engine, "ws", &NoFaults, &NoLiveLeases, 3, 0)
        .unwrap();
    assert!(pending_work_references(&engine, "ws").unwrap().is_empty());
    drop(engine);
    let mut restored = EngineStore::open(&backup, 4).unwrap();
    assert_eq!(
        pending_work_references(&restored, "ws").unwrap()[0].reference,
        made.reference
    );
    let target = dohc_engine_domain::work_references::WorkTarget::TransactionalCollection {
        dataset_id: "00000000-0000-4000-8000-000000000001".into(),
        table_id: "00000000-0000-4000-8000-000000000002".into(),
    };
    let existing = client.transport().existing_work_reference(&target);
    assert_eq!(existing.reference, newer.reference);
    *client.transport().pull.lock().unwrap() = Some(PullResponse {
        work_references: vec![existing],
        next_reference_after: Some("1".into()),
        reference_has_more: false,
        ops: Vec::new(),
        next_cursor: 0,
        has_more: false,
    });
    client
        .pull_chat_workspace(
            &mut restored,
            &mut Default::default(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            5,
        )
        .unwrap();
    restored
        .read_with(|conn| {
            let learned: String = conn.query_row(
                "SELECT reference FROM learned_work_references WHERE reference=?1",
                [&newer.reference],
                |row| row.get(0),
            )?;
            assert_eq!(learned, newer.reference);
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
    let reused = make_work_reference(
        &mut restored,
        "ws",
        &WorkTargetInput::TransactionalCollection {
            dataset_id: "00000000-0000-4000-8000-000000000001".into(),
            table_id: "00000000-0000-4000-8000-000000000002".into(),
        },
        5,
        &NoFaults,
    )
    .unwrap();
    assert_eq!(reused.reference, made.reference);
    assert!(!reused.created);
    client
        .push_workspace(&mut restored, "ws", &NoFaults, &NoLiveLeases, 5, 0)
        .unwrap();
    assert!(pending_work_references(&restored, "ws").unwrap().is_empty());
    let bindings = client.transport().reference_bindings.lock().unwrap();
    assert_eq!(bindings.len(), 2);
    assert_eq!(
        bindings.get(&made.reference).map(|mapping| &mapping.target),
        bindings
            .get(&newer.reference)
            .map(|mapping| &mapping.target)
    );
}

fn seed_replication_version(engine: &mut EngineStore, version_id: &str, kind: &str) {
    seed_replication_version_in_workspace(engine, "ws", version_id, kind);
}

fn seed_replication_version_in_workspace(
    engine: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    kind: &str,
) {
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO versioned_workspaces (workspace_id, main_version_id) \
                 VALUES (?1, 'main')",
                [workspace_id],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT OR IGNORE INTO versions \
                 (workspace_id, version_id, kind, name, created_at_ms) \
                 VALUES (?1, ?2, ?3, ?2, 1)",
                params![workspace_id, version_id, kind],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed replication version");
}

fn shipped_text_snapshot(object_id: &str, path: &str, blob_sha256: &str) -> serde_json::Value {
    json!({
        "objectId": object_id,
        "objectCreatedAtMs": 1_100,
        "path": path,
        "blobSha256": blob_sha256,
        "byteLength": 7,
        "updatedAtMs": 1_200,
        "latestMomentId": format!("{object_id}-moment"),
        "metadata": {"origin": "sync"}
    })
}

fn version_create_with_shipped_snapshots(
    origin: &str,
    version_id: &str,
    snapshots: Vec<serde_json::Value>,
) -> ReplicationEnvelope {
    envelope(
        origin,
        0,
        "version.create",
        json!({
            "versionId": version_id,
            "name": version_id,
            "kind": "named",
            "forkVersionId": "main",
            "forkMomentId": "fork-moment",
            "createdAtMs": 1_500,
            "forkSnapshots": snapshots
        }),
    )
}

// Keep child modules after assert_invalid_refusal so they inherit its macro scope.
mod bound_device_change;
mod chat;
mod enrolment_seed;
mod file_export_lane;
mod hosted_replica;
mod large_file_changes;
mod late_messages;
mod markdown_write_hold;
mod moved_question;
mod note_format_two;
mod ordinary_pull_progress;
mod outbound_authors;
pub(crate) mod owner_publication;
mod power_cut;
mod queued_updates;
mod received_large_files;
mod record_file_edit;
mod recover;
mod recovery_converges;
mod recovery_names;
pub(crate) mod relay_pull;
mod relay_pull_bench;
mod remote_changes;
mod secret;
mod sent_large_files;
mod share_comments;
mod share_direct_write;
mod share_proposal;
mod share_restarts;
mod share_view;
mod shared_channel;
mod two_renames;
mod version;
mod ydoc_base;
mod ydoc_cache;
mod ydoc_drain;
mod ydoc_projection_authors;
mod ydoc_restore;

mod nested_contract_production_folds {
    use super::*;
    #[test]
    fn refuses_outside_edits_before_journaling() {
        let corpus: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tools/rust-engine-program/nested-markdown-contract.json"
        ))
        .unwrap();
        let sources = corpus["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|case| case["productionFoldRefuse"] == true)
            .map(|case| case["source"].as_str().unwrap());
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.rewrite_content_to_markdown(
            dohc_engine_collab::ContentKind::Richdoc,
            "Other settled body",
        )
        .unwrap();
        let seed = doc.encode_full_state();
        for source in sources {
            let (_scratch, _path, mut store) = open_store();
            seed_replication_version(&mut store, "main", "main");
            store.write_with(&NoFaults, |tx| { tx.execute_batch("INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES('ws','probe-origin','epoch','stream',1); INSERT INTO sync_relay_cursors(workspace_id,cursor,replication_epoch,stream_identity) VALUES('ws','0','epoch','stream');").map_err(SyncError::persist) }).unwrap();
            let key = dohc_engine_collab::DocKey::new("ws", "main", "probe").unwrap();
            VersionedTextStore::new(&mut store)
                .write_text(
                    &dohc_engine_domain::WriteText {
                        workspace_id: "ws".into(),
                        version_id: "main".into(),
                        object_id: "probe".into(),
                        path: "notes/probe.md".into(),
                        text: "Other settled body\n".into(),
                        moment_id: "seed-settled".into(),
                        metadata_origin: "ydoc".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 1501,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
            dohc_engine_collab::claim_base(
                &mut store,
                &key,
                dohc_engine_collab::ContentKind::Richdoc,
                &seed,
                &NoFaults,
                1500,
            )
            .unwrap();
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE ydoc_docs SET last_settled_sha=?1 WHERE object_id='probe'",
                        [dohc_engine_storage::hex_sha256(b"Other settled body\n")],
                    )
                    .map_err(SyncError::persist)
                })
                .unwrap();
            let result = store.write_with(&NoFaults, |tx| {
                crate::ydoc_apply::fold_resolution_into_ydoc_in_tx(
                    tx,
                    "ws",
                    "main",
                    "probe",
                    "notes/probe.md",
                    source,
                    1600,
                )
            });
            let loaded = dohc_engine_collab::load_persisted(&store, &key)
                .unwrap()
                .unwrap();
            let canonical = loaded
                .doc
                .project(dohc_engine_collab::ContentKind::Richdoc)
                .unwrap()
                .content;
            let journaled:i64=store.read_with(|conn|conn.query_row("SELECT COUNT(*) FROM replication_log WHERE op_kind='ydoc.update' AND imported=0",[],|row|row.get(0))).unwrap();
            assert!(result.is_err(), "{source}");
            assert_eq!(canonical, "Other settled body\n", "{source}");
            assert_eq!(journaled, 0, "{source}");
        }
    }
}

mod passive_store;
