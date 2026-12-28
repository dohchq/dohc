use super::*;
use dohc_engine_collab::owner_outbox::accepted::{OwnerAcceptedFrameInput, apply_frame_in_tx};
use dohc_engine_collab::owner_outbox::draft::{
    ObservedOwnerBinding, install_observed_binding_in_tx,
};
use dohc_engine_domain::{VersionedTextStore, WriteText};

const RECORD_PATH: &str = "tasks/record.md";
const OWNER_PATH: &str = "notes/owner.md";

struct Observed {
    binding: dohc_engine_collab::LiveObjectBinding,
    native_head_sequence: i64,
    frame: Vec<u8>,
    settled: String,
}

/// A store observing the owners of two documents, each with a settlement
/// admitted while its accepted cursor was 0 and ready once the owner's frame
/// reached cursor 1. In drain order: the record's settlement, which changes
/// a Collection field the store indexed after that frame, and the owner
/// document's, whose lineage a capture released without adopting, so its
/// decision waits for validation. Fields drop in order.
struct Drain {
    actor: ActorHandle,
    supervisor: WorkspaceSupervisor,
    store: EngineStore,
    root: ScratchDir,
}

fn write_text(store: &mut EngineStore, object: &str, path: &str, text: &str) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: object.into(),
                path: path.into(),
                text: text.into(),
                moment_id: format!("moment-{object}"),
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

fn observe(
    store: &mut EngineStore,
    object: &str,
    path: &str,
    base: &Ydoc,
    change: impl FnOnce(&Ydoc),
) -> Observed {
    write_text(
        store,
        object,
        path,
        &base.project(ContentKind::Richdoc).unwrap().content,
    );
    let key = DocKey::new("workspace", "main", object).unwrap();
    let bytes = base.encode_full_state();
    dohc_engine_collab::claim_base(store, &key, ContentKind::Richdoc, &bytes, &NoFaults, 2)
        .unwrap();
    execute(
        store,
        &format!("UPDATE ydoc_docs SET path='{path}' WHERE object_id='{object}'"),
    );
    let checkpoint = store
        .read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))
        .unwrap()
        .encode_full_state();
    let native_head_sequence = store
        .read_with(|conn| dohc_engine_collab::read_marker_in(conn, &key))
        .unwrap()
        .unwrap()
        .head_update_seq;
    let binding = dohc_engine_collab::LiveObjectBinding {
        workspace_id: "workspace".into(),
        main_version_id: "main".into(),
        object_id: object.into(),
        lineage_claim_id: hex_sha256(&bytes),
        current_path: path.into(),
        selector_paths: vec![path.into()],
        restore_fence_generation: 0,
    };
    store
        .write_with(&NoFaults, |tx| {
            install_observed_binding_in_tx(
                tx,
                "workspace",
                &ObservedOwnerBinding {
                    binding: binding.clone(),
                    relay_database_namespace: "relay".into(),
                    revision: 1,
                    accepted_cursor: 0,
                    native_head_sequence,
                    checkpoint_digest: hex_sha256(&checkpoint),
                    limits: dohc_engine_collab::OwnerOutboxLimits {
                        max_pending_bytes: 1_000_000,
                        max_pending_age_ms: 60_000,
                    },
                },
                &checkpoint,
            )
        })
        .unwrap();
    let host = Ydoc::wire();
    host.apply(&checkpoint).unwrap();
    let vector = host.encode_state_vector();
    change(&host);
    Observed {
        binding,
        native_head_sequence,
        frame: host.diff(&vector).unwrap(),
        settled: host.project(ContentKind::Richdoc).unwrap().content,
    }
}

