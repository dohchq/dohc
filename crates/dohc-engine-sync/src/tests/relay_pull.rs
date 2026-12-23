use super::*;

fn open_document_pull_fixture(later: i64, live: bool) -> (i64, i64, u128) {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1000, &NoFaults)
        .unwrap();
    let key = dohc_engine_collab::DocKey::new("ws", "main", "shared").unwrap();
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, "before");
    let sha = engine.put_binary_blob(&doc.encode_full_state()).unwrap();
    let base = envelope(
        "peer",
        0,
        "ydoc.update",
        json!({"versionId":"main", "objectId":"shared", "path":"shared.md", "contentKind":"plaintext", "updateBlobSha256":sha, "lineageClaimId":sha, "isBaseState":true}),
    );
    apply_ydoc_envelope(
        &mut engine,
        &mut Default::default(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .unwrap();
    let leases = dohc_engine_collab::LeaseRegistry::new();
    let _held = live.then(|| leases.acquire(&key).unwrap());
    if let Some(held) = &_held {
        held.bind_claim(base.payload["lineageClaimId"].as_str())
            .unwrap();
    }
    let bytes = doc.plaintext_insert(6, " settled");
    let delta_sha = engine.put_binary_blob(&bytes).unwrap();
    let mut delta = base.clone();
    delta.origin_seq = 1;
    delta.payload["updateBlobSha256"] = json!(delta_sha);
    delta.payload["isBaseState"] = json!(false);
    let text = "before settled";
    let text_sha = dohc_engine_storage::hex_sha256(text.as_bytes());
    let moment = |seq, object: String, path: String| {
        envelope(
            "peer",
            seq,
            "moment.append",
            json!({
                "momentId":if seq == 2 { format!("moment-ydoc-{}", "c".repeat(64)) } else { format!("settled-{seq}") }, "versionId":"main", "objectId":object, "objectCreatedAtMs":1,
                "path":path, "recordedAtMs":2000, "operation":"write", "payloadBeforeBlobSha256":null, "payloadBeforePath":null,
                "payloadAfterBlobSha256":text_sha, "payloadAfterPath":path, "payloadAfterContentKind":"text",
                "metadata":{"origin":"sync"}, "beforePresent":"absent"
            }),
        )
    };
    let mut ops = vec![delta, moment(2, "shared".into(), "shared.md".into())];
    ops.extend((0..later).map(|i| moment(i + 3, format!("other-{i}"), format!("other-{i}.md"))));
    let mut cursor = 0;
    let total = ops.len();
    let pages = ops
        .chunks(500)
        .map(|chunk| {
            let start = cursor;
            cursor += chunk.len() as i64;
            (
                start,
                PullResponse {
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: chunk.to_vec(),
                    next_cursor: cursor,
                    has_more: cursor < total as i64,
                },
            )
        })
        .collect::<Vec<_>>();
    let mut relay = PagedRelay::new(pages);
    relay.blobs.insert(text_sha, text.as_bytes().to_vec());
    let client = RelaySyncClient::new(relay);
    let start = std::time::Instant::now();
    let mut cache = Default::default();
    loop {
        let result = client
            .pull_chat_workspace(&mut engine, &mut cache, "ws", &NoFaults, &leases, 2100)
            .unwrap();
        let SyncPassOutcome::Complete {
            has_more,
            pending_cursor: Some(cursor),
            ..
        } = result
        else {
            panic!("{result:?}");
        };
        client
            .commit_pull_cursor(&mut engine, "ws", &cursor, &NoFaults, &leases, 2100)
            .unwrap();
        if !has_more {
            break;
        }
    }
    let micros = start.elapsed().as_micros();
    let deferred = engine
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM relay_deferred_ops", [], |r| {
                r.get::<_, i64>(0)
            })
        })
        .unwrap();
    let others = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM snapshots WHERE object_id LIKE 'other-%'",
                [],
                |r| r.get::<_, i64>(0),
            )
        })
        .unwrap();
    if deferred == 0 {
        assert_eq!(
            read_replication_acked_seq(&engine, "ws", "peer").unwrap(),
            later + 2
        );
    }
    (others, deferred, micros)
}

#[test]
#[ignore = "manual before/after pull measurement"]
fn open_document_pull_measurement() {
    for live in [true, false] {
        for sample in 0..std::env::var("OPENHOLD_SAMPLES")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(5)
        {
            let (others, deferred, micros) = open_document_pull_fixture(1000, live);
            println!(
                "OPENHOLD pull live={live} sample={sample} applied_later={others} deferred={deferred} micros={micros}"
            );
        }
    }
}

#[derive(Default)]
pub(super) struct ClaimRelay {
    relay: FakeRelay,
    pub(super) refusal: Mutex<Option<RelayError>>,
    claims: Mutex<Vec<ClaimRequest>>,
}

