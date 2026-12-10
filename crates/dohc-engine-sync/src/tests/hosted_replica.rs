use super::*;
use dohc_engine_collab::live_update_application::ReleasedTails;
use dohc_engine_collab::live_update_application::owner_activations::ACTIVATE_ADOPTION;
use std::sync::atomic::{AtomicBool, AtomicI64};

const HOST: &str = "service-host:host";

fn hosted_store() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut store) = open_store();
    assert_eq!(
        create_hosted_replica(
            &mut store, "ws", HOST, "epoch-1", "stream-1", 1_000, &NoFaults
        )
        .unwrap(),
        TxnOutcome::Committed(AdoptJoinIdentityOutcome::Adopted)
    );
    (scratch, path, store)
}

fn retained(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM relay_deferred_ops", [], |row| {
                row.get(0)
            })
        })
        .unwrap()
}

#[test]
fn a_replica_is_hosted_only_by_its_row() {
    let (_scratch, _path, mut store) = open_store();
    for refused in [
        create_hosted_replica(
            &mut store,
            "ws",
            "origin:host",
            "epoch-1",
            "stream-1",
            1,
            &NoFaults,
        ),
        adopt_join_identity(&mut store, "ws", HOST, "epoch-1", "stream-1", 1, &NoFaults),
    ] {
        assert!(matches!(refused, Err(SyncError::InvalidInput { .. })));
    }
    seed_identity(&mut store);
    assert!(
        matches!(
            create_hosted_replica(&mut store, "ws", HOST, "epoch-1", "stream-1", 1, &NoFaults),
            Err(SyncError::InvalidInput { .. })
        ),
        "an ordinary replica never becomes hosted"
    );

    let (_scratch, _path, mut hosted) = hosted_store();
    assert_eq!(
        create_hosted_replica(&mut hosted, "ws", HOST, "epoch-1", "stream-1", 1, &NoFaults)
            .unwrap(),
        TxnOutcome::Committed(AdoptJoinIdentityOutcome::AlreadyMatched)
    );
    assert!(
        matches!(
            adopt_join_identity(
                &mut hosted,
                "ws",
                "origin:x",
                "epoch-1",
                "stream-1",
                1,
                &NoFaults
            ),
            Err(SyncError::InvalidInput { .. })
        ),
        "a hosted replica never becomes ordinary"
    );
}

