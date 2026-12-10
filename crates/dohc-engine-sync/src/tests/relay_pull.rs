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

#[test]
fn fault_sync_before_blob_hydrate_commit_leaves_no_blob_or_cursor() {
    let (_scratch, path, mut engine) = open_store();
    let bytes = b"replicated bytes".to_vec();
    let blob = BlobHydration {
        sha256: dohc_engine_storage::hex_sha256(&bytes),
        content: BlobContent::Binary(bytes),
    };
    let faults = ScriptedFaults::crash_at(FaultPoint::SyncBeforeBlobHydrateCommit);
    assert_eq!(
        hydrate_blob_content(&mut engine, &blob, faults.as_ref()).expect("fault"),
        TxnOutcome::Crashed { committed: false }
    );
    drop(engine);
    let mut reopened = EngineStore::open(&path, 2_001).expect("reopen");
    assert!(!reopened.has_binary_blob(&blob.sha256).expect("blob absent"));
    assert!(
        read_relay_cursor(&reopened, "ws")
            .expect("cursor")
            .is_none()
    );
    assert_eq!(
        hydrate_blob_content(&mut reopened, &blob, &NoFaults).expect("retry"),
        TxnOutcome::Committed(())
    );
}

/// Ingest owns the text ceiling. Before this, nothing on the sync path checked
/// `MAX_TEXT_BYTES`: the HTTP transport's blob response bound sat near it by
/// coincidence, and any other `RelayTransport` could store an over-cap body.
///
#[test]
fn text_blob_over_the_text_ceiling_is_refused_at_ingest() {
    let (_scratch, _path, mut engine) = open_store();

    let at_cap = "a".repeat(MAX_TEXT_BYTES);
    let accepted = BlobHydration {
        sha256: dohc_engine_storage::hex_sha256(at_cap.as_bytes()),
        content: BlobContent::Text(at_cap),
    };
    assert_eq!(
        hydrate_blob_content(&mut engine, &accepted, &NoFaults).expect("at-cap text hydrates"),
        TxnOutcome::Committed(())
    );

    let over_cap = "a".repeat(MAX_TEXT_BYTES + 1);
    let refused = BlobHydration {
        sha256: dohc_engine_storage::hex_sha256(over_cap.as_bytes()),
        content: BlobContent::Text(over_cap),
    };
    let error = hydrate_blob_content(&mut engine, &refused, &NoFaults)
        .expect_err("over-cap text is refused");
    assert!(
        matches!(
            error,
            SyncError::BlobTooLarge {
                constraint: "MAX_TEXT_BYTES",
                limit_bytes: MAX_TEXT_BYTES,
                observed_bytes,
            } if observed_bytes == MAX_TEXT_BYTES + 1
        ),
        "unexpected refusal: {error:?}"
    );
    assert_eq!(
        error.to_string(),
        format!(
            "blob exceeds MAX_TEXT_BYTES: limit {MAX_TEXT_BYTES} bytes, observed {} bytes",
            MAX_TEXT_BYTES + 1
        )
    );

    let (stored, refused_rows) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM blobs WHERE sha256=?1",
                    [&accepted.sha256],
                    |row| row.get::<_, i64>(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM blobs WHERE sha256=?1",
                    [&refused.sha256],
                    |row| row.get::<_, i64>(0),
                )?,
            ))
        })
        .expect("blob rows");
    assert_eq!(stored, 1);
    assert_eq!(refused_rows, 0);
}

#[test]
fn exact_duplicate_is_noop_and_gap_is_rejected() {
    let (_scratch, _path, mut engine) = open_store();
    let op = envelope("peer", 0, "probe.apply", json!({"v":1}));
    assert_eq!(
        apply_envelope_with(&mut engine, &op, &NoFaults, insert_probe).expect("apply"),
        ApplyOutcome::new(ApplyDisposition::Applied(()))
    );
    assert_eq!(
        apply_envelope_with(&mut engine, &op, &NoFaults, insert_probe).expect("dedup"),
        ApplyOutcome::new(ApplyDisposition::Skipped)
    );
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "peer").expect("ack"),
        0
    );
    let gap = envelope("peer", 2, "probe.apply", json!({}));
    assert!(matches!(
        apply_envelope_with(&mut engine, &gap, &NoFaults, insert_probe),
        Err(SyncError::SequenceGap)
    ));
}