impl RelayTransport for ClaimRelay {
    fn claim_workspace(&self, req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
        self.claims.lock().unwrap().push(req);
        match self.refusal.lock().unwrap().clone() {
            Some(error) => Err(error),
            None => Ok(ClaimResponse),
        }
    }
    fn push(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        self.relay.push(req)
    }
    fn pull(&self, req: PullRequest) -> Result<PullResponse, RelayError> {
        self.relay.pull(req)
    }
    fn lookup_log_coordinate(
        &self,
        req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        self.relay.lookup_log_coordinate(req)
    }
    fn probe(&self, req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        self.relay.probe(req)
    }
    fn rotate_epoch(&self, req: EpochRequest) -> Result<EpochResponse, RelayError> {
        self.relay.rotate_epoch(req)
    }
    fn blobs_have(&self, req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        self.relay.blobs_have(req)
    }
    fn upload_blob(&self, req: BlobUploadRequest) -> Result<(), RelayError> {
        self.relay.upload_blob(req)
    }
    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        self.relay.download_blobs(req)
    }
    fn upload_key_envelope(
        &self,
        req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        self.relay.upload_key_envelope(req)
    }
    fn download_key_envelope(
        &self,
        req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        self.relay.download_key_envelope(req)
    }
    fn shared_channel_pull(
        &self,
        req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError> {
        self.relay.shared_channel_pull(req)
    }
    fn share_log_push(&self, req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
        self.relay.share_log_push(req)
    }
    fn share_view_pull(&self, req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
        self.relay.share_view_pull(req)
    }
    fn share_blob(&self, req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
        self.relay.share_blob(req)
    }
    fn share_blob_upload(&self, req: ShareBlobUploadRequest) -> Result<(), RelayError> {
        self.relay.share_blob_upload(req)
    }
    fn share_proposal_submit(
        &self,
        req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError> {
        self.relay.share_proposal_submit(req)
    }
    fn share_collection_write(
        &self,
        req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError> {
        self.relay.share_collection_write(req)
    }
}

#[test]
fn relay_claim_refusal_survives_restart_until_successful_retry() {
    for refusal in [
        RelayError::WorkspaceUnavailable,
        RelayError::EpochSuperseded,
        RelayError::IdentityNotRecognized,
        RelayError::IdentityRequired,
        RelayError::StreamIdentityMismatch,
    ] {
        let (_scratch, path, mut engine) = open_store();
        seed_identity(&mut engine);
        let identity = read_sync_identity(&engine, "ws").unwrap().unwrap();
        let request = ClaimRequest {
            workspace_id: "ws".to_owned(),
            replication_epoch: identity.replication_epoch.clone(),
            stream_identity: identity.stream_identity.clone(),
        };
        let client = RelaySyncClient::new(ClaimRelay::default());
        *client.transport().refusal.lock().unwrap() = Some(refusal.clone());
        assert_eq!(
            client.claim_workspace(&mut engine, request.clone(), Some("account-a"), &NoFaults),
            Err(refusal.clone())
        );
        drop(engine);

        let mut reopened = EngineStore::open(&path, 2_000).unwrap();
        assert_eq!(
            reopened
                .read_with(|conn| conn.query_row(
                    "SELECT claim_account_id FROM sync_identity WHERE workspace_id='ws'",
                    [],
                    |row| row.get::<_, String>(0),
                ))
                .unwrap(),
            "account-a"
        );
        let restarted = RelaySyncClient::new(ClaimRelay::default());
        assert_eq!(
            restarted.push_workspace(&mut reopened, "ws", &NoFaults, &NoLiveLeases, 2_001, 0),
            Err(RelayError::ClaimRefused(Box::new(refusal.clone())))
        );
        assert!(
            restarted
                .transport()
                .relay
                .pushes
                .lock()
                .unwrap()
                .is_empty()
        );
        assert!(restarted.transport().claims.lock().unwrap().is_empty());
        *restarted.transport().refusal.lock().unwrap() = Some(RelayError::Partitioned);
        assert_eq!(
            restarted.claim_workspace(&mut reopened, request.clone(), Some("account-a"), &NoFaults),
            Err(RelayError::Partitioned)
        );
        drop(reopened);
        let mut reopened = EngineStore::open(&path, 2_002).unwrap();
        assert_eq!(
            restarted.push_workspace(&mut reopened, "ws", &NoFaults, &NoLiveLeases, 2_003, 0),
            Err(RelayError::ClaimRefused(Box::new(refusal)))
        );
        *restarted.transport().refusal.lock().unwrap() = None;
        restarted
            .claim_workspace(&mut reopened, request.clone(), Some("account-a"), &NoFaults)
            .unwrap();
        assert_eq!(read_sync_identity(&reopened, "ws").unwrap(), Some(identity));
        assert_eq!(
            reopened
                .read_with(|conn| conn.query_row(
                    "SELECT claim_account_id FROM sync_identity WHERE workspace_id='ws'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                ))
                .unwrap(),
            None
        );
        drop(reopened);
        let mut reopened = EngineStore::open(&path, 2_004).unwrap();
        restarted
            .push_workspace(&mut reopened, "ws", &NoFaults, &NoLiveLeases, 2_005, 0)
            .unwrap();
        assert_eq!(
            *restarted.transport().claims.lock().unwrap(),
            vec![request.clone(), request]
        );
    }
}

#[test]
fn join_identity_adoption_refuses_any_existing_replication_state() {
    let (_scratch, _path, mut engine) = open_store();
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_log \
                 (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                 VALUES ('ws-log','origin-old',0,'workspace.init','{}',1,0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO sync_relay_cursors \
                 (workspace_id,cursor,replication_epoch,stream_identity) \
                 VALUES ('ws-cursor','0','epoch-old','stream-old')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO replication_peers (workspace_id,origin_id,acked_seq) \
                 VALUES ('ws-peer','origin-old',0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                 VALUES ('ws-push','origin-old',0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO shared_channel_cursors (workspace_id,share_id,cursor) \
                 VALUES ('ws-channel-cursor','share-old','0')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO shared_channel_peers \
                 (workspace_id,share_id,origin_id,applied_origin_seq,dense_seq) \
                 VALUES ('ws-channel-peer','share-old','origin-old',0,0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO shared_channel_push_state (workspace_id,share_id,pushed_seq) \
                 VALUES ('ws-channel-push','share-old',0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO share_view_cursors (workspace_id,share_id,cursor) \
                 VALUES ('ws-view-cursor','share-old','0')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_pending_replication \
                 (workspace_id,origin_id,origin_seq,dependency_kind,dependency_id) \
                 VALUES ('ws-chat-pending','origin-old',0,'message-thread','thread-old')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws-ydoc-pending','main')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws-ydoc-pending','object-ydoc-pending',1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_deferred_updates \
                  (workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms) \
                  VALUES ('ws-ydoc-pending','main','object-ydoc-pending','origin-old',0,1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws-conflict-pending','main')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO replication_pending_conflict_bundles \
                 (workspace_id,conflict_id,format_version,pre_effect_moment_order,created_at_ms) \
                 VALUES ('ws-conflict-pending','conflict-pending',1,0,1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws-ydoc-candidate','main')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws-ydoc-candidate','object-ydoc-candidate',1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws-ydoc-recovery','main')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO binary_blobs (sha256,byte_length,bytes) \
                 VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,X'00')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_base_relay_candidates \
                 (workspace_id,version_id,object_id,lineage_claim_id,origin_id,origin_seq) \
                 VALUES ('ws-ydoc-candidate','main','object-ydoc-candidate', \
                         'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', \
                         'origin-old',0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_recovery_decisions ( \
                     workspace_id,origin_id,origin_seq,version_id,object_id,original_path, \
                     incoming_content_kind,incoming_update_blob_sha256, \
                     incoming_lineage_claim_id,incoming_is_base_state,losing_claim_id, \
                     recovered_path,recovery_collision_ordinal,recovery_object_id, \
                     recovery_moment_id,recorded_at_ms \
                 ) VALUES ( \
                     'ws-ydoc-recovery','origin-old',0,'main','object-ydoc-recovery','doc.md', \
                     'plaintext', \
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', \
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1, \
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', \
                     'doc.recovered.md','0','recovery-object','recovery-moment',1 \
                 )",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed non-pristine state");

    for workspace_id in [
        "ws-log",
        "ws-cursor",
        "ws-peer",
        "ws-push",
        "ws-channel-cursor",
        "ws-channel-peer",
        "ws-channel-push",
        "ws-view-cursor",
        "ws-chat-pending",
        "ws-ydoc-pending",
        "ws-conflict-pending",
        "ws-ydoc-candidate",
        "ws-ydoc-recovery",
    ] {
        assert!(matches!(
            adopt_join_identity(
                &mut engine,
                workspace_id,
                "origin-joined",
                "epoch-relay",
                "stream-relay",
                2,
                &NoFaults,
            ),
            Err(SyncError::InvalidInput {
                reason: "join identity adoption requires pristine local replication state"
            })
        ));
        assert!(
            read_sync_identity(&engine, workspace_id)
                .expect("identity")
                .is_none()
        );
    }
}

pub(super) fn seed_base_repair_candidate(
    engine: &mut EngineStore,
    object_id: &str,
    origin_id: &str,
    origin_seq: i64,
) -> ReplicationEnvelope {
    let path = format!("notes/{object_id}.md");
    seed_text_head(engine, object_id, &path, "local base");
    let key = dohc_engine_collab::DocKey::new("ws", "main", object_id).expect("doc key");
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, "local base");
    let base = doc.encode_full_state();
    let claim_id = match dohc_engine_collab::claim_base(
        engine,
        &key,
        dohc_engine_collab::ContentKind::Plaintext,
        &base,
        &NoFaults,
        1_100,
    )
    .expect("claim local base")
    {
        TxnOutcome::Committed(dohc_engine_collab::ClaimOutcome::Claimed { base_snapshot_sha }) => {
            base_snapshot_sha
        }
        other => panic!("unexpected claim outcome: {other:?}"),
    };
    let payload = json!({
        "versionId": "main",
        "objectId": key.object_id,
        "path": &path,
        "contentKind": "plaintext",
        "updateBlobSha256": &claim_id,
        "lineageClaimId": &claim_id,
        "isBaseState": true,
    });
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_log (
                     workspace_id,origin_id,origin_seq,op_kind,payload_json,
                     recorded_at_ms,imported,apply_disposition
                 ) VALUES ('ws',?1,?2,'ydoc.update',?3,1100,?4,'applied')",
                params![
                    origin_id,
                    origin_seq,
                    payload.to_string(),
                    i64::from(origin_id != "local")
                ],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_base_relay_candidates (
                     workspace_id,version_id,object_id,lineage_claim_id,origin_id,origin_seq
                 ) VALUES ('ws','main',?1,?2,?3,?4)",
                params![key.object_id, claim_id, origin_id, origin_seq],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed local pending coordinate");
    ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: "ws".to_owned(),
        origin_id: origin_id.to_owned(),
        origin_seq,
        op_kind: "ydoc.update".to_owned(),
        payload,
        recorded_at_ms: 1_100,
        relay_seq: Some(7),
    }
}

pub(super) fn empty_base_repair_relay() -> PagedRelay {
    PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: Vec::new(),
            next_cursor: 0,
            has_more: false,
        },
    )])
}

#[test]
fn fault_sync_between_apply_and_cursor_commit_refetches_and_dedups() {
    let (_scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    let remote = envelope(
        "peer",
        0,
        "chat.reaction.set",
        json!({"reactionId":"r","messageId":"m","threadId":"t","emoji":"👍","authorId":"u","authorKind":"human","authorDisplayName":"U","atMs":10,"state":"added"}),
    );
    let fake = FakeRelay {
        refuse_oversized_proofs: false,
        push_budget_limit: None,
        pushes: Mutex::new(Vec::new()),
        pull: Mutex::new(Some(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: vec![remote],
            next_cursor: 1,
            has_more: false,
        })),
        ..Default::default()
    };
    let client = RelaySyncClient::new(fake);
    let faults = ScriptedFaults::crash_at(FaultPoint::SyncBetweenApplyAndCursorCommit);
    let first = client
        .pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            faults.as_ref(),
            &NoLiveLeases,
            1_000,
        )
        .expect("pull fault");
    assert!(matches!(
        first,
        SyncPassOutcome::CrashedAfterApply { applied: 1, .. }
    ));
    drop(engine);
    let mut reopened = EngineStore::open(&path, 2_000).expect("reopen");
    assert!(
        read_relay_cursor(&reopened, "ws")
            .expect("cursor")
            .is_none()
    );
    let retry = client
        .pull_chat_workspace(
            &mut reopened,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            1_000,
        )
        .expect("retry pull");
    let pending = match retry {
        SyncPassOutcome::Complete {
            applied: 0,
            skipped: 1,
            pending_cursor: Some(cursor),
            ..
        } => cursor,
        other => panic!("unexpected retry outcome: {other:?}"),
    };
    assert!(matches!(
        client
            .commit_pull_cursor(
                &mut reopened,
                "ws",
                &pending,
                &NoFaults,
                &crate::NoLiveLeases,
                1_000
            )
            .expect("commit"),
        TxnOutcome::Committed(ref commit) if commit.sharing_declined.is_empty()
    ));
}

#[test]
fn pull_rejects_op_for_foreign_workspace() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    let foreign = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: "other".to_owned(),
        origin_id: "peer".to_owned(),
        origin_seq: 0,
        op_kind: "chat.channel.create".to_owned(),
        payload: json!({"channelId":"c1","name":"X","slug":"x","kind":"channel","createdAtMs":1}),
        recorded_at_ms: 2_000,
        relay_seq: Some(0),
    };
    let fake = FakeRelay {
        refuse_oversized_proofs: false,
        push_budget_limit: None,
        pushes: Mutex::new(Vec::new()),
        pull: Mutex::new(Some(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: vec![foreign],
            next_cursor: 1,
            has_more: false,
        })),
        ..Default::default()
    };
    let client = RelaySyncClient::new(fake);
    assert!(matches!(
        client.pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            1_000
        ),
        Err(RelayError::InvalidResponse)
    ));
    assert!(read_relay_cursor(&engine, "ws").expect("cursor").is_none());
}