/// A hosted replica refuses every write to work it already holds, so a
/// local-only workspace with work in it must not become one. Neither has a
/// sync identity, so only the work refuses it.
#[test]
fn only_a_workspace_without_work_becomes_a_hosted_replica() {
    let with_file: fn(&mut EngineStore) = |store| {
        let mut files = VersionedTextStore::new(store);
        files
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        files
            .write_text(
                &dohc_engine_domain::WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "local-object".to_owned(),
                    path: "notes.md".to_owned(),
                    text: "local work".to_owned(),
                    moment_id: "local-moment".to_owned(),
                    metadata_origin: "user".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
    };
    let with_chat: fn(&mut EngineStore) = |store| {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO chat_channels \
                     (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                     VALUES ('ws','channel','Channel','channel','channel',1,1)",
                    [],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
    };
    for seed in [with_file, with_chat] {
        let (_scratch, _path, mut store) = open_store();
        seed(&mut store);
        assert!(read_sync_identity(&store, "ws").unwrap().is_none());
        assert!(matches!(
            create_hosted_replica(&mut store, "ws", HOST, "epoch-1", "stream-1", 1, &NoFaults),
            Err(SyncError::InvalidInput {
                reason: crate::HOSTED_REPLICA_NOT_PRISTINE
            })
        ));
        assert!(!is_hosted_replica(&store, "ws").unwrap());
        assert!(read_sync_identity(&store, "ws").unwrap().is_none());
    }
}

fn document_op(seq: i64, relay_seq: i64, object_id: &str) -> ReplicationEnvelope {
    let mut op = envelope(
        "owner",
        seq,
        "live.audit.application",
        json!({ "objectId": object_id }),
    );
    op.relay_seq = Some(relay_seq);
    op
}

fn host_document(store: &mut EngineStore, object_id: &str) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO hosted_documents (workspace_id,object_id,path,state,scope_generation) \
                 SELECT workspace_id,?1,?1||'.md','ready',scope_generation FROM hosted_replicas \
                 WHERE workspace_id='ws'",
                [object_id],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
}

fn last_outbound_seq(store: &EngineStore) -> i64 {
    count(
        store,
        "SELECT MAX(last_outbound_seq) FROM (SELECT last_outbound_seq FROM hosted_replicas          WHERE workspace_id='ws' UNION ALL SELECT last_outbound_seq FROM hosted_document_lines          WHERE workspace_id='ws')",
    )
}

fn line(object_id: &str) -> String {
    crate::hosted::document_line(HOST, object_id)
}

#[test]
fn hosted_outbound_sequences_survive_purged_journal_rows_and_reopen() {
    let (_scratch, path, mut store) = hosted_store();
    host_document(&mut store, "doc-a");
    let journal = |store: &mut EngineStore| match journal_local_replication_op(
        store,
        "ws",
        HOST,
        "epoch-1",
        "stream-1",
        "live.audit.application",
        &json!({"objectId": "doc-a"}),
        1_000,
        &NoFaults,
    )
    .unwrap()
    {
        TxnOutcome::Committed(seq) => seq,
        TxnOutcome::Crashed { .. } => panic!("no fault was injected"),
    };
    let mut written = vec![journal(&mut store), journal(&mut store)];
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM replication_log WHERE workspace_id='ws'", [])
                .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    drop(store);

    let mut store = EngineStore::open(&path, 2_000).unwrap();
    written.push(journal(&mut store));
    let TxnOutcome::Committed(in_tx) = store
        .write_with(&NoFaults, |tx| {
            journal_local_op_in_tx(
                tx,
                "ws",
                "live.audit.application",
                &json!({"objectId": "doc-a"}),
                2_000,
            )
        })
        .unwrap()
    else {
        panic!("no fault was injected");
    };
    written.push(in_tx);
    assert_eq!(written, [0, 1, 2, 3]);
    assert_eq!(last_outbound_seq(&store), 3);
}

#[test]
fn a_hosted_replica_journals_only_its_documents_live_work() {
    let (_scratch, _path, mut store) = hosted_store();
    host_document(&mut store, "doc-a");
    let in_tx = |store: &mut EngineStore, kind: &str, payload: serde_json::Value| {
        store.write_with(&NoFaults, |tx| {
            journal_local_op_in_tx(tx, "ws", kind, &payload, 2_000)
        })
    };
    for (kind, payload) in [
        ("chat.message.create", json!({"threadId": "thread"})),
        ("secret.file.put", json!({"objectId": "doc-a"})),
        ("version.create", json!({"versionId": "fork"})),
        ("conflict.resolve", json!({"conflictId": "conflict"})),
        ("workspace.init", json!({})),
        ("moment.append", json!({"objectId": "private"})),
        ("ydoc.update", json!({"objectId": "private"})),
        ("moment.append", json!({})),
    ] {
        assert!(
            matches!(
                in_tx(&mut store, kind, payload.clone()),
                Err(SyncError::InvalidInput {
                    reason: "a hosted replica writes only its hosted documents"
                })
            ),
            "{kind} {payload}"
        );
        assert!(matches!(
            journal_local_replication_op(
                &mut store, "ws", HOST, "epoch-1", "stream-1", kind, &payload, 2_000, &NoFaults
            ),
            Err(SyncError::InvalidInput { .. })
        ));
    }
    assert_eq!(count(&store, "SELECT COUNT(*) FROM replication_log"), 0);
    assert_eq!(last_outbound_seq(&store), -1, "a refusal takes no sequence");

    let mut written = Vec::new();
    for (kind, payload) in [
        ("ydoc.update", json!({"objectId": "doc-a"})),
        ("moment.append", json!({"objectId": "doc-a"})),
        ("live.audit.application", json!({"objectId": "doc-a"})),
        (
            "live.audit.settlement",
            json!({"record": {"binding": {"objectId": "doc-a"}}}),
        ),
        (
            "live.audit.base",
            json!({"record": {"checkpoint": {"binding": {"objectId": "doc-a"}}}}),
        ),
    ] {
        let TxnOutcome::Committed(seq) = in_tx(&mut store, kind, payload).unwrap() else {
            panic!("no fault was injected");
        };
        written.push(seq);
    }
    assert_eq!(written, [0, 1, 2, 3, 4]);
    assert_eq!(last_outbound_seq(&store), 4);
}

/// The relay's scoped feed, in memory. It serves `workspace.init` and the
/// rows of shared documents with their original coordinates, withholds every
/// other row, and examines `raw_rows_per_page` rows per page as the relay
/// bounds its scan, so its cursor passes withheld rows. Under a stale scope
/// token it serves nothing and keeps the cursor. It reads above
/// `epoch_log_floor`, as the relay does after an epoch rotation.
struct HostedFeed {
    log: Mutex<Vec<ReplicationEnvelope>>,
    epoch_log_floor: AtomicI64,
    shared: Mutex<BTreeMap<String, String>>,
    revision: AtomicUsize,
    blobs: Mutex<BTreeMap<String, Vec<u8>>>,
    raw_rows_per_page: AtomicUsize,
    pulls: Mutex<Vec<HostedPullRequest>>,
    pushes: Mutex<Vec<PushRequest>>,
    /// Documents whose new host ops the relay refuses, each kept as a refusal at its coordinate.
    refusing: Mutex<BTreeSet<String>>,
    /// Corrupts each push response after the relay recorded the batch.
    garble: Mutex<Option<fn(&mut PushResponse)>>,
    /// Loses the reply to the next push after the relay recorded its batch.
    lose_push_reply: AtomicBool,
    downloads: Mutex<Vec<String>>,
}

impl HostedFeed {
    fn new() -> Self {
        Self {
            log: Mutex::new(Vec::new()),
            epoch_log_floor: AtomicI64::new(0),
            shared: Mutex::new(BTreeMap::new()),
            revision: AtomicUsize::new(0),
            blobs: Mutex::new(BTreeMap::new()),
            raw_rows_per_page: AtomicUsize::new(usize::MAX),
            pulls: Mutex::new(Vec::new()),
            pushes: Mutex::new(Vec::new()),
            refusing: Mutex::new(BTreeSet::new()),
            garble: Mutex::new(None),
            lose_push_reply: AtomicBool::new(false),
            downloads: Mutex::new(Vec::new()),
        }
    }

    fn append(&self, mut op: ReplicationEnvelope) {
        let mut log = self.log.lock().unwrap();
        op.relay_seq = Some(log.len() as i64 + 1);
        log.push(op);
    }

    fn share(&self, object_id: &str, path: &str) {
        self.shared
            .lock()
            .unwrap()
            .insert(object_id.to_owned(), path.to_owned());
        self.revision.fetch_add(1, Ordering::SeqCst);
    }

    fn unshare(&self, object_id: &str) {
        self.shared.lock().unwrap().remove(object_id);
        self.revision.fetch_add(1, Ordering::SeqCst);
    }

    fn token(&self) -> String {
        format!("scope-{}", self.revision.load(Ordering::SeqCst))
    }

    fn create(&self, origin: &str, seq: i64, object_id: &str, path: &str, text: &str) {
        let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
        self.blobs
            .lock()
            .unwrap()
            .insert(sha.clone(), text.as_bytes().to_vec());
        self.append(envelope(
            origin,
            seq,
            "moment.append",
            json!({
                "momentId": format!("moment-{origin}-{seq}"),
                "versionId": "main",
                "objectId": object_id,
                "objectCreatedAtMs": 1,
                "path": path,
                "recordedAtMs": 2_000,
                "operation": "write",
                "payloadBeforeBlobSha256": null,
                "payloadBeforePath": null,
                "payloadAfterBlobSha256": sha,
                "payloadAfterPath": path,
                "metadata": {"origin": "sync"},
                "beforePresent": "absent"
            }),
        ));
    }

    #[allow(clippy::too_many_arguments)]
    fn rename(
        &self,
        origin: &str,
        seq: i64,
        object_id: &str,
        from: &str,
        to: &str,
        text: &str,
        before_moment_id: &str,
    ) {
        let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
        self.append(envelope(
            origin,
            seq,
            "moment.append",
            json!({
                "momentId": format!("moment-{origin}-{seq}"),
                "versionId": "main",
                "objectId": object_id,
                "objectCreatedAtMs": 1,
                "path": to,
                "recordedAtMs": 2_000,
                "operation": "rename",
                "payloadBeforeBlobSha256": sha,
                "payloadBeforePath": from,
                "payloadAfterBlobSha256": sha,
                "payloadAfterPath": to,
                "metadata": {"origin": "sync"},
                "beforePresent": "present",
                "beforeObjectId": object_id,
                "beforeVersionId": "main",
                "beforePath": from,
                "beforeBlobSha256": sha,
                "beforeContentKind": "text",
                "beforeUpdatedAtMs": 1_500,
                "beforeLatestMomentId": before_moment_id,
                "beforeMetadata": {"origin": "sync"}
            }),
        ));
    }
}

impl RelayTransport for HostedFeed {
    fn push(&self, _req: PushRequest) -> Result<PushResponse, RelayError> {
        // The relay refuses a service-host origin outside the hosted routes.
        Err(RelayError::BadRequest)
    }

    fn pull(&self, _req: PullRequest) -> Result<PullResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn pull_hosted(&self, req: HostedPullRequest) -> Result<HostedPullResponse, RelayError> {
        self.pulls.lock().unwrap().push(req.clone());
        let shared = self.shared.lock().unwrap().clone();
        let scope = HostedScope {
            token: self.token(),
            documents: shared
                .iter()
                .map(|(object_id, path)| HostedScopeDocument {
                    object_id: object_id.clone(),
                    path: path.clone(),
                })
                .collect(),
        };
        if req.scope_token.as_deref() != Some(scope.token.as_str()) {
            return Ok(HostedPullResponse {
                scope,
                ops: Vec::new(),
                next_cursor: req.cursor,
                has_more: false,
            });
        }
        if req
            .object_id
            .as_ref()
            .is_some_and(|object_id| !shared.contains_key(object_id))
        {
            return Err(RelayError::BadRequest);
        }
        let since = req.cursor.max(self.epoch_log_floor.load(Ordering::SeqCst));
        let log = self.log.lock().unwrap();
        let rows = log
            .iter()
            .filter(|row| row.relay_seq.unwrap() > since)
            .collect::<Vec<_>>();
        let raw = self.raw_rows_per_page.load(Ordering::SeqCst);
        let (mut ops, mut scanned, mut next_cursor) = (Vec::new(), 0, since);
        for row in &rows {
            if scanned == raw || ops.len() == req.limit {
                break;
            }
            scanned += 1;
            next_cursor = row.relay_seq.unwrap();
            let admitted = match (crate::hosted::hosted_document(row), &req.object_id) {
                (Some(object_id), Some(filter)) => object_id == filter.as_str(),
                (Some(object_id), None) => shared.contains_key(object_id),
                (None, None) => row.op_kind == "workspace.init",
                (None, Some(_)) => false,
            };
            if admitted {
                ops.push((*row).clone());
            }
        }
        Ok(HostedPullResponse {
            scope,
            ops,
            next_cursor: if next_cursor == since {
                req.cursor
            } else {
                next_cursor
            },
            has_more: scanned < rows.len(),
        })
    }

    fn push_hosted(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        if !req.origin_id.starts_with(SERVICE_HOST_ORIGIN_PREFIX) {
            return Err(RelayError::BadRequest);
        }
        self.pushes.lock().unwrap().push(req.clone());
        let mut next = BTreeMap::<String, i64>::new();
        for row in self.log.lock().unwrap().iter() {
            let seq = next.entry(row.origin_id.clone()).or_default();
            *seq = (*seq).max(row.origin_seq + 1);
        }
        for op in &req.ops {
            let seq = next.entry(op.origin_id.clone()).or_default();
            if op.origin_seq > *seq {
                return Err(RelayError::Conflict);
            }
            *seq = (*seq).max(op.origin_seq + 1);
        }
        let accepted = req.ops.len();
        let mut inserted = 0;
        let mut hosted_refusals = Vec::new();
        for op in req.ops {
            let present = self
                .log
                .lock()
                .unwrap()
                .iter()
                .find(|row| row.origin_id == op.origin_id && row.origin_seq == op.origin_seq)
                .map(|row| row.op_kind.clone());
            // A retried coordinate keeps its first decision.
            let refused = match present {
                Some(kind) => kind == "relay.refused",
                None => {
                    let refused = crate::hosted::hosted_document(&op)
                        .is_some_and(|object_id| self.refusing.lock().unwrap().contains(object_id));
                    let mut row = op.clone();
                    if refused {
                        row.op_kind = "relay.refused".to_owned();
                        row.payload =
                            json!({"opKind": op.op_kind, "reason": "outside-hosted-documents"});
                    }
                    self.append(row);
                    inserted += 1;
                    refused
                }
            };
            if refused {
                hosted_refusals.push(HostedPushRefusal {
                    origin_id: op.origin_id,
                    origin_seq: op.origin_seq,
                    op_kind: op.op_kind,
                    reason: "outside-hosted-documents".to_owned(),
                });
            }
        }
        let current_max_origin_seq = self
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|row| row.origin_id == req.origin_id)
            .map(|row| row.origin_seq)
            .max()
            .unwrap_or(-1);
        let mut response = PushResponse {
            registered_references: Vec::new(),
            settlement_refusals: Vec::new(),
            hosted_refusals,
            accepted,
            inserted,
            skipped: accepted - inserted,
            current_max_origin_seq,
        };
        if let Some(garble) = *self.garble.lock().unwrap() {
            garble(&mut response);
        }
        if self.lose_push_reply.swap(false, Ordering::SeqCst) {
            return Err(RelayError::WorkspaceUnavailable);
        }
        Ok(response)
    }

    fn lookup_log_coordinate(
        &self,
        req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        Ok(self
            .log
            .lock()
            .unwrap()
            .iter()
            .find(|row| row.origin_id == req.origin_id && row.origin_seq == req.origin_seq)
            .cloned()
            .map_or(
                LogCoordinateResponse::Absent,
                LogCoordinateResponse::Present,
            ))
    }

    fn probe(&self, _req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        Ok(ProbeResponse { has_content: false })
    }

    fn claim_workspace(&self, _req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn rotate_epoch(&self, _req: EpochRequest) -> Result<EpochResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn blobs_have(&self, req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        let blobs = self.blobs.lock().unwrap();
        Ok(BlobHaveResponse {
            missing: req
                .sha256s
                .into_iter()
                .filter(|sha256| !blobs.contains_key(sha256))
                .collect(),
        })
    }

    fn upload_blob(&self, req: BlobUploadRequest) -> Result<(), RelayError> {
        self.blobs.lock().unwrap().insert(req.sha256, req.bytes);
        Ok(())
    }

    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        let blobs = self.blobs.lock().unwrap();
        self.downloads
            .lock()
            .unwrap()
            .extend(req.blobs.iter().map(|blob| blob.sha256.clone()));
        Ok(BlobDownloadBatchResponse {
            results: req
                .blobs
                .iter()
                .map(|blob| {
                    blobs
                        .get(&blob.sha256)
                        .cloned()
                        .map(|bytes| BlobDownloadResponse { bytes })
                        .ok_or(RelayError::BlobMissing)
                })
                .collect(),
        })
    }

    fn upload_key_envelope(
        &self,
        _req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn download_key_envelope(
        &self,
        _req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn shared_channel_pull(
        &self,
        _req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn share_log_push(&self, _req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn share_view_pull(&self, _req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn share_blob(&self, _req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn share_blob_upload(&self, _req: ShareBlobUploadRequest) -> Result<(), RelayError> {
        Err(RelayError::BadRequest)
    }

    fn share_proposal_submit(
        &self,
        _req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError> {
        Err(RelayError::BadRequest)
    }

    fn share_collection_write(
        &self,
        _req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError> {
        Err(RelayError::BadRequest)
    }
}

fn hosted_feed() -> HostedFeed {
    let feed = HostedFeed::new();
    feed.append(envelope("owner", 0, "workspace.init", json!({})));
    feed.create("owner", 1, "doc-a", "a.md", "hosted a");
    feed.create("owner", 2, "private", "private.md", "private");
    feed.create("owner", 3, "doc-b", "b.md", "hosted b");
    feed.share("doc-a", "a.md");
    feed
}

fn pass(
    client: &RelaySyncClient<HostedFeed>,
    store: &mut EngineStore,
    faults: &dyn dohc_engine_storage::FaultInjector,
) -> Result<HostedPassOutcome, RelayError> {
    // As the actor's relay coordinator runs it: each released-tail
    // validation the pass waits for completes, and the pass goes on.
    let mut cache = WriterDocCache::new();
    loop {
        match client.pull_hosted_workspace(store, &mut cache, "ws", "relay", faults, &NoLiveLeases)
        {
            Err(RelayError::ValidationPending(pending)) => {
                pending.validate().wait().unwrap();
            }
            pass => return pass,
        }
    }
}

fn commit(
    client: &RelaySyncClient<HostedFeed>,
    store: &mut EngineStore,
    outcome: &HostedPassOutcome,
) -> bool {
    let Some(pending) = &outcome.pending_cursor else {
        return false;
    };
    match client
        .commit_hosted_cursor(store, "ws", pending, &ReleasedTails::uncached(), &NoFaults)
        .unwrap()
    {
        TxnOutcome::Committed(commit) => commit.committed,
        TxnOutcome::Crashed { .. } => panic!("no fault was injected"),
    }
}

fn sync(client: &RelaySyncClient<HostedFeed>, store: &mut EngineStore) {
    for _ in 0..64 {
        let outcome = pass(client, store, &NoFaults).unwrap();
        commit(client, store, &outcome);
        if !outcome.has_more {
            return;
        }
    }
    panic!("the hosted replica did not catch up");
}

/// Park every departed document that can park, and forget each retired file
/// as the runtime does once the file is gone. Answers whether one parked or
/// a path came free.
fn park(store: &mut EngineStore) -> bool {
    let mut parked = false;
    for document in departed_hosted_documents(store, "ws").unwrap() {
        parked |= park_hosted_document(store, "ws", &document.object_id, "main", &NoFaults)
            .unwrap()
            == TxnOutcome::Committed(true);
    }
    for file in retired_hosted_files(store, "ws").unwrap() {
        forget_retired_hosted_file(store, "ws", &file.path, &NoFaults).unwrap();
        parked = true;
    }
    parked
}

/// [`sync`], parking where the runtime does: after a pass that adopted a
/// scope, and after each commit. Parking leaves more to pull.
fn sync_parking(client: &RelaySyncClient<HostedFeed>, store: &mut EngineStore) {
    for _ in 0..64 {
        let outcome = pass(client, store, &NoFaults).unwrap();
        commit(client, store, &outcome);
        if !park(store) && !outcome.has_more {
            return;
        }
    }
    panic!("the hosted replica did not catch up");
}

fn is_parked(store: &EngineStore, object_id: &str) -> bool {
    count(
        store,
        &format!(
            "SELECT EXISTS(SELECT 1 FROM hosted_documents WHERE object_id='{object_id}' \
               AND state='parked') \
             AND EXISTS(SELECT 1 FROM hosted_parked_snapshots WHERE object_id='{object_id}') \
             AND NOT EXISTS(SELECT 1 FROM snapshots WHERE object_id='{object_id}') \
             AND NOT EXISTS(SELECT 1 FROM path_aliases WHERE object_id='{object_id}')"
        ),
    ) == 1
}

/// The tables with an `object_id` column that still hold a row of
/// `object_id`, so a table added later is checked too.
fn holding(store: &EngineStore, object_id: &str) -> Vec<String> {
    store
        .read_with(|conn| {
            let tables = conn
                .prepare(
                    "SELECT name FROM sqlite_schema s WHERE type='table' \
                     AND EXISTS(SELECT 1 FROM pragma_table_info(s.name) WHERE name='object_id')",
                )?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            let mut holding = Vec::new();
            for table in tables {
                let rows: i64 = conn.query_row(
                    &format!("SELECT COUNT(*) FROM \"{table}\" WHERE object_id=?1"),
                    [object_id],
                    |row| row.get(0),
                )?;
                if rows > 0 {
                    holding.push(table);
                }
            }
            Ok::<_, rusqlite::Error>(holding)
        })
        .unwrap()
}

fn has_blob(store: &EngineStore, sha256: &str) -> bool {
    count(
        store,
        &format!(
            "SELECT EXISTS(SELECT 1 FROM blobs WHERE sha256='{sha256}') \
             OR EXISTS(SELECT 1 FROM binary_blobs WHERE sha256='{sha256}')"
        ),
    ) == 1
}

fn replica(store: &EngineStore) -> HostedReplicaState {
    read_hosted_replica(store, "ws").unwrap().unwrap()
}

fn document(store: &EngineStore, object_id: &str) -> Option<HostedDocumentState> {
    replica(store).documents.get(object_id).cloned()
}

fn ready(store: &EngineStore, object_id: &str) -> bool {
    document(store, object_id).unwrap().status == HostedDocumentStatus::Ready
}

fn coordinates(store: &EngineStore) -> Vec<(String, i64)> {
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT origin_id,origin_seq FROM replication_log \
                 WHERE workspace_id='ws' ORDER BY origin_id,origin_seq",
            )?;
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap()
}

fn content(store: &EngineStore) -> (BTreeMap<String, String>, BTreeMap<String, i64>) {
    store
        .read_with(|conn| {
            let mut heads = conn.prepare(
                "SELECT s.object_id,b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.workspace_id='ws' AND s.version_id='main'",
            )?;
            let heads = heads
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()?;
            let mut moments = conn.prepare(
                "SELECT moment_id,COUNT(*) FROM moments WHERE workspace_id='ws' GROUP BY moment_id",
            )?;
            let moments = moments
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()?;
            Ok::<_, rusqlite::Error>((heads, moments))
        })
        .unwrap()
}

fn count(store: &EngineStore, sql: &str) -> i64 {
    store
        .read_with(|conn| conn.query_row(sql, [], |row| row.get(0)))
        .unwrap()
}

#[test]
fn a_pass_fetched_under_an_older_scope_cannot_commit() {
    let (_scratch, _path, mut store) = hosted_store();
    let client = RelaySyncClient::new(hosted_feed());
    pass(&client, &mut store, &NoFaults).unwrap();
    let backfill = pass(&client, &mut store, &NoFaults).unwrap();
    client.transport().share("doc-b", "b.md");
    assert_eq!(
        pass(&client, &mut store, &NoFaults).unwrap().pending_cursor,
        None
    );
    assert!(!commit(&client, &mut store, &backfill));
    assert_eq!(
        document(&store, "doc-a"),
        Some(HostedDocumentState {
            path: "a.md".to_owned(),
            status: HostedDocumentStatus::Backfilling,
            backfill_cursor: 0
        })
    );

    sync(&client, &mut store);
    let main = pass(&client, &mut store, &NoFaults).unwrap();
    let cursor = replica(&store).main_cursor;
    client
        .transport()
        .create("owner", 4, "doc-a", "a.md", "late");
    client.transport().share("doc-c", "c.md");
    pass(&client, &mut store, &NoFaults).unwrap();
    let mut stale = main.pending_cursor.clone().unwrap();
    stale.main_cursor = stale.main_cursor.map(|cursor| cursor + 10);
    assert!(!commit(
        &client,
        &mut store,
        &HostedPassOutcome {
            pending_cursor: Some(stale),
            ..main
        }
    ));
    assert_eq!(replica(&store).main_cursor, cursor);
}

type Finished = (
    (BTreeMap<String, String>, BTreeMap<String, i64>),
    Vec<(String, i64)>,
);

/// Sync two hosted documents to the end after one interruption of the first
/// backfill: a pass that fails at `faults`, a commit that crashes, or a
/// caller that stops before materializing and restarts.
fn finish_after(
    faults: Option<&dyn dohc_engine_storage::FaultInjector>,
    interrupt_commit: bool,
    restart: bool,
) -> Finished {
    let (_scratch, path, mut store) = hosted_store();
    let client = RelaySyncClient::new(hosted_feed());
    client.transport().share("doc-b", "b.md");
    pass(&client, &mut store, &NoFaults).unwrap();
    if let Some(faults) = faults {
        assert!(pass(&client, &mut store, faults).is_err());
    }
    let applied = pass(&client, &mut store, &NoFaults).unwrap();
    assert_eq!(applied.changed_paths.len(), 1);
    if interrupt_commit {
        let pending = applied.pending_cursor.clone().unwrap();
        let crash = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
        assert_eq!(
            client
                .commit_hosted_cursor(
                    &mut store,
                    "ws",
                    &pending,
                    &ReleasedTails::uncached(),
                    crash.as_ref(),
                )
                .unwrap(),
            TxnOutcome::Crashed { committed: false }
        );
    }
    if restart {
        drop(store);
        store = EngineStore::open(&path, 3_000).unwrap();
        let again = pass(&client, &mut store, &NoFaults).unwrap();
        assert_eq!(again.changed_paths, applied.changed_paths);
        assert_eq!(again.applied, 0);
    }
    sync(&client, &mut store);
    (content(&store), coordinates(&store))
}

#[test]
fn interrupted_hosted_passes_resume_to_the_same_content_once() {
    let clean = finish_after(None, false, false);
    assert_eq!(clean.0.0.len(), 2);
    let hydration = ScriptedFaults::crash_at(FaultPoint::SyncBeforeBlobHydrateCommit);
    let application = ScriptedFaults::crash_at(FaultPoint::SyncBeforeApplyCommit);
    for (name, resumed) in [
        (
            "hydration",
            finish_after(Some(hydration.as_ref()), false, false),
        ),
        (
            "application",
            finish_after(Some(application.as_ref()), false, false),
        ),
        ("materialization", finish_after(None, false, true)),
        ("cursor commit", finish_after(None, true, true)),
    ] {
        assert_eq!(resumed, clean, "{name}");
        assert!(resumed.0.1.values().all(|count| *count == 1), "{name}");
    }
}

fn journal_live_update(store: &mut EngineStore, object_id: &str, update: &[u8]) -> (String, i64) {
    journal_live_lineage(store, object_id, &"0".repeat(64), update)
}

fn journal_live_lineage(
    store: &mut EngineStore,
    object_id: &str,
    lineage: &str,
    update: &[u8],
) -> (String, i64) {
    let key = dohc_engine_collab::DocKey::new("ws", "main", object_id).unwrap();
    let path = format!("{object_id}.md");
    let outcome = store
        .write_with(&NoFaults, |tx| {
            let sha =
                dohc_engine_storage::put_binary_blob(tx, update).map_err(SyncError::Storage)?;
            let payload = ydoc_update_payload(
                &key,
                &path,
                dohc_engine_collab::ContentKind::Richdoc,
                &sha,
                lineage,
                None,
                None,
                false,
            );
            crate::journal::journal_live_update_in_tx(tx, "ws", &payload, 3_000)
        })
        .unwrap();
    let TxnOutcome::Committed(coordinate) = outcome else {
        panic!("journal must commit")
    };
    coordinate
}

fn recorded_refusals(store: &EngineStore) -> Vec<(String, i64, String, String)> {
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT origin_id,origin_seq,op_kind,reason_message FROM replication_pending_refusals \
                 WHERE workspace_id='ws' ORDER BY origin_seq",
            )?;
            let rows = statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, rusqlite::Error>(rows)
        })
        .unwrap()
}

struct RollBackAfterPush<'a> {
    feed: &'a HostedFeed,
    pushes: usize,
    armed: AtomicBool,
}

impl dohc_engine_storage::FaultInjector for RollBackAfterPush<'_> {
    fn poll(&self, point: FaultPoint) -> dohc_engine_storage::FaultAction {
        if point == FaultPoint::StorageBeforePersist
            && self.feed.pushes.lock().unwrap().len() > self.pushes
            && self.armed.swap(false, Ordering::SeqCst)
        {
            dohc_engine_storage::FaultAction::Crash
        } else {
            dohc_engine_storage::FaultAction::Continue
        }
    }
}

#[test]
fn a_refused_hosted_write_keeps_its_coordinate_and_a_crashed_push_retries_to_the_same_decisions() {
    let pushed_seqs = |store: &EngineStore| {
        ["doc-a", "doc-b"].map(|object_id| read_pushed_seq(store, "ws", &line(object_id)).unwrap())
    };
    let (_scratch, _path, mut store) = hosted_store();
    host_document(&mut store, "doc-a");
    host_document(&mut store, "doc-b");
    for (object_id, update) in [
        ("doc-a", b"a one".as_slice()),
        ("doc-b", b"b one"),
        ("doc-a", b"a two"),
    ] {
        journal_live_update(&mut store, object_id, update);
    }
    let client = RelaySyncClient::new(HostedFeed::new());
    client
        .transport()
        .refusing
        .lock()
        .unwrap()
        .insert("doc-b".to_owned());
    let push = |store: &mut EngineStore, faults: &dyn dohc_engine_storage::FaultInjector| {
        client
            .push_workspace(store, "ws", faults, &NoLiveLeases, 3_000, 1_000_000)
            .unwrap()
    };

    let crash = ScriptedFaults::crash_at(FaultPoint::SyncAfterPushBeforeCursorPersist);
    assert!(matches!(
        push(&mut store, crash.as_ref()),
        SyncPassOutcome::CrashedAfterRemoteCommit
    ));
    assert_eq!(pushed_seqs(&store), [-1, -1]);
    assert!(
        recorded_refusals(&store).is_empty(),
        "a refusal commits with its push cursor or not at all"
    );

    let rollback = RollBackAfterPush {
        feed: client.transport(),
        pushes: client.transport().pushes.lock().unwrap().len(),
        armed: AtomicBool::new(true),
    };
    assert!(matches!(
        push(&mut store, &rollback),
        SyncPassOutcome::CrashedAfterRemoteCommit
    ));
    assert!(!rollback.armed.load(Ordering::SeqCst), "the fault fired");
    assert_eq!(pushed_seqs(&store), [-1, -1]);
    assert!(recorded_refusals(&store).is_empty());

    let refusal = HostedPushRefusal {
        origin_id: line("doc-b"),
        origin_seq: 0,
        op_kind: "ydoc.update".to_owned(),
        reason: "outside-hosted-documents".to_owned(),
    };
    let expected = vec![(
        line("doc-b"),
        0,
        "ydoc.update".to_owned(),
        "the relay refused this hosted write: outside-hosted-documents".to_owned(),
    )];
    for reported in [
        vec![crate::hosted::push_refusal("ws", &refusal)],
        Vec::new(),
    ] {
        let outcome = push(&mut store, &NoFaults);
        let SyncPassOutcome::Complete {
            refused, refusals, ..
        } = outcome
        else {
            panic!("the retried push completes: {outcome:?}")
        };
        assert_eq!(refused, reported.len());
        assert_eq!(refusals, reported);
        assert_eq!(pushed_seqs(&store), [1, 0]);
        assert_eq!(recorded_refusals(&store), expected);
    }
    let relay_rows = |client: &RelaySyncClient<HostedFeed>| {
        let mut rows = client
            .transport()
            .log
            .lock()
            .unwrap()
            .iter()
            .map(|row| (row.origin_id.clone(), row.origin_seq, row.op_kind.clone()))
            .collect::<Vec<_>>();
        rows.sort();
        rows
    };
    let mut written = vec![
        (line("doc-a"), 0, "ydoc.update".to_owned()),
        (line("doc-a"), 1, "ydoc.update".to_owned()),
        (line("doc-b"), 0, "relay.refused".to_owned()),
    ];
    written.sort();
    assert_eq!(relay_rows(&client), written);

    journal_live_update(&mut store, "doc-a", b"a three");
    assert!(matches!(
        push(&mut store, &NoFaults),
        SyncPassOutcome::Complete {
            pushed: 1,
            refused: 0,
            ..
        }
    ));
    assert_eq!(pushed_seqs(&store), [2, 0]);
    assert_eq!(relay_rows(&client).len(), 4);
    assert_eq!(recorded_refusals(&store), expected);
}

fn text_sha(text: &str) -> String {
    dohc_engine_storage::hex_sha256(text.as_bytes())
}

fn departing_b() -> (
    ScratchDir,
    std::path::PathBuf,
    EngineStore,
    RelaySyncClient<HostedFeed>,
) {
    departing_b_at("a.md")
}

fn departing_b_at(
    at: &str,
) -> (
    ScratchDir,
    std::path::PathBuf,
    EngineStore,
    RelaySyncClient<HostedFeed>,
) {
    let (scratch, path, mut store) = hosted_store();
    let client = RelaySyncClient::new(HostedFeed::new());
    let feed = client.transport();
    feed.append(envelope("owner", 0, "workspace.init", json!({})));
    feed.create("owner", 1, "doc-b", at, "hosted b");
    feed.share("doc-b", at);
    sync(&client, &mut store);
    assert_eq!(
        content(&store).0,
        BTreeMap::from([("doc-b".to_owned(), "hosted b".to_owned())])
    );
    (scratch, path, store, client)
}

fn heads(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
    entries
        .iter()
        .map(|(object_id, text)| ((*object_id).to_owned(), (*text).to_owned()))
        .collect()
}

fn accept_live_update(
    store: &mut EngineStore,
    object_id: &str,
    lineage: &str,
    bytes: &[u8],
) -> String {
    let update = dohc_engine_storage::hex_sha256(bytes);
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, bytes).map_err(SyncError::Storage)?;
            tx.execute_batch(&format!(
                "INSERT INTO live_device_application_bindings VALUES \
                   ('relay','ws','main','{object_id}','{lineage}','a.md','[]',0,'host',1,'instance', \
                    'connection',1,NULL); \
                 INSERT INTO live_device_update_applications (relay_database_namespace,workspace_id, \
                   delivery_id,main_version_id,object_id,lineage_claim_id,current_path, \
                   selector_paths_json,restore_fence_generation,update_digest,update_byte_length, \
                   journal_cursor,accepting_host_epoch,principal_kind,principal_id,received_at_ms, \
                   first_seen_count,local_ydoc_sequence,applied_host_id,applied_host_epoch, \
                   applied_instance_id,applied_connection_id) VALUES \
                   ('relay','ws','delivery','main','{object_id}','{lineage}','a.md','[]',0,'{update}', \
                    {length},7,1,'owner','owner',0,0,1,'host',1,'instance','connection'); \
                 INSERT INTO live_device_application_first_seen VALUES \
                   ('relay','ws','delivery',0,1,0,1);",
                length = bytes.len()
            ))
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    update
}

fn baseless_ydoc_delta(feed: &HostedFeed, object_id: &str, path: &str) -> String {
    let ydoc = dohc_engine_collab::Ydoc::wire();
    ydoc.plaintext_insert(0, "waits for a base");
    let update = ydoc.encode_full_state();
    let sha = dohc_engine_storage::hex_sha256(&update);
    feed.blobs.lock().unwrap().insert(sha.clone(), update);
    feed.append(envelope(
        "peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": object_id,
            "path": path,
            "contentKind": "plaintext",
            "updateBlobSha256": sha,
            "lineageClaimId": "1".repeat(64),
            "isBaseState": false
        }),
    ));
    sha
}