#[test]
fn pull_repairs_legacy_null_base_coordinates_only_from_exact_relay_answers() {
    for (label, content_kind, below_floor, mismatch, expected) in [
        (
            "below-floor",
            dohc_engine_collab::ContentKind::Plaintext,
            true,
            false,
            (Some(7), 0_i64, 0_i64),
        ),
        (
            "scene-below-floor",
            dohc_engine_collab::ContentKind::Scene,
            true,
            false,
            (Some(7), 0_i64, 0_i64),
        ),
        (
            "below-floor-mismatch",
            dohc_engine_collab::ContentKind::Plaintext,
            true,
            true,
            (None, 0_i64, 1_i64),
        ),
        (
            "absent",
            dohc_engine_collab::ContentKind::Plaintext,
            false,
            false,
            (None, 1_i64, 0_i64),
        ),
    ] {
        let (_scratch, _path, mut engine) = open_store();
        seed_identity(&mut engine);
        VersionedTextStore::new(&mut engine)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .expect("main version");
        let path = match content_kind {
            dohc_engine_collab::ContentKind::Scene => {
                format!("drawings/{label}.excalidraw")
            }
            _ => format!("notes/{label}.md"),
        };
        seed_text_head(
            &mut engine,
            &format!("object-{label}"),
            &path,
            "legacy base",
        );
        let key = dohc_engine_collab::DocKey::new("ws", "main", format!("object-{label}"))
            .expect("doc key");
        let doc = dohc_engine_collab::Ydoc::wire();
        match content_kind {
            dohc_engine_collab::ContentKind::Scene => {
                let portable = json!({
                    "type": "excalidraw",
                    "version": 2,
                    "source": "https://excalidraw.com",
                    "elements": [],
                    "appState": {},
                    "files": {},
                })
                .to_string();
                let imported = dohc_engine_collab::import_portable_scene(&portable)
                    .expect("import legacy scene");
                doc.apply(&imported.initial_update)
                    .expect("apply legacy scene");
            }
            _ => {
                doc.plaintext_insert(0, "legacy base");
            }
        }
        let base = doc.encode_full_state();
        let claim_id = match dohc_engine_collab::claim_base(
            &mut engine,
            &key,
            content_kind,
            &base,
            &NoFaults,
            1_100,
        )
        .expect("claim legacy base")
        {
            TxnOutcome::Committed(dohc_engine_collab::ClaimOutcome::Claimed {
                base_snapshot_sha,
            }) => base_snapshot_sha,
            other => panic!("unexpected claim outcome: {other:?}"),
        };
        let payload = json!({
            "versionId": "main",
            "objectId": key.object_id,
            "path": path,
            "contentKind": content_kind.as_str(),
            "updateBlobSha256": &claim_id,
            "lineageClaimId": &claim_id,
            "isBaseState": true,
        });
        let response = if below_floor {
            let response_payload = if mismatch {
                let mut unrelated = payload.clone();
                unrelated["path"] = json!("notes/unrelated-clone.md");
                unrelated
            } else {
                payload.clone()
            };
            LogCoordinateResponse::PresentBelowEpochFloor(ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                relay_seq: Some(7),
                workspace_id: "ws".to_owned(),
                origin_id: "legacy-peer".to_owned(),
                origin_seq: 0,
                op_kind: "ydoc.update".to_owned(),
                payload: response_payload,
                recorded_at_ms: 1_100,
            })
        } else {
            LogCoordinateResponse::Absent
        };
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO replication_log (
                         workspace_id,origin_id,origin_seq,op_kind,payload_json,
                         recorded_at_ms,imported,apply_disposition
                     ) VALUES ('ws','legacy-peer',0,'ydoc.update',?1,1100,1,'applied')",
                    [payload.to_string()],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO ydoc_base_relay_candidates (
                         workspace_id,version_id,object_id,lineage_claim_id,origin_id,origin_seq
                     ) VALUES ('ws','main',?1,?2,'legacy-peer',0)",
                    params![key.object_id, claim_id],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("seed repair candidate");
        let relay = PagedRelay::new([(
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
        .with_coordinate("legacy-peer", 0, response);
        let result = RelaySyncClient::new(relay).pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            1_200,
        );
        if mismatch {
            assert_eq!(
                result.expect_err("an unrelated below-floor op must not repair the local base"),
                RelayError::InvalidResponse,
            );
        } else {
            result.expect("repair legacy coordinate");
        }
        let repaired: (Option<i64>, i64, i64) = engine
            .read_with(|conn| {
                let marker = conn.query_row(
                    "SELECT base_relay_seq,base_relay_confirmed_absent
                       FROM ydoc_docs
                      WHERE workspace_id='ws' AND version_id='main' AND object_id=?1",
                    [&key.object_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let candidates = conn.query_row(
                    "SELECT COUNT(*) FROM ydoc_base_relay_candidates
                      WHERE workspace_id='ws' AND version_id='main' AND object_id=?1",
                    [&key.object_id],
                    |row| row.get(0),
                )?;
                Ok::<_, rusqlite::Error>((marker.0, marker.1, candidates))
            })
            .expect("read repaired marker");
        assert_eq!(repaired, expected);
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
fn relay_pull_recovers_only_a_diverged_local_origin() {
    for (origin_id, expected) in [
        ("local", RelayError::OriginDiverged),
        ("peer", RelayError::InvalidResponse),
    ] {
        let (_scratch, _path, mut engine) = open_store();
        seed_identity(&mut engine);
        if origin_id == "peer" {
            engine
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO replication_log \
                         (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                         VALUES ('ws','peer',0,'probe.peer','{}',1000,1)",
                        [],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .expect("seed imported coordinate");
        }
        let client = RelaySyncClient::new(FakeRelay {
            refuse_oversized_proofs: false,
            push_budget_limit: None,
            pushes: Mutex::new(Vec::new()),
            pull: Mutex::new(Some(PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![envelope(
                    origin_id,
                    0,
                    if origin_id == "local" {
                        "probe.local"
                    } else {
                        "probe.peer"
                    },
                    json!({"changed": true}),
                )],
                next_cursor: 1,
                has_more: false,
            })),
            ..Default::default()
        });

        assert_eq!(
            client.pull_chat_workspace(
                &mut engine,
                &mut dohc_engine_collab::WriterDocCache::new(),
                "ws",
                &NoFaults,
                &NoLiveLeases,
                1_000
            ),
            Err(expected),
            "{origin_id}"
        );
    }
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
fn relay_pull_refuses_reserved_case_variants() {
    for name in [
        ".DOHC",
        ".Dohc",
        ".dohc",
        ".do‍hc",
        ".GIT",
        "NODE_MODULES",
        "GIT~1",
        "NODE_M~1",
        "DOHC~1",
        "my-dohc",
        ".ＤＯＨＣ",
    ] {
        let (_scratch, _path, mut engine) = open_store();
        seed_identity(&mut engine);
        VersionedTextStore::new(&mut engine)
            .ensure_main_version("ws", "main", 1_300, &NoFaults)
            .expect("main");
        engine.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO file_objects (workspace_id, object_id, created_at_ms) VALUES ('ws','reserved-target',1400)", []).map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        }).expect("object");
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.plaintext_insert(0, "peer content");
        let bytes = doc.encode_full_state();
        let sha = dohc_engine_storage::hex_sha256(&bytes);
        let path = format!("{name}/engine/injected.md");
        let op = envelope(
            "reserved-peer",
            0,
            "ydoc.update",
            json!({
                "versionId": "main", "objectId": "reserved-target", "path": path,
                "contentKind": "plaintext", "updateBlobSha256": sha,
                "lineageClaimId": sha, "isBaseState": true
            }),
        );
        let mut relay = PagedRelay::new([(
            0,
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op],
                next_cursor: 1,
                has_more: false,
            },
        )]);
        relay.blobs.insert(sha, bytes);
        let outcome = RelaySyncClient::new(relay)
            .pull_chat_workspace(
                &mut engine,
                &mut dohc_engine_collab::WriterDocCache::new(),
                "ws",
                &NoFaults,
                &NoLiveLeases,
                2_000,
            )
            .expect("pull");
        let SyncPassOutcome::Complete {
            applied,
            refused,
            changed_paths,
            ..
        } = outcome
        else {
            panic!("incomplete pull: {outcome:?}");
        };
        if name == "my-dohc" || name == ".ＤＯＨＣ" {
            assert_eq!((applied, refused), (1, 0));
            assert_eq!(changed_paths.len(), 1);
        } else {
            assert_eq!((applied, refused), (0, 1), "{name}");
            assert!(changed_paths.is_empty(), "{name}");
            let jobs = engine
                .read_with(|conn| {
                    conn.query_row("SELECT count(*) FROM materialization_jobs", [], |row| {
                        row.get::<_, i64>(0)
                    })
                })
                .expect("jobs");
            assert_eq!(jobs, 0, "{name}");
        }
    }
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

/// `Binary` and `Ydoc` share `binary_blobs`. Once a Y.Doc base over the
/// captured-file cap has hydrated legitimately, a later `moment.append`
/// naming the same digest as `binary` must not be reported already-satisfied:
/// that would skip `hydrate_blob_content`, the only place
/// `MAX_CAPTURE_BINARY_FILE_BYTES` is enforced. `require_binary_blob` applies
/// no ceiling, so an authorized peer could materialize a 20 MiB Y.Doc payload
/// as an oversized captured file.
///
/// The bytes must already be stored for the hole to open, and one batch cannot
/// do it: a pass accumulates every page into a single `ops` list and hydrates
/// once, so both kinds come up missing together and the binary half refuses on
/// its own ceiling. The precondition here is this machine's own origination —
/// `ydoc_originate_base_in_tx` writes the base through `put_binary_blob`,
/// bounded only by the 64 MiB store — so no peer is needed to create it.
///
#[test]
fn a_ydoc_payload_cannot_be_reused_as_an_over_cap_captured_binary() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    seed_replication_version(&mut engine, "main", "main");
    let (binary_constraint, binary_limit) = blob_ceiling(BlobKind::Binary);
    let (_, ydoc_limit) = blob_ceiling(BlobKind::Ydoc);

    // A real Y.Doc full state, so the first pass genuinely applies and the
    // lineage really exists. Bytes that merely look like a base would be
    // refused by the apply, and then the second pass would be running against
    // a precondition no honest peer could produce.
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, &"x".repeat(binary_limit + 40_000));
    let payload = doc.encode_full_state();
    assert!(
        payload.len() > binary_limit && payload.len() <= ydoc_limit,
        "the base must sit between the two ceilings: {} bytes",
        payload.len()
    );
    let sha256 = dohc_engine_storage::hex_sha256(&payload);

    let steal = envelope(
        "peer",
        0,
        "moment.append",
        json!({
            "momentId": "peer-steal",
            "versionId": "main",
            "objectId": "object-steal",
            "objectCreatedAtMs": 1,
            "path": "notes/steal.bin",
            "recordedAtMs": 2_000,
            "operation": "write",
            "payloadBeforeBlobSha256": null,
            "payloadBeforePath": null,
            "payloadAfterBlobSha256": sha256,
            "payloadAfterPath": "notes/steal.bin",
            "payloadAfterContentKind": "binary",
            "payloadAfterByteLength": payload.len(),
            "metadata": {"origin": "sync"},
            "beforePresent": "absent"
        }),
    );

    // Pass one: the Y.Doc base hydrates legitimately under its own ceiling.
    // The precondition: these bytes are already in `binary_blobs`. This is
    // exactly what `ydoc_originate_base_in_tx` writes when this machine starts
    // a shared lineage — `put_binary_blob`, bounded only by the 64 MiB store —
    // so the state is one the engine produces itself, with no peer involved.
    let stored = engine.put_binary_blob(&payload).expect("store the base");
    assert_eq!(stored, sha256);

    let mut relay = PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: vec![steal],
            next_cursor: 1,
            has_more: false,
        },
    )]);
    relay.blobs.insert(sha256.clone(), payload.clone());

    assert_eq!(
        RelaySyncClient::new(relay).pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            1_000,
        ),
        Err(RelayError::BlobTooLarge {
            constraint: binary_constraint,
            limit_bytes: binary_limit,
            observed: ObservedBytes::Exact(payload.len()),
        }),
        "referencing a stored Y.Doc payload as a captured binary must be refused \
         by the captured-file ceiling, not admitted because the bytes are in the \
         shared table"
    );

    let snapshots: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM snapshots WHERE path='notes/steal.bin'",
                [],
                |row| row.get(0),
            )
        })
        .expect("snapshot count");
    assert_eq!(snapshots, 0, "no over-cap binary snapshot may materialize");
}