#[test]
fn relay_pull_rejects_a_tampered_own_ydoc_echo() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_peers (workspace_id, origin_id, acked_seq) \
                 VALUES ('ws','local',0) \
                 ON CONFLICT(workspace_id,origin_id) DO UPDATE SET acked_seq=0",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed local frontier");
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms) \
                 VALUES ('ws','own-echo-tamper',1_400)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("scaffolding");

    let local_doc = dohc_engine_collab::Ydoc::wire();
    local_doc.plaintext_insert(0, "local");
    let local_bytes = local_doc.encode_full_state();
    let local_sha = engine.put_binary_blob(&local_bytes).expect("local blob");
    let local = envelope(
        "local",
        1,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "own-echo-tamper",
            "path": "notes/own-echo-tamper.md",
            "contentKind": "plaintext",
            "updateBlobSha256": local_sha,
            "lineageClaimId": local_sha,
            "isBaseState": true
        }),
    );
    apply_replication_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &local,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("seed durable local coordinate");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE replication_peers SET acked_seq=0 WHERE workspace_id='ws' AND origin_id='local'",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("rewind acknowledgement for first-delivery proof");
    assert!(
        crate::apply::is_acknowledged_envelope(&engine, &local)
            .expect("first delivery exact durable row"),
        "the durable row matches at acked_seq + 1"
    );
    assert!(matches!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &local,
            &NoFaults,
            &NoLiveLeases,
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Skipped,
            ..
        })
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "local").unwrap(),
        1
    );

    let tampered_doc = dohc_engine_collab::Ydoc::wire();
    tampered_doc.plaintext_insert(0, "tampered");
    let tampered_bytes = tampered_doc.encode_full_state();
    let tampered_sha = engine
        .put_binary_blob(&tampered_bytes)
        .expect("tampered blob");
    let mut tampered = local.clone();
    tampered.payload["updateBlobSha256"] = json!(tampered_sha.clone());
    tampered.payload["lineageClaimId"] = json!(tampered_sha.clone());
    tampered.relay_seq = Some(2);

    assert!(matches!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &tampered,
            &NoFaults,
            &NoLiveLeases,
        ),
        Err(SyncError::CoordinateDiverged)
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "local").expect("local ack after direct tamper"),
        1,
        "direct tampering must leave the acknowledgement unchanged"
    );

    let mut relay = PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: vec![tampered],
            next_cursor: 2,
            has_more: false,
        },
    )]);
    relay.blobs.insert(tampered_sha, tampered_bytes);
    let result = RelaySyncClient::new(relay).pull_chat_workspace(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        "ws",
        &NoFaults,
        &NoLiveLeases,
        2_000,
    );
    assert!(matches!(result, Err(RelayError::OriginDiverged)));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "local").expect("local ack"),
        1,
        "a changed payload at the acknowledged coordinate must not advance it"
    );
}