fn pending_outbox(store: &mut EngineStore, object_id: &str) {
    store
        .write_with(&NoFaults, |tx| {
            let base = dohc_engine_storage::put_binary_blob(tx, b"outbox base")
                .map_err(SyncError::Storage)?;
            tx.execute(
                "INSERT INTO owner_ydoc_outboxes (outbox_id,workspace_id,main_version_id,object_id, \
                   lineage_claim_id,current_path,selector_paths_json,restore_fence_generation, \
                   base_update_digest,base_blob_digest,base_byte_length,state,pending_bytes, \
                   oldest_entry_at_ms,next_sequence,created_at_ms) \
                 VALUES ('outbox','ws','main',?1,'lineage','a.md','[]',0,?2,?2,11,'active',5,1,2,0)",
                params![object_id, base],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
}

/// A departed document with a deferred update would wait for rows the feed
/// no longer serves. It parks with the update, which its return skips as
/// redelivered, so the update and its bytes stay queued: dropping them would
/// lose the edit. Work the relay served that was never journaled is
/// released, and the return fetches it again. Parking still waits for the
/// host's own undelivered outbox bytes.
#[test]
fn parking_keeps_journaled_deferred_updates_and_waits_for_accepted_work() {
    let (_scratch, _path, mut store, client) = departing_b();
    let feed = client.transport();
    let update = baseless_ydoc_delta(feed, "doc-b", "a.md");
    sync(&client, &mut store);
    let deferred = "SELECT COUNT(*) FROM ydoc_deferred_updates WHERE object_id='doc-b'";
    assert_eq!(count(&store, deferred), 1);
    pending_outbox(&mut store, "doc-b");
    let identity = read_sync_identity(&store, "ws").unwrap().unwrap();
    let unjournaled = document_op(9, 99, "doc-b");
    crate::deferred::retain(
        &mut store,
        &identity,
        Some("relay"),
        &[&unjournaled],
        &NoFaults,
    )
    .unwrap();
    assert_eq!(retained(&store), 1);

    feed.unshare("doc-b");
    sync_parking(&client, &mut store);
    assert_eq!(
        content(&store).0,
        heads(&[("doc-b", "hosted b")]),
        "its outbox bytes hold it"
    );
    assert!(!hosted_document_parkable(&store, "ws", "doc-b").unwrap());
    assert_eq!(departed_hosted_object_ids(&store, "ws").unwrap(), ["doc-b"]);
    assert_eq!(count(&store, deferred), 1);

    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE owner_ydoc_outboxes SET pending_bytes=0,oldest_entry_at_ms=NULL",
                [],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    sync_parking(&client, &mut store);
    assert!(is_parked(&store, "doc-b"));
    assert_eq!(count(&store, deferred), 1);
    assert!(has_blob(&store, &update));
    assert_eq!(retained(&store), 0, "work never journaled is released");
    assert!(departed_hosted_object_ids(&store, "ws").unwrap().is_empty());

    let journal = coordinates(&store);
    feed.share("doc-b", "a.md");
    sync(&client, &mut store);
    assert!(ready(&store, "doc-b"));
    assert_eq!(content(&store).0, heads(&[("doc-b", "hosted b")]));
    assert_eq!(
        count(&store, deferred),
        1,
        "the update still waits for its base"
    );
    assert_eq!(coordinates(&store), journal, "nothing applied twice");
}

#[test]
fn parking_is_all_or_nothing_and_idempotent() {
    let (_scratch, path, mut store, client) = departing_b();
    client.transport().unshare("doc-b");
    sync(&client, &mut store);
    let before = (
        content(&store),
        coordinates(&store),
        holding(&store, "doc-b"),
    );
    assert!(!before.2.is_empty());

    let crash = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
    assert_eq!(
        park_hosted_document(&mut store, "ws", "doc-b", "main", crash.as_ref()).unwrap(),
        TxnOutcome::Crashed { committed: false }
    );
    drop(store);
    let mut store = EngineStore::open(&path, 3_000).unwrap();
    assert_eq!(
        (
            content(&store),
            coordinates(&store),
            holding(&store, "doc-b")
        ),
        before
    );
    assert!(retired_hosted_files(&store, "ws").unwrap().is_empty());

    assert_eq!(
        park_hosted_document(&mut store, "ws", "doc-b", "main", &NoFaults).unwrap(),
        TxnOutcome::Committed(true)
    );
    assert!(is_parked(&store, "doc-b"));
    assert_eq!(coordinates(&store), before.1, "its journal stays");
    assert_eq!(
        retired_hosted_files(&store, "ws").unwrap(),
        [RetiredFile {
            path: "a.md".to_owned(),
            sha256: text_sha("hosted b")
        }],
        "its file is recorded as its head parks"
    );
    assert_eq!(
        park_hosted_document(&mut store, "ws", "doc-b", "main", &NoFaults).unwrap(),
        TxnOutcome::Committed(false),
        "nothing is left to park"
    );
    assert!(park(&mut store), "its file's path comes free");
    assert!(!park(&mut store));
}

/// Retiring a document must not delete a conflict another hosted document
/// still needs. `doc-b`'s rename leaves a conflict against `doc-a` at
/// `b.md`. A parked document keeps its conflicts, with the bytes of both
/// sides, after both documents park.
#[test]
fn parking_keeps_a_conflict_and_the_bytes_of_its_sides() {
    let (_scratch, _path, mut store) = hosted_store();
    let client = RelaySyncClient::new(HostedFeed::new());
    let feed = client.transport();
    feed.append(envelope("owner", 0, "workspace.init", json!({})));
    feed.create("owner", 1, "doc-a", "b.md", "hosted a");
    feed.create("peer", 0, "doc-b", "x.md", "hosted b");
    feed.share("doc-a", "b.md");
    feed.share("doc-b", "x.md");
    sync(&client, &mut store);
    feed.rename(
        "peer",
        1,
        "doc-b",
        "x.md",
        "b.md",
        "hosted b",
        "moment-peer-0",
    );
    sync(&client, &mut store);
    let conflict = "SELECT COUNT(*) FROM conflicts WHERE current_object_id='doc-a' \
                    AND incoming_object_id='doc-b'";
    assert_eq!(count(&store, conflict), 1);

    feed.unshare("doc-a");
    sync_parking(&client, &mut store);
    assert!(is_parked(&store, "doc-a"));
    assert!(document(&store, "doc-b").is_some());
    assert_eq!(count(&store, conflict), 1, "doc-b still has it to resolve");
    assert!(has_blob(&store, &text_sha("hosted a")));
    assert!(has_blob(&store, &text_sha("hosted b")));

    feed.unshare("doc-b");
    sync_parking(&client, &mut store);
    assert!(is_parked(&store, "doc-b"));
    assert_eq!(count(&store, conflict), 1);
    assert!(has_blob(&store, &text_sha("hosted a")));
    assert!(has_blob(&store, &text_sha("hosted b")));
}

type Pairs = Vec<(String, String)>;

fn paths(store: &EngineStore) -> (Pairs, Pairs) {
    store
        .read_with(|conn| {
            let pairs = |sql: &str| -> rusqlite::Result<Pairs> {
                conn.prepare(sql)?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect()
            };
            Ok::<_, rusqlite::Error>((
                pairs("SELECT object_id,path FROM snapshots ORDER BY object_id")?,
                pairs("SELECT path,object_id FROM path_aliases ORDER BY path")?,
            ))
        })
        .unwrap()
}

fn hold(store: &EngineStore, object_id: &str) -> Option<HostedHold> {
    match document(store, object_id).unwrap().status {
        HostedDocumentStatus::Held(hold) => Some(hold),
        HostedDocumentStatus::Backfilling | HostedDocumentStatus::Ready => None,
    }
}

#[test]
fn a_trade_of_spellings_stopped_at_any_apply_resumes_after_a_restart() {
    let mut crashes = 0;
    for nth in 0.. {
        let (_scratch, path, mut store) = hosted_store();
        let client = RelaySyncClient::new(HostedFeed::new());
        let feed = client.transport();
        feed.append(envelope("owner", 0, "workspace.init", json!({})));
        feed.create("owner", 1, "doc-a", "a.md", "hosted a");
        feed.create("owner", 2, "doc-b", "b.md", "hosted b");
        feed.share("doc-a", "a.md");
        feed.share("doc-b", "b.md");
        sync(&client, &mut store);
        feed.rename(
            "owner",
            3,
            "doc-a",
            "a.md",
            "B.md",
            "hosted a",
            "moment-owner-1",
        );
        feed.rename(
            "owner",
            4,
            "doc-b",
            "b.md",
            "A.md",
            "hosted b",
            "moment-owner-2",
        );
        feed.share("doc-a", "B.md");
        feed.share("doc-b", "A.md");

        let crash = super::ordinary_pull_progress::CrashAt {
            point: FaultPoint::SyncBeforeApplyCommit,
            nth,
            seen: AtomicUsize::new(0),
        };
        let crashed = trade(&client, &mut store, &crash);
        if crashed {
            crashes += 1;
            drop(store);
            store = EngineStore::open(&path, 3_000).unwrap();
            assert_eq!(ready_on_one_file(&store), Pairs::new(), "{nth}");
            assert!(!trade(&client, &mut store, &NoFaults), "{nth}");
        }
        assert!(ready(&store, "doc-a"), "{nth}");
        assert!(ready(&store, "doc-b"), "{nth}");
        let pair = |left: &str, right: &str| (left.to_owned(), right.to_owned());
        assert_eq!(
            paths(&store).0,
            vec![pair("doc-a", "B.md"), pair("doc-b", "A.md")],
            "{nth}"
        );
        let (texts, applied) = content(&store);
        assert_eq!(
            texts,
            heads(&[("doc-a", "hosted a"), ("doc-b", "hosted b")]),
            "{nth}"
        );
        assert!(applied.values().all(|count| *count == 1), "{nth}");
        assert_eq!(count(&store, "SELECT COUNT(*) FROM conflicts"), 0);
        assert_eq!(retained(&store), 0);
        if !crashed {
            break;
        }
    }
    assert!(
        crashes >= 2,
        "the trade stopped at each of its renames: {crashes}"
    );
}

/// Pass and commit as two [`sync`]s do, which a trade of spellings takes,
/// checking after each commit that no document is ready at a spelling of
/// another's head. Answers whether a pass crashed at `faults`.
fn trade(
    client: &RelaySyncClient<HostedFeed>,
    store: &mut EngineStore,
    faults: &dyn dohc_engine_storage::FaultInjector,
) -> bool {
    for _ in 0..2 {
        for _ in 0..64 {
            let Ok(outcome) = pass(client, store, faults) else {
                return true;
            };
            commit(client, store, &outcome);
            assert_eq!(ready_on_one_file(store), Pairs::new());
            if !outcome.has_more {
                break;
            }
        }
    }
    false
}

/// Each pair of documents whose heads are spellings of one path while either
/// is ready. On a disk that ignores case, the ready one writes the other's
/// file.
fn ready_on_one_file(store: &EngineStore) -> Pairs {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT a.object_id,b.object_id FROM snapshots a JOIN snapshots b \
                   ON b.workspace_id=a.workspace_id AND b.version_id=a.version_id \
                  AND a.object_id<b.object_id AND lower(a.path)=lower(b.path) \
                 WHERE EXISTS(SELECT 1 FROM hosted_documents d \
                   WHERE d.workspace_id=a.workspace_id AND d.state='ready' \
                     AND d.object_id IN (a.object_id,b.object_id)) \
                 ORDER BY a.object_id,b.object_id",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Pairs>>()
        })
        .unwrap()
}

#[test]
fn a_return_interrupted_at_its_unparking_finishes_once_after_a_restart() {
    for unparked in [false, true] {
        let (_scratch, path, mut store, client) = departing_b();
        let feed = client.transport();
        feed.unshare("doc-b");
        sync_parking(&client, &mut store);
        let parked_heads = "SELECT COUNT(*) FROM hosted_parked_snapshots";
        let journal = coordinates(&store);
        feed.share("doc-b", "a.md");
        assert_eq!(
            pass(&client, &mut store, &NoFaults).unwrap().pending_cursor,
            None
        );
        if unparked {
            let back = pass(&client, &mut store, &NoFaults).unwrap();
            assert!(
                back.changed_paths
                    .iter()
                    .any(|change| change.path == "a.md")
            );
            assert_eq!(count(&store, parked_heads), 0);
        } else {
            let crash = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
            assert!(pass(&client, &mut store, crash.as_ref()).is_err());
            assert_eq!(count(&store, parked_heads), 1, "{unparked}");
        }
        drop(store);
        let mut store = EngineStore::open(&path, 3_000).unwrap();
        let again = pass(&client, &mut store, &NoFaults).unwrap();
        assert!(
            again
                .changed_paths
                .iter()
                .any(|change| change.path == "a.md"),
            "{unparked}: its file is named again"
        );
        assert!(commit(&client, &mut store, &again));
        sync(&client, &mut store);
        assert!(ready(&store, "doc-b"), "{unparked}");
        assert_eq!(content(&store).0, heads(&[("doc-b", "hosted b")]));
        assert_eq!(coordinates(&store), journal, "{unparked}");
        assert_eq!(count(&store, parked_heads), 0);
    }
}

#[test]
fn a_write_for_a_parked_document_is_refused() {
    let (_scratch, _path, mut store, client) = departing_b();
    client.transport().unshare("doc-b");
    sync_parking(&client, &mut store);
    assert!(is_parked(&store, "doc-b"));
    let before = last_outbound_seq(&store);
    for (kind, payload) in [
        ("ydoc.update", json!({"objectId": "doc-b"})),
        ("moment.append", json!({"objectId": "doc-b"})),
        ("live.audit.application", json!({"objectId": "doc-b"})),
    ] {
        let refused = store.write_with(&NoFaults, |tx| {
            journal_local_op_in_tx(tx, "ws", kind, &payload, 3_000)
        });
        assert!(
            matches!(
                refused,
                Err(SyncError::InvalidInput {
                    reason: dohc_engine_domain::HOSTED_REPLICA_WRITE_REFUSED
                })
            ),
            "{kind}: {refused:?}"
        );
    }
    assert_eq!(last_outbound_seq(&store), before);
}

fn peer_update(
    feed: &HostedFeed,
    kind: &str,
    seq: i64,
    object_id: &str,
    path: &str,
    update: Vec<u8>,
    lineage: &str,
) {
    let sha = dohc_engine_storage::hex_sha256(&update);
    let base = sha == lineage;
    feed.blobs.lock().unwrap().insert(sha.clone(), update);
    feed.append(envelope(
        "peer",
        seq,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": object_id,
            "path": path,
            "contentKind": kind,
            "updateBlobSha256": sha,
            "lineageClaimId": lineage,
            "isBaseState": base
        }),
    ));
}