fn admit(store: &mut EngineStore, observed: &Observed, origin: &str, digit: char) {
    let b = &observed.binding;
    let moment = format!("moment-ydoc-{}", digit.to_string().repeat(64));
    let settled = hex_sha256(observed.settled.as_bytes());
    let op = host_write(store, b, origin, &moment, &settled);
    let record = serde_json::json!({
        "momentId": moment, "relayDatabaseNamespace": "relay", "binding": b,
        "previousCursor": 0, "terminalCursor": 1, "acceptedEventCount": 1,
        "acceptedIntervalDigest": "0".repeat(64)
    })
    .to_string();
    store
        .read_with(|conn| {
            conn.execute(
                "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                rusqlite::params![settled, observed.settled.len() as i64, observed.settled],
            )?;
            conn.execute(
                "INSERT INTO live_audit_settlements (settlement_id,workspace_id,record_digest,record_json,markdown_digest)
                 VALUES (?1,'workspace',?2,?3,?4)",
                rusqlite::params![
                    format!("settlement-{origin}"),
                    hex_sha256(record.as_bytes()),
                    record,
                    settled
                ],
            )
        })
        .unwrap();
    dohc_engine_sync::apply_replication_envelope(
        store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &op,
        &NoFaults,
        &dohc_engine_sync::NoLiveLeases,
    )
    .unwrap();
}

fn accept(store: &mut EngineStore, observed: &Observed) {
    store
        .write_with(&NoFaults, |tx| {
            apply_frame_in_tx(
                tx,
                "workspace",
                &OwnerAcceptedFrameInput {
                    binding: observed.binding.clone(),
                    relay_database_namespace: "relay".into(),
                    expected_revision: 1,
                    expected_native_head_sequence: observed.native_head_sequence,
                    previous_accepted_cursor: 0,
                    journal_cursor: 1,
                    update_bytes: observed.frame.clone(),
                },
                11,
            )
        })
        .unwrap();
}

async fn drain() -> Drain {
    let root = ScratchDir::new().unwrap();
    let db = engine_db_path(&root).unwrap();
    let mut store = EngineStore::open(&db, 0).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("workspace", "main", 0, &NoFaults)
        .unwrap();
    execute(&mut store, "INSERT INTO sync_identity (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES ('workspace','origin','epoch','stream',1);
        INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) VALUES ('workspace','origin',0);
        INSERT INTO sync_relay_cursors (workspace_id,cursor,replication_epoch,stream_identity) VALUES ('workspace','1','epoch','stream')");
    let record = Ydoc::wire();
    record.apply(&owner_source_base()).unwrap();
    record
        .frontmatter_set("id", "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa")
        .unwrap();
    record.frontmatter_set("status", "open").unwrap();
    let record = observe(&mut store, "record", RECORD_PATH, &record, |doc| {
        doc.frontmatter_set("status", "done").unwrap();
    });
    let owner = Ydoc::wire();
    owner.apply(&owner_source_base()).unwrap();
    let owner = observe(&mut store, "window", OWNER_PATH, &owner, |doc| {
        doc.richdoc_append_paragraph("Settled by the owner");
    });
    admit(&mut store, &record, "a-record", 'b');
    admit(&mut store, &owner, "b-owner", 'c');
    assert_eq!(settlement_queue(&store).len(), 2, "both wait for cursor 1");
    accept(&mut store, &record);
    accept(&mut store, &owner);
    write_text(
        &mut store,
        "schema",
        "tasks/collection.yaml",
        "fields:\n  status:\n    type: text\n",
    );
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_domain::reconcile_collections_in_tx(tx, "workspace", "main")
        })
        .unwrap();
    let source = owner_source_base();
    let text = {
        let doc = Ydoc::wire();
        doc.apply(&source).unwrap();
        doc.project(ContentKind::Richdoc).unwrap().content
    };
    store
        .read_with(|conn| {
            conn.execute(
                "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,
                   workspace_id,main_version_id,object_id,lineage_claim_id,binding_json,
                   source_moment_id,source_digest,source_byte_length,host_coordinate_json,
                   released_at_ms,released_restore_generation,released_accepted_cursor,
                   released_boundary_json,carried_manifest_json)
                 VALUES ('relay','capture','workspace','main','window',?1,?2,'moment-window',?3,?4,'{}',20,0,1,'null','[]')",
                rusqlite::params![
                    owner.binding.lineage_claim_id,
                    serde_json::to_string(&owner.binding).unwrap(),
                    hex_sha256(text.as_bytes()),
                    text.len() as i64
                ],
            )
        })
        .unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 3).unwrap().actor;
    Drain {
        actor,
        supervisor,
        store,
        root,
    }
}