#[test]
fn workspace_push_excludes_origins_imported_from_share_views() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_log \
                 (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                 VALUES ('ws','shared:share:peer',0,'moment.append','{}',2,1)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed imported share origin");
    let client = RelaySyncClient::new(FakeRelay::default());
    client
        .push_workspace(&mut engine, "ws", &NoFaults, &crate::NoLiveLeases, 1_000, 0)
        .expect("push owner lane");
    let pushes = client.transport().pushes.lock().expect("push calls");
    assert_eq!(pushes.len(), 1);
    assert!(
        pushes
            .iter()
            .all(|push| !push.origin_id.starts_with("shared:")),
        "an unfiltered origin scan sends the imported share row through the owner lane"
    );
}

#[test]
fn structurally_invalid_envelope_remains_unrecorded_and_unacked() {
    let (_scratch, _path, mut engine) = open_store();
    let mut invalid = envelope("structural-peer", 0, "moment.append", json!({}));
    invalid.origin_seq = MAX_WIRE_INTEGER + 1;

    assert!(matches!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &invalid,
            &NoFaults,
            &NoLiveLeases
        ),
        Err(SyncError::InvalidInput {
            reason: "origin_seq is outside the wire integer range"
        })
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "structural-peer").expect("ack"),
        -1
    );
    let recorded: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log \
                 WHERE workspace_id='ws' AND origin_id='structural-peer'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("journal rows");
    assert_eq!(recorded, 0);
}