#[test]
fn deferred_relay_work_rejects_divergence_gaps_identity_changes_and_limit_overflow() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    let identity = read_sync_identity(&engine, "ws").unwrap().unwrap();
    let first = version_create_with_shipped_snapshots("held", "first", Vec::new());
    crate::deferred::retain(&mut engine, &identity, None, &[&first], &NoFaults).unwrap();
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "held").unwrap(),
        -1
    );
    let mut divergent = first.clone();
    divergent.recorded_at_ms += 1;
    assert!(crate::deferred::check_redelivery(&engine, &[divergent]).is_err());
    let mut next = version_create_with_shipped_snapshots("held", "second", Vec::new());
    next.origin_seq = 2;
    assert!(crate::deferred::retain(&mut engine, &identity, None, &[&next], &NoFaults).is_err());
    let mut other_identity = identity.clone();
    other_identity.replication_epoch = "another-epoch".to_owned();
    assert!(crate::deferred::read(&engine, "ws", &other_identity).is_err());
    other_identity = identity.clone();
    other_identity.stream_identity = "another-stream".to_owned();
    assert!(crate::deferred::read(&engine, "ws", &other_identity).is_err());
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE relay_deferred_ops SET retained_bytes=536870912", [])
                .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    next.origin_seq = 1;
    let error = crate::deferred::retain(&mut engine, &identity, None, &[&next], &NoFaults)
        .expect_err("the work passes the limit");
    assert!(
        error.to_string().ends_with(
            "deferred relay work limit reached; close the conflicting editor to resume sync"
        ),
        "an origin no conflict holds keeps the editor words: {error}"
    );
    let (pending, _) = crate::deferred::read(&engine, "ws", &identity).unwrap();
    assert_eq!(
        pending,
        vec![first],
        "limit overflow rolls back the entire new retention"
    );
    assert!(read_relay_cursor(&engine, "ws").unwrap().is_none());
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