impl Drain {
    fn pull(
        &self,
        feed: &Arc<QuietFeed>,
        token: CancellationToken,
    ) -> tokio::task::JoinHandle<Answer> {
        let (actor, feed) = (self.actor.clone(), Arc::clone(feed));
        tokio::spawn(async move {
            let fetched = actor
                .relay_through(
                    Arc::clone(&feed),
                    dohc_engine_runtime::RelayOperation::FetchPull {
                        workspace_id: "workspace".into(),
                        settle_repairs: false,
                    },
                    token.clone(),
                )
                .await?;
            let dohc_engine_runtime::RelayOperationOutcome::PullFetched(page) = fetched else {
                panic!("expected a fetched page: {fetched:?}");
            };
            actor
                .relay_through(
                    feed,
                    dohc_engine_runtime::RelayOperation::ApplyPull {
                        workspace_id: "workspace".into(),
                        page,
                        now_ms: 1_000_000,
                    },
                    token,
                )
                .await
        })
    }

    async fn commit(&self, feed: &Arc<QuietFeed>, cursor: &dohc_engine_sync::RelayCursor) {
        self.actor
            .relay_through(
                Arc::clone(feed),
                dohc_engine_runtime::RelayOperation::CommitCursor {
                    workspace_id: "workspace".into(),
                    cursor: cursor.clone(),
                    now_ms: 1_000_000,
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    fn committed_prefix(&self) -> String {
        let queue = settlement_queue(&self.store);
        let report = queue[1].3.clone().expect("the record's report");
        assert_eq!(
            queue,
            [
                ("b-owner".into(), false, false, None),
                ("a-record".into(), true, true, Some(report.clone())),
            ]
        );
        let facts: Option<String> = self
            .store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT record_facts_json FROM owner_pending_settlements WHERE origin_id='a-record'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert!(facts.is_some(), "the record's fact committed");
        report
    }

    async fn close(self) {
        self.supervisor.close_all().unwrap();
    }
}

struct QuietFeed;

impl dohc_engine_sync::RelayTransport for QuietFeed {
    fn pull(
        &self,
        req: dohc_engine_sync::PullRequest,
    ) -> Result<dohc_engine_sync::PullResponse, dohc_engine_sync::RelayError> {
        Ok(dohc_engine_sync::PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: Vec::new(),
            next_cursor: req.cursor,
            has_more: false,
        })
    }

    refused_relay_methods! {
        push(dohc_engine_sync::PushRequest) -> dohc_engine_sync::PushResponse;
        pull_hosted(dohc_engine_sync::HostedPullRequest) -> dohc_engine_sync::HostedPullResponse;
        probe(dohc_engine_sync::ProbeRequest) -> dohc_engine_sync::ProbeResponse;
        claim_workspace(dohc_engine_sync::ClaimRequest) -> dohc_engine_sync::ClaimResponse;
        rotate_epoch(dohc_engine_sync::EpochRequest) -> dohc_engine_sync::EpochResponse;
        blobs_have(dohc_engine_sync::BlobHaveRequest) -> dohc_engine_sync::BlobHaveResponse;
        upload_blob(dohc_engine_sync::BlobUploadRequest) -> ();
        download_blobs(dohc_engine_sync::BlobDownloadBatchRequest) -> dohc_engine_sync::BlobDownloadBatchResponse;
        lookup_log_coordinate(dohc_engine_sync::LogCoordinateRequest) -> dohc_engine_sync::LogCoordinateResponse;
        upload_key_envelope(dohc_engine_sync::KeyEnvelopeRequest) -> dohc_engine_sync::KeyEnvelopeResponse;
        download_key_envelope(dohc_engine_sync::KeyEnvelopeDownloadRequest) -> dohc_engine_sync::KeyEnvelopeDownloadResponse;
        shared_channel_pull(dohc_engine_sync::SharedChannelRequest) -> dohc_engine_sync::SharedChannelResponse;
        share_log_push(dohc_engine_sync::ShareLogPushRequest) -> dohc_engine_sync::PushResponse;
        share_view_pull(dohc_engine_sync::ShareViewRequest) -> dohc_engine_sync::ShareViewResponse;
        share_blob(dohc_engine_sync::ShareBlobRequest) -> dohc_engine_sync::BlobDownloadResponse;
        share_blob_upload(dohc_engine_sync::ShareBlobUploadRequest) -> ();
        share_proposal_submit(dohc_engine_sync::ShareProposalSubmitRequest) -> dohc_engine_sync::ShareProposalSubmitResponse;
        share_collection_write(dohc_engine_sync::ShareCollectionWriteRequest) -> dohc_engine_sync::ShareCollectionWriteResponse;
    }
}

type FieldChange = (String, Option<String>, Option<String>);

type Reported = (dohc_engine_sync::RelayCursor, Vec<String>, Vec<FieldChange>);

fn reported(answer: Answer) -> Reported {
    let dohc_engine_runtime::RelayOperationOutcome::Sync(
        dohc_engine_sync::SyncPassOutcome::Complete {
            pending_cursor: Some(cursor),
            changed_paths,
            record_facts,
            ..
        },
    ) = answer.unwrap()
    else {
        panic!("a completed pass");
    };
    let mut paths: Vec<String> = changed_paths
        .into_iter()
        .map(|change| change.path)
        .collect();
    paths.sort();
    let fields = record_facts
        .into_iter()
        .flat_map(|facts| facts.fields)
        .map(|field| (field.field_name, field.previous_json, field.next_json))
        .collect();
    (cursor, paths, fields)
}

fn owed() -> (Vec<String>, Vec<FieldChange>) {
    (
        vec![OWNER_PATH.into(), RECORD_PATH.into()],
        vec![(
            "status".into(),
            Some("\"open\"".into()),
            Some("\"done\"".into()),
        )],
    )
}

#[tokio::test]
async fn a_cancelled_drain_leaves_its_prefix_to_the_next_pull_after_reopen() {
    let mut d = drain().await;
    let feed = Arc::new(QuietFeed);
    let tails = d.actor.released_tails();
    tails.pause_validation();
    let token = CancellationToken::new();
    let mut request = d.pull(&feed, token.clone());
    held_validation(&tails, &mut request).await;
    let abandoned = d.committed_prefix();
    token.cancel();
    assert!(matches!(
        request.await.unwrap(),
        Err(dohc_engine_runtime::RuntimeError::Cancelled)
    ));
    tails.resume_validation();
    d.supervisor.close_all().unwrap();
    d.supervisor = WorkspaceSupervisor::new();
    d.actor = d
        .supervisor
        .open(&engine_db_path(&d.root).unwrap(), 4)
        .unwrap()
        .actor;
    let (cursor, paths, fields) = reported(d.pull(&feed, CancellationToken::new()).await.unwrap());
    let reclaimed = cursor.settlement_report_id.clone().expect("its own report");
    assert_ne!(reclaimed, abandoned);
    assert_eq!((paths, fields), owed());
    let stale = dohc_engine_sync::RelayCursor {
        settlement_report_id: Some(abandoned),
        ..cursor.clone()
    };
    d.commit(&feed, &stale).await;
    assert_eq!(
        settlement_queue(&d.store).len(),
        2,
        "the abandoned report releases nothing"
    );
    d.commit(&feed, &cursor).await;
    assert!(settlement_queue(&d.store).is_empty());
    d.close().await;
}

/// The hosted save arrives on ordinary sync between opening the note and
/// installing its first owner checkpoint. Only the ordinary editor's resync
/// can drain the pulled update while that editor holds the note.
#[tokio::test]
async fn owner_enrollment_yields_to_a_pulled_edit_until_the_open_editor_resyncs() {
    use dohc_engine_collab::owner_outbox::enrollment::{
        OwnerEnrollmentInput, OwnerEnrollmentPreparation,
    };
    let base = owner_source_base();
    let claim = hex_sha256(&base);
    let mut desktop = desktop_of(&base, &claim, &[]).await;
    let leases = dohc_engine_collab::LeaseRegistry::new();
    let lease = leases.acquire(&window_key()).unwrap();
    lease.bind_claim(Some(&claim)).unwrap();
    let binding = window_binding(&claim);
    let host = Ydoc::wire();
    host.apply(&base).unwrap();
    let edit = host.richdoc_append_paragraph("From the browser");
    let text = host.project(ContentKind::Richdoc).unwrap().content;
    desktop.store.put_binary_blob(&edit).unwrap();
    let mut cache = witness_cache(&desktop.root).await;
    dohc_engine_sync::apply_ydoc_envelope(
        &mut desktop.store,
        &mut cache,
        &dohc_engine_sync::ReplicationEnvelope {
            relay_seq: Some(2),
            ..ydoc_row("host", &edit, &claim, WINDOW_PATH, false)
        },
        &NoFaults,
        &leases,
    )
    .unwrap();
    let sha = hex_sha256(text.as_bytes());
    desktop
        .store
        .read_with(|conn| {
            dohc_engine_storage::text::insert(conn, &sha, text.len() as i64, &text, false)
        })
        .unwrap();
    let mut save = host_write(
        &desktop.store,
        &binding,
        "host",
        &format!("moment-ydoc-{}", "a".repeat(64)),
        &sha,
    );
    save.origin_seq = 1;
    save.relay_seq = Some(3);
    dohc_engine_sync::apply_replication_envelope(
        &mut desktop.store,
        &mut cache,
        &save,
        &NoFaults,
        &leases,
    )
    .unwrap();
    assert_eq!(
        desktop
            .store
            .table_row_count("ydoc_pending_artifacts")
            .unwrap(),
        1
    );
    let enroll = || async {
        let OwnerEnrollmentPreparation::Capture { captured } = desktop
            .actor
            .owner_ydoc_prepare_enrollment(
                binding.clone(),
                "relay".into(),
                false,
                CancellationToken::new(),
                Arc::new(()),
            )
            .await
            .unwrap()
            .unwrap()
        else {
            panic!("not yet enrolled")
        };
        desktop
            .actor
            .owner_ydoc_enroll(
                "workspace".into(),
                OwnerEnrollmentInput {
                    binding: binding.clone(),
                    relay_database_namespace: "relay".into(),
                    captured,
                    journal_cursor: 1,
                    checkpoint: host.encode_full_state(),
                    host_vector: host.encode_state_vector(),
                    recovery: false,
                },
                leases.clone(),
                dohc_engine_collab::OwnerOutboxLimits {
                    max_pending_bytes: 1_000_000,
                    max_pending_age_ms: 60_000,
                },
                100,
                CancellationToken::new(),
                Arc::new(()),
            )
            .await
            .unwrap()
    };
    assert!(matches!(
        enroll().await,
        Err(dohc_engine_collab::OwnerOutboxError::ParentMismatch)
    ));
    assert_ne!(desktop.file(), text);
    desktop
        .actor
        .ydoc_resync(
            window_key(),
            Some(claim.clone()),
            CancellationToken::new(),
            None,
        )
        .await
        .unwrap();
    desktop
        .actor
        .ydoc_write_owed(
            window_key(),
            dohc_engine_runtime::actor::YdocCloseMaterialization {
                root_dir: desktop.root.path().to_owned(),
                self_writes: Arc::new(()),
            },
            101,
        )
        .await
        .unwrap();
    assert_eq!(desktop.file(), text);
    for table in ["ydoc_deferred_updates", "ydoc_pending_artifacts"] {
        assert_eq!(desktop.store.table_row_count(table).unwrap(), 0, "{table}");
    }
    assert_eq!(enroll().await.unwrap().accepted_cursor, 1);
    desktop.close().await;
}