#[test]
#[ignore = "manual partial-index insert measurement"]
fn ydoc_update_index_insert_measurement() {
    for local in [true, false] {
        for live in [true, false] {
            for indexed in [true, false, false, true] {
                let (_scratch, _path, mut store) = open_store();
                seed_identity(&mut store);
                VersionedTextStore::new(&mut store)
                    .ensure_main_version("ws", "main", 1, &NoFaults)
                    .unwrap();
                let key = dohc_engine_collab::DocKey::new("ws", "main", "measured").unwrap();
                let doc = dohc_engine_collab::Ydoc::wire();
                doc.plaintext_insert(0, "base");
                let sha = store.put_binary_blob(&doc.encode_full_state()).unwrap();
                let base = envelope(
                    "peer",
                    0,
                    "ydoc.update",
                    json!({"versionId":"main","objectId":"measured","path":"measured.md","contentKind":"plaintext","updateBlobSha256":sha,"lineageClaimId":sha,"isBaseState":true}),
                );
                let mut cache = Default::default();
                apply_ydoc_envelope(&mut store, &mut cache, &base, &NoFaults, &NoLiveLeases)
                    .unwrap();
                store.write_with(&NoFaults,|tx| {
                    for origin in ["history-a","history-b","history-c"] {
                        for seq in 0..3334 {
                            tx.execute("INSERT INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) VALUES ('ws',?1,?2,'ydoc.update',?3,1,1)",params![origin,seq,base.payload.to_string()]).unwrap();
                        }
                    }
                    if !indexed { tx.execute_batch("DROP INDEX replication_ydoc_origin_document").unwrap(); }
                    Ok::<_,SyncError>(())
                }).unwrap();
                let leases = dohc_engine_collab::LeaseRegistry::new();
                let held = live.then(|| leases.acquire(&key).unwrap());
                if let Some(held) = &held {
                    held.bind_claim(Some(&sha)).unwrap();
                }
                let mut samples = Vec::new();
                let mut inserts = Vec::new();
                for seq in 1..=110 {
                    let update = doc.plaintext_insert((seq + 3) as u32, "x");
                    let mut op = base.clone();
                    op.origin_seq = seq;
                    op.payload["isBaseState"] = json!(false);
                    // Hydration is outside the timed remote apply, as in a pull.
                    if !local {
                        op.payload["updateBlobSha256"] =
                            json!(store.put_binary_blob(&update).unwrap());
                    }
                    let started = std::time::Instant::now();
                    if local {
                        dohc_engine_collab::record_local_update(
                            &mut store,
                            &mut cache,
                            &key,
                            &update,
                            Default::default(),
                            &NoFaults,
                            seq + 2,
                            |tx, _, update_sha| {
                                op.payload["updateBlobSha256"] = json!(update_sha);
                                let journal = std::time::Instant::now();
                                crate::journal_local_op_in_tx(
                                    tx,
                                    "ws",
                                    "ydoc.update",
                                    &op.payload,
                                    seq + 2,
                                )
                                .unwrap();
                                inserts.push(journal.elapsed().as_nanos());
                                Ok(())
                            },
                        )
                        .unwrap();
                    } else {
                        apply_ydoc_envelope(&mut store, &mut cache, &op, &NoFaults, &leases)
                            .unwrap();
                    }
                    if seq > 10 {
                        samples.push(started.elapsed().as_nanos());
                    }
                }
                samples.sort_unstable();
                inserts = inserts.into_iter().skip(10).collect();
                inserts.sort_unstable();
                println!(
                    "OPENHOLD index local={local} live={live} indexed={indexed} n=100 p50_ns={} p95_ns={} journal_p50_ns={} journal_p95_ns={}",
                    samples[49],
                    samples[94],
                    inserts.get(49).copied().unwrap_or(0),
                    inserts.get(94).copied().unwrap_or(0)
                );
                // Isolate the journal insert from remote projection and local replay costs.
                let payload = base.payload.to_string();
                store.write_with(&NoFaults,|tx| {
                    let mut timings=Vec::new();
                    let mut statement=tx.prepare_cached("INSERT INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported,apply_disposition) VALUES ('ws','insert-only',?1,'ydoc.update',?2,1,?3,'applied')").unwrap();
                    for seq in 0..1010 {
                        let start=std::time::Instant::now();
                        statement.execute(params![seq,payload,i64::from(!local)]).unwrap();
                        if seq>=10 { timings.push(start.elapsed().as_nanos()); }
                    }
                    timings.sort_unstable();
                    println!("OPENHOLD insert local={local} live={live} indexed={indexed} n=1000 p50_ns={} p95_ns={}",timings[499],timings[949]);
                    Ok::<_,SyncError>(())
                }).unwrap();
            }
        }
    }
}