fn queued_b(store: &EngineStore) -> String {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT json_group_array(json_array(origin_id,origin_seq,ingress_kind, \
                   relay_namespace)) FROM (SELECT * FROM ydoc_deferred_updates \
                   WHERE object_id='doc-b' ORDER BY origin_id,origin_seq)",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

/// Parking: the reply to the host's push of `doc-b`'s row is lost after the
/// relay recorded it. `doc-b` cannot park while its row looks unpushed; the
/// next push is acknowledged, `doc-b` parks, and its return skips the row as
/// its own.
#[test]
fn a_lost_push_reply_holds_parking_until_the_retry_is_acknowledged() {
    let (_scratch, _path, mut store, client) = departing_b();
    let feed = client.transport();
    assert_eq!(
        journal_live_update(&mut store, "doc-b", b"live b"),
        (line("doc-b"), 0)
    );
    let push = |store: &mut EngineStore| {
        client.push_workspace(store, "ws", &NoFaults, &NoLiveLeases, 3_000, 1_000_000)
    };
    feed.lose_push_reply.store(true, Ordering::SeqCst);
    assert!(push(&mut store).is_err());
    assert_eq!(read_pushed_seq(&store, "ws", &line("doc-b")).unwrap(), -1);

    feed.unshare("doc-b");
    sync_parking(&client, &mut store);
    assert!(!hosted_document_parkable(&store, "ws", "doc-b").unwrap());
    assert_eq!(departed_hosted_object_ids(&store, "ws").unwrap(), ["doc-b"]);

    push(&mut store).unwrap();
    assert_eq!(read_pushed_seq(&store, "ws", &line("doc-b")).unwrap(), 0);
    sync_parking(&client, &mut store);
    assert!(is_parked(&store, "doc-b"));
    let journal = coordinates(&store);

    feed.share("doc-b", "a.md");
    sync_parking(&client, &mut store);
    assert!(ready(&store, "doc-b"));
    assert_eq!(coordinates(&store), journal, "its own row skips");
    assert_eq!(content(&store).0, heads(&[("doc-b", "hosted b")]));
}

fn total_changes(store: &EngineStore) -> u64 {
    store
        .read_with(|conn| Ok::<_, SyncError>(conn.total_changes()))
        .unwrap()
}

fn confirm(client: &RelaySyncClient<HostedFeed>, store: &EngineStore) -> Result<(), RelayError> {
    let before = (
        client.transport().pushes.lock().unwrap().len(),
        total_changes(store),
    );
    let confirmed = client.confirm_hosted_origin(store, "ws");
    let pushes = client.transport().pushes.lock().unwrap();
    let probes = &pushes[before.0..];
    assert_eq!(probes[0].origin_id, HOST, "the origin first");
    assert!(
        probes
            .iter()
            .all(|probe| probe.after_seq == -1 && probe.ops.is_empty()),
        "only empty pushes to the hosted log"
    );
    assert_eq!(total_changes(store), before.1, "the probe writes nothing");
    confirmed
}

#[test]
fn the_origin_probe_refuses_a_relay_past_what_the_replica_numbered() {
    let (_scratch, _path, store) = hosted_store();
    let client = RelaySyncClient::new(HostedFeed::new());
    client.transport().append(envelope(
        HOST,
        0,
        "ydoc.update",
        json!({"objectId": "doc-a"}),
    ));
    assert!(matches!(
        confirm(&client, &store),
        Err(RelayError::OriginDiverged)
    ));
}

/// Copy the store's files, as an operator restoring an older volume would
/// have kept them.
fn copy_store(from: &std::path::Path, to: &std::path::Path) {
    for suffix in ["", "-wal", "-shm"] {
        let source = std::path::PathBuf::from(format!("{}{suffix}", from.display()));
        let target = std::path::PathBuf::from(format!("{}{suffix}", to.display()));
        if source.exists() {
            std::fs::copy(&source, &target).unwrap();
        } else if target.exists() {
            std::fs::remove_file(&target).unwrap();
        }
    }
}

/// A store is restored from a copy older than its last push. The relay holds
/// rows on the note's line past what the store numbered there, so attaching
/// refuses, and a pull refuses them instead of hiding the loss from a push.
#[test]
fn a_restored_store_diverges_on_a_note_line_it_lost() {
    let (_scratch, path, store, client) = departing_b_at("doc-b.md");
    drop(store);
    let copy = ScratchDir::new().unwrap();
    let saved = copy.path().join("engine.db");
    copy_store(&path, &saved);

    let mut store = EngineStore::open(&path, 2_000).unwrap();
    journal_live_update(&mut store, "doc-b", b"lost one");
    journal_live_update(&mut store, "doc-b", b"lost two");
    client
        .push_workspace(&mut store, "ws", &NoFaults, &NoLiveLeases, 3_000, 1_000_000)
        .unwrap();
    sync(&client, &mut store);
    confirm(&client, &store).unwrap();
    drop(store);

    copy_store(&saved, &path);
    let mut store = EngineStore::open(&path, 4_000).unwrap();
    assert_eq!(last_outbound_seq(&store), -1);
    assert!(matches!(
        confirm(&client, &store),
        Err(RelayError::OriginDiverged)
    ));
    assert!(matches!(
        pass(&client, &mut store, &NoFaults),
        Err(RelayError::OriginDiverged)
    ));
    assert_eq!(
        crate::relay::local_max_origin_seq(&store, "ws", &line("doc-b")).unwrap(),
        -1,
        "the pull imports none of the lost rows"
    );
}

/// [`ready_bound_b`] for a richdoc `doc-b` at `base`, whose session admitted
/// `echo`, a later edit of its lineage the replica has not pulled.
#[allow(clippy::type_complexity)]
fn ready_bound_richdoc_b() -> (
    ScratchDir,
    std::path::PathBuf,
    EngineStore,
    RelaySyncClient<HostedFeed>,
    Vec<u8>,
    Vec<u8>,
    String,
) {
    let (scratch, path, mut store) = hosted_store();
    let client = RelaySyncClient::new(HostedFeed::new());
    let feed = client.transport();
    feed.append(envelope("owner", 0, "workspace.init", json!({})));
    let ydoc = dohc_engine_collab::Ydoc::wire();
    ydoc.richdoc_append_paragraph("hosted b");
    let base = ydoc.encode_full_state();
    let lineage = dohc_engine_storage::hex_sha256(&base);
    peer_update(feed, "richdoc", 0, "doc-b", "a.md", base.clone(), &lineage);
    feed.share("doc-b", "a.md");
    sync(&client, &mut store);
    assert!(ready(&store, "doc-b"));
    let echo = ydoc.richdoc_append_paragraph("accepted");
    accept_live_update(&mut store, "doc-b", &lineage, &echo);
    (scratch, path, store, client, base, echo, lineage)
}

struct LiveSession(&'static str);

impl LeaseProbe for LiveSession {
    fn is_live(&self, key: &dohc_engine_collab::DocKey) -> bool {
        key.object_id == self.0
    }
}

mod device_update;