/// A different first version of `base`'s document, as another device seeds it.
fn other_device_base(
    base: &ReplicationEnvelope,
    origin_seq: i64,
) -> (ReplicationEnvelope, String, Vec<u8>) {
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, "other base");
    let bytes = doc.encode_full_state();
    let sha = dohc_engine_storage::hex_sha256(&bytes);
    let mut other = base.clone();
    other.origin_id = "peer".into();
    other.origin_seq = origin_seq;
    other.payload["lineageClaimId"] = json!(sha);
    other.payload["updateBlobSha256"] = json!(sha);
    (other, sha, bytes)
}

/// A device that syncs `ws` and has edited nothing.
pub(crate) fn synced_store() -> (tempfile::TempDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    seed_identity(&mut engine);
    (scratch, path, engine)
}

/// This device's first edit to the page, not yet sent.
pub(crate) fn edit_page_unsent(engine: &mut EngineStore) -> ReplicationEnvelope {
    let local = seed_base_repair_candidate(engine, "page", "local", 1);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE ydoc_docs SET base_origin_id='local',base_origin_seq=1",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    local
}

/// A relay that holds another device's first edit to the page `local` edits.
pub(crate) fn relay_with_another_devices_edit(local: &ReplicationEnvelope) -> (PagedRelay, String) {
    let (other, other_sha, bytes) = other_device_base(local, 0);
    let mut relay = PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: vec![other],
            next_cursor: 10,
            has_more: false,
        },
    )]);
    relay.blobs.insert(other_sha.clone(), bytes);
    (relay, other_sha)
}

/// Both devices edit the same page before either sees the other's edit. This
/// device's edit is still unsent when the other's arrives with the page open,
/// so the other's waits for the page to close.
fn queue_another_devices_edit_behind_an_unsent_one(
    engine: &mut EngineStore,
) -> (ReplicationEnvelope, String) {
    let local = edit_page_unsent(engine);
    let (relay, other_sha) = relay_with_another_devices_edit(&local);
    RelaySyncClient::new(relay)
        .pull_chat_workspace(
            engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &AlwaysLive,
            1_200,
        )
        .expect("the open page queues the other device's edit");
    (local, other_sha)
}

fn send_base(engine: &mut EngineStore, local: &ReplicationEnvelope, origin: &str, relay_seq: i64) {
    let key = dohc_engine_collab::DocKey::new("ws", "main", "page").unwrap();
    engine
        .write_with(&NoFaults, |tx| {
            dohc_engine_collab::record_base_coordinate_in_tx(
                tx,
                dohc_engine_collab::BaseCoordinateRecord {
                    key: &key,
                    lineage_claim_id: local.payload["lineageClaimId"].as_str().unwrap(),
                    origin_id: origin,
                    origin_seq: 1,
                    relay_seq: Some(relay_seq),
                    now_ms: 1_300,
                },
            )
            .map_err(SyncError::corrupt)
        })
        .unwrap();
}

/// The page opens again at once, sent or not, and keeps both sides.
#[test]
fn a_page_whose_edit_is_unsent_opens_again_after_another_devices_edit_arrives() {
    for sent_before_reopening in [false, true] {
        let (_scratch, path, mut engine) = synced_store();
        let (local, other_sha) = queue_another_devices_edit_behind_an_unsent_one(&mut engine);
        drop(engine);

        let mut engine = EngineStore::open(&path, 1_300).unwrap();
        let key = dohc_engine_collab::DocKey::new("ws", "main", "page").unwrap();
        if sent_before_reopening {
            send_base(&mut engine, &local, "local", 11);
        }
        // Opening a page drains what waited for it, and fails if the drain does.
        let drained = drain_deferred_ydoc_for_key(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &key,
            &NoFaults,
        )
        .expect("the page opens again");
        assert_eq!((drained.drained, drained.conflicts_opened), (1, 1));
        let (lineage, mine, theirs, unsent): (String, String, String, i64) = engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT d.lineage_claim_id,c.text,i.text,
                       (SELECT COUNT(*) FROM replication_log
                         WHERE origin_id='local' AND origin_seq=1 AND op_kind='ydoc.update')
                     FROM ydoc_docs d, conflicts f
                     JOIN blobs c ON c.sha256=f.current_blob_sha256
                     JOIN blobs i ON i.sha256=f.incoming_blob_sha256
                     WHERE f.status='open'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
            })
            .unwrap();
        assert_eq!(lineage, other_sha, "the edit the relay ordered first wins");
        assert_eq!(
            (mine.as_str(), theirs.as_str()),
            ("local base", "other base")
        );
        assert_eq!(unsent, 1, "this device's edit still waits to be sent");
        assert_eq!(read_pushed_seq(&engine, "ws", "local").unwrap(), -1);
    }
}

/// A restored relay lost history this device had, so the device takes a new
/// origin and learns the relay's order again. An order proved before that says
/// nothing about it. The page waits for its own edit to be sent, and the
/// relay's new order decides.
#[test]
fn an_order_proved_before_this_device_recovered_its_origin_is_not_used() {
    let (_scratch, _path, mut engine) = synced_store();
    let (local, _) = queue_another_devices_edit_behind_an_unsent_one(&mut engine);
    RelaySyncClient::new(PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: Vec::new(),
            next_cursor: 0,
            has_more: false,
        },
    )]))
    .recover_origin(&mut engine, "ws", "recovered", &NoFaults)
    .expect("recover this device's origin");
    let key = dohc_engine_collab::DocKey::new("ws", "main", "page").unwrap();
    let drain = |engine: &mut EngineStore| {
        drain_deferred_ydoc_for_key(
            engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &key,
            &NoFaults,
        )
    };
    let waiting = drain(&mut engine).expect_err("the old order must not decide");
    assert!(
        waiting
            .to_string()
            .contains("waiting for its authenticated relay position"),
        "{waiting}"
    );

    // The restored relay admits this device's edit before the other's.
    send_base(&mut engine, &local, "recovered", 5);
    assert_eq!(drain(&mut engine).expect("the page opens").drained, 1);
    let lineage: String = engine
        .read_with(|conn| {
            conn.query_row("SELECT lineage_claim_id FROM ydoc_docs", [], |row| {
                row.get(0)
            })
        })
        .unwrap();
    assert_eq!(lineage, local.payload["lineageClaimId"].as_str().unwrap());
}

/// One page of changes touches more documents with unsent bases than one
/// fetch prepares repairs for, or a full page mixes them with more repairs
/// than that. The pull must finish, and every retry must repair something.
#[test]
fn a_pull_finishes_when_it_touches_more_unsent_pages_than_one_repair_batch() {
    let over_one_batch = i64::try_from(crate::MAX_BASE_REPAIR_LOOKUPS).unwrap() + 1;
    let full_page = i64::try_from(crate::MAX_PULL_OPS).unwrap();
    for (unsent, repairs) in [
        (over_one_batch - 1, 0),
        (over_one_batch, 0),
        (full_page - over_one_batch, over_one_batch),
    ] {
        let (_scratch, _path, mut engine) = synced_store();
        let mut ops = Vec::new();
        let mut blobs = BTreeMap::new();
        for index in 0..unsent + repairs {
            // The relay holds nothing at the replaced device's coordinates.
            let origin = if index < unsent { "local" } else { "replaced" };
            let object = format!("page-{index:03}");
            let local = seed_base_repair_candidate(&mut engine, &object, origin, index + 1);
            let (other, sha, bytes) = other_device_base(&local, index);
            blobs.insert(sha, bytes);
            ops.push(other);
        }
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_docs SET (base_origin_id,base_origin_seq)=(
                       SELECT origin_id,origin_seq FROM ydoc_base_relay_candidates c
                        WHERE c.object_id=ydoc_docs.object_id)",
                    [],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let mut relay = PagedRelay::new([(
            0,
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops,
                next_cursor: 1_000,
                has_more: false,
            },
        )]);
        relay.blobs = blobs;
        for index in unsent..unsent + repairs {
            relay = relay.with_coordinate("replaced", index + 1, LogCoordinateResponse::Absent);
        }
        let client = RelaySyncClient::new(relay);
        let waiting = |engine: &EngineStore| -> i64 {
            engine
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT COUNT(*) FROM ydoc_base_relay_candidates",
                        [],
                        |row| row.get(0),
                    )
                })
                .unwrap()
        };
        let conflicts = loop {
            let before = waiting(&engine);
            let page = client.fetch_pull(&mut engine, "ws", &NoFaults).unwrap();
            match client.apply_pull(
                &mut engine,
                &mut dohc_engine_collab::WriterDocCache::new(),
                "ws",
                &page,
                &NoFaults,
                &NoLiveLeases,
                1_200,
            ) {
                Err(RelayError::RepairPending) => {
                    assert!(waiting(&engine) < before, "a retry repaired nothing");
                }
                applied => match applied.expect("the page applies") {
                    SyncPassOutcome::Complete {
                        conflicts_opened, ..
                    } => break conflicts_opened,
                    _ => panic!("the page did not complete"),
                },
            }
        };
        assert_eq!(
            conflicts,
            unsent + repairs,
            "every page keeps this device's side"
        );
    }
}
