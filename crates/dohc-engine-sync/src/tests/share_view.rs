use super::*;

#[test]
fn received_collection_projection_reads_pulls_incrementally_without_owner_side_effects() {
    use dohc_engine_domain::{
        CollectionProjection, CollectionQuery, get_collection, get_collection_record,
        list_collections, project_collections_in_tx, query_collection_records,
    };
    for access in [ShareAccess::Edit, ShareAccess::View] {
        let (_scratch, _path, mut engine) = open_store();
        let schema = b"name: Tasks\nfields:\n  Title:\n    type: text\n".to_vec();
        let record_id = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let first = format!("---\nid: {record_id}\nTitle: First\n---\nBody\n").into_bytes();
        let second = format!("---\nid: {record_id}\nTitle: Second\n---\nBody\n").into_bytes();
        let unadopted = b"---\nTitle: No owner id yet\n---\n".to_vec();
        let automations = b"version: 1\nautomations:\n  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Ran\n".to_vec();
        let hash = dohc_engine_storage::hex_sha256;
        let client = RelaySyncClient::new(
            PagedShareRelay::new(
                [],
                [
                    (
                        0,
                        ShareViewResponse {
                            reach_signatures: None,
                            work_references: Vec::new(),
                            next_reference_after: None,
                            reference_has_more: false,
                            ops: vec![
                                share_view_write_op(
                                    0,
                                    "docs/tasks/collection.yaml",
                                    &hash(&schema),
                                ),
                                share_view_write_op(1, "docs/tasks/a.md", &hash(&first)),
                                share_view_write_op(
                                    2,
                                    "docs/tasks/unadopted.md",
                                    &hash(&unadopted),
                                ),
                                share_view_write_op(
                                    3,
                                    "docs/tasks/automations.yaml",
                                    &hash(&automations),
                                ),
                                share_view_write_op(4, "private/collection.yaml", &hash(&schema)),
                            ],
                            next_cursor: 5,
                            has_more: false,
                        },
                    ),
                    (
                        5,
                        ShareViewResponse {
                            reach_signatures: None,
                            work_references: Vec::new(),
                            next_reference_after: None,
                            reference_has_more: false,
                            ops: vec![share_view_write_op(5, "docs/tasks/a.md", &hash(&second))],
                            next_cursor: 6,
                            has_more: false,
                        },
                    ),
                ],
            )
            .with_view_blobs(
                [schema, first, second, unadopted, automations]
                    .into_iter()
                    .map(|bytes| (hash(&bytes), bytes)),
            ),
        );
        let grant = ShareGrant {
            reach: None,
            scope: crate::ShareScope::Paths(vec!["docs".to_owned()]),
            version_id: None,
            access,
        };
        let mut projection = CollectionProjection::default();
        for (expected_title, expected_paths) in [
            (
                "First",
                vec![
                    "docs/tasks/a.md",
                    "docs/tasks/collection.yaml",
                    "docs/tasks/unadopted.md",
                ],
            ),
            ("Second", vec!["docs/tasks/a.md"]),
        ] {
            let mut pull = client
                .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
                .unwrap();
            if expected_title == "First" {
                // A crash here leaves snapshots but no cursor. A new worker must
                // not bind records before the shared indexing guard exists.
                let TxnOutcome::Committed((next, paths)) = engine
                    .write_with(&NoFaults, |tx| {
                        project_collections_in_tx(tx, "ws", "main", projection)
                    })
                    .unwrap()
                else {
                    panic!("projection crashed")
                };
                projection = next;
                assert!(paths.is_empty());
                engine
                    .read_with(|conn| {
                        assert_eq!(
                            conn.query_row("SELECT count(*) FROM collection_records", [], |row| {
                                row.get::<_, i64>(0)
                            })?,
                            0
                        );
                        Ok::<_, rusqlite::Error>(())
                    })
                    .unwrap();
                pull = client
                    .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
                    .unwrap();
                assert_eq!(pull.applied, 0);
                assert!(!pull.changed_paths.is_empty());
            }
            client
                .commit_share_view_cursor(&mut engine, "ws", &pull.pending_cursor, &NoFaults)
                .unwrap();
            let moment_count: i64 = engine
                .read_with(|conn| {
                    conn.query_row("SELECT count(*) FROM moments", [], |row| row.get(0))
                })
                .unwrap();
            let outcome = engine
                .write_with(&NoFaults, |tx| {
                    project_collections_in_tx(tx, "ws", "main", projection)
                })
                .unwrap();
            let TxnOutcome::Committed((next, paths)) = outcome else {
                panic!("projection crashed")
            };
            projection = next;
            assert_eq!(paths, expected_paths);
            engine
                .read_with(|conn| -> Result<(), dohc_engine_domain::DomainError> {
                    let listed = list_collections(conn, "ws", 100, None)?;
                    assert_eq!(listed.collections.len(), 1);
                    assert_eq!(listed.collections[0].path, "docs/tasks");
                    let collection = get_collection(conn, "ws", "docs/tasks")?.unwrap();
                    assert_eq!(collection.schema.fields.len(), 1);
                    let record =
                        get_collection_record(conn, "ws", "docs/tasks", record_id, 100, None)?
                            .unwrap();
                    assert!(record.history.is_empty());
                    let queried = query_collection_records(
                        conn,
                        "ws",
                        "docs/tasks",
                        &CollectionQuery::default(),
                    )?
                    .unwrap();
                    assert_eq!(queried.records.len(), 1);
                    assert_eq!(
                        queried.records[0]
                            .values
                            .iter()
                            .find(|field| field.field == "Title")
                            .unwrap()
                            .value,
                        json!(expected_title)
                    );
                    Ok(())
                })
                .unwrap();
            engine.read_with(|conn| -> Result<(), rusqlite::Error> {
                for table in ["automation_claims", "collection_field_history"] {
                    let count: i64 = conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0))?;
                    assert_eq!(count, 0, "projection created {table}");
                }
                assert_eq!(conn.query_row("SELECT count(*) FROM moments", [], |row| row.get::<_, i64>(0))?, moment_count);
                assert_eq!(conn.query_row("SELECT count(*) FROM collection_records WHERE adoption_state<>'adopted'", [], |row| row.get::<_, i64>(0))?, 0);
                Ok(())
            }).unwrap();
            let TxnOutcome::Committed((next, unchanged)) = engine
                .write_with(&NoFaults, |tx| {
                    project_collections_in_tx(tx, "ws", "main", projection)
                })
                .unwrap()
            else {
                panic!("projection crashed")
            };
            projection = next;
            assert!(unchanged.is_empty());
        }
        let TxnOutcome::Committed((_, rebuilt)) = engine
            .write_with(&NoFaults, |tx| {
                project_collections_in_tx(tx, "ws", "main", CollectionProjection::default())
            })
            .unwrap()
        else {
            panic!("projection crashed")
        };
        assert!(!rebuilt.is_empty());
    }
}

#[test]
fn share_view_secondary_path_out_of_boundary_is_rejected() {
    let (_scratch, _path, mut engine) = open_store();
    let boundary = ShareBoundary {
        share_id: "share-view".to_owned(),
        surface: ShareSurface::ShareView,
        channel_wire_id: None,
        granted: Some(ShareGrant {
            reach: None,
            scope: crate::ShareScope::Paths(vec!["shared/docs".to_owned()]),
            version_id: None,
            access: ShareAccess::View,
        }),
    };
    let crossing = envelope(
        "view-paths",
        0,
        "moment.append",
        json!({
            "versionId": "main",
            "path": "shared/docs/a.md",
            "payloadAfterPath": "outside/b.md"
        }),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &boundary, &crossing, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
    let inside = envelope(
        "view-paths",
        0,
        "moment.append",
        json!({
            "versionId": "main",
            "path": "shared/docs/a.md",
            "payloadAfterPath": "shared/docs/b.md"
        }),
    );
    assert!(matches!(
        apply_shared_envelope(&mut engine, &boundary, &inside, &NoFaults),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
}

fn share_view_write_op(seq: i64, path: &str, sha256: &str) -> ShareReplicationEnvelope {
    ShareReplicationEnvelope {
        relay_seq: None,
        origin_id: "peer".to_owned(),
        origin_seq: seq,
        op_kind: "moment.append".to_owned(),
        payload: json!({
            "versionId": "main",
            "operation": "write",
            "path": path,
            "payloadAfterPath": path,
            "payloadAfterBlobSha256": sha256,
            "payloadAfterContentKind": "text"
        }),
        recorded_at_ms: 10 + seq,
    }
}

/// The same served write, on the version a share pinned. A version share's
/// served moments name that version, never `main` — the relay's
/// `targetVersionId` decides which, and this mirrors it in the fixture.
fn share_view_write_op_on(
    seq: i64,
    path: &str,
    sha256: &str,
    version_id: &str,
) -> ShareReplicationEnvelope {
    let mut op = share_view_write_op(seq, path, sha256);
    op.payload["versionId"] = json!(version_id);
    op
}

/// The version rule on the PRODUCTION path. `pull_share_view` carries the
/// pinned grant into the boundary, so a relay that serves a moment from a
/// lineage the grant never named is refused before replay: nothing lands, and
/// the moment's blob is never requested. The boundary unit tests prove the
/// refusal; this proves the pull runs it.
#[test]
fn share_view_pull_refuses_a_moment_from_an_ungranted_version_before_requesting_its_blob() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let granted_body = b"granted lineage body".to_vec();
    let ungranted_body = b"ungranted lineage body".to_vec();
    let granted_sha = dohc_engine_storage::hex_sha256(&granted_body);
    let ungranted_sha = dohc_engine_storage::hex_sha256(&ungranted_body);
    let granted_op = share_view_write_op_on(0, "docs/granted.md", &granted_sha, "version-granted");
    let ungranted_op =
        share_view_write_op_on(1, "docs/ungranted.md", &ungranted_sha, "version-other");
    let client = RelaySyncClient::new(
        PagedShareRelay::new(
            [],
            [(
                0,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![granted_op, ungranted_op],
                    next_cursor: 2,
                    has_more: false,
                },
            )],
        )
        .with_view_blobs([
            (granted_sha.clone(), granted_body),
            (ungranted_sha, ungranted_body),
        ]),
    );

    let outcome = client
        .pull_share_view(
            &mut engine,
            "ws",
            "share",
            &version_grant(["docs"], "version-granted"),
            &NoFaults,
        )
        .expect("an ungranted lineage is skipped, not fatal");

    assert_eq!(
        *client
            .transport()
            .share_blob_calls
            .lock()
            .expect("share blob calls"),
        [granted_sha],
        "a pull that does not carry the pinned version downloads the ungranted lineage's blob"
    );
    assert_eq!(
        (outcome.fetched, outcome.applied, outcome.skipped),
        (2, 1, 1),
        "the granted version's moment applies and the other lineage is counted as skipped"
    );
    assert_eq!(
        outcome
            .changed_paths
            .iter()
            .map(|changed| changed.path.as_str())
            .collect::<Vec<_>>(),
        ["docs/granted.md"],
        "the ungranted lineage's moment is replayed into the local view"
    );
    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", "docs/ungranted.md")
            .expect("share-view path read is answerable"),
        None,
        "the ungranted lineage lands in the recipient's shared view"
    );
}

/// The secret-path refusal itself is proven at the enforcement function by
/// `share_view_and_shared_channel_fail_closed_outside_boundary`. What this
/// proves is the wiring: `pull_share_view` turns that refusal into a skip
/// before replay, so a misbehaving relay never gets the blob requested and no
/// secret plaintext lands.
#[test]
fn share_view_pull_skips_a_secret_path_write_before_requesting_its_blob() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let tracked = b"tracked body".to_vec();
    let secret = b"AWS_SECRET_ACCESS_KEY=hunter2".to_vec();
    let tracked_sha = dohc_engine_storage::hex_sha256(&tracked);
    let secret_sha = dohc_engine_storage::hex_sha256(&secret);
    let client = RelaySyncClient::new(
        PagedShareRelay::new(
            [],
            [(
                0,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![
                        share_view_write_op(0, "docs/a.md", &tracked_sha),
                        share_view_write_op(1, "app/.env", &secret_sha),
                    ],
                    next_cursor: 2,
                    has_more: false,
                },
            )],
        )
        .with_view_blobs([(tracked_sha.clone(), tracked), (secret_sha, secret)]),
    );

    // Both paths sit inside the grant, so only the secret classification can
    // refuse `app/.env`.
    let result = client.pull_share_view(
        &mut engine,
        "ws",
        "share",
        &tracked_grant(["docs", "app"]),
        &NoFaults,
    );

    // Nothing landed. Two independent floors say so — the boundary refusal
    // here, and `write_text`'s storable-path floor in `store.rs` — so this
    // fires only when both regress.
    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", "app/.env")
            .expect("secret path read is answerable"),
        None,
        "losing the boundary refusal AND store.rs's storable floor lands secret plaintext on the read surface"
    );
    // And the blob was never even asked for. Replay downloads it before the
    // storable floor refuses the path, so a swallowed refusal discloses the
    // secret bytes to the client even though nothing lands. Asserted before
    // the outcome so this disclosure, not the later error, is what fails.
    assert_eq!(
        *client
            .transport()
            .share_blob_calls
            .lock()
            .expect("share blob calls"),
        [tracked_sha],
        "continuing into replay after the boundary refusal downloads the secret blob"
    );
    let outcome = result.expect("a secret op is skipped, not fatal");
    assert_eq!(
        (outcome.fetched, outcome.applied, outcome.skipped),
        (2, 1, 1),
        "the tracked op applies and the secret one is counted as skipped"
    );
    assert_eq!(
        outcome
            .changed_paths
            .iter()
            .map(|changed| changed.path.as_str())
            .collect::<Vec<_>>(),
        ["docs/a.md"]
    );
}

/// A path grant that follows the workspace's main version — what a recipient
/// pins for every share except a version share.
fn tracked_grant<'a>(paths: impl IntoIterator<Item = &'a str>) -> ShareGrant {
    ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(paths.into_iter().map(str::to_owned).collect()),
        version_id: None,
        access: ShareAccess::View,
    }
}

/// A version grant. NO paths selects every tracked path here — and only here,
/// because the relay serves nothing through a selector with neither dimension.
fn version_grant<'a>(paths: impl IntoIterator<Item = &'a str>, version_id: &str) -> ShareGrant {
    ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(paths.into_iter().map(str::to_owned).collect()),
        version_id: Some(version_id.to_owned()),
        access: ShareAccess::View,
    }
}

fn share_view_binary_write_op(seq: i64, path: &str, sha256: &str) -> ShareReplicationEnvelope {
    ShareReplicationEnvelope {
        relay_seq: None,
        origin_id: "peer".to_owned(),
        origin_seq: seq,
        op_kind: "moment.append".to_owned(),
        payload: json!({
            // The version the grant below follows. A served moment names its
            // version, and the boundary refuses one that does not — without
            // this the op is skipped there and the ceiling under test is
            // never reached.
            "versionId": "main",
            "operation": "write",
            "path": path,
            "payloadAfterPath": path,
            "payloadAfterBlobSha256": sha256,
            "payloadAfterContentKind": "binary"
        }),
        recorded_at_ms: 10 + seq,
    }
}

#[test]
fn a_refused_shared_blob_does_not_freeze_the_share() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let (constraint, limit_bytes) = blob_ceiling(BlobKind::Binary);

    let over_cap = vec![9u8; limit_bytes + 1];
    let over_cap_sha = dohc_engine_storage::hex_sha256(&over_cap);
    let later = b"the update behind the refused one".to_vec();
    let later_sha = dohc_engine_storage::hex_sha256(&later);
    let client = RelaySyncClient::new(
        PagedShareRelay::new(
            [],
            [(
                0,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![
                        share_view_binary_write_op(0, "docs/over-cap.bin", &over_cap_sha),
                        share_view_write_op(1, "docs/later.md", &later_sha),
                    ],
                    next_cursor: 2,
                    has_more: false,
                },
            )],
        )
        .with_view_blobs([(over_cap_sha.clone(), over_cap), (later_sha, later)]),
    );

    let outcome = client
        .pull_share_view(
            &mut engine,
            "ws",
            "share",
            &tracked_grant(["docs"]),
            &NoFaults,
        )
        .expect("one refused blob aborts the pull and freezes the share");
    assert_eq!(
        (outcome.fetched, outcome.applied, outcome.skipped),
        (2, 1, 1)
    );
    assert_eq!(
        outcome.pending_cursor.cursor, 2,
        "the cursor stalls on the refused op and the share never moves"
    );
    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", "docs/later.md")
            .expect("share-view path read is answerable")
            .map(|snapshot| snapshot.text),
        Some("the update behind the refused one".to_owned()),
        "the op behind the refused one never arrives"
    );
    assert!(
        !engine
            .has_binary_blob(&over_cap_sha)
            .expect("binary blob presence"),
        "the skipped blob must not persist"
    );
    // Advancing must not make the skip silent. The refusal names the op it
    // dropped and keeps the constraint, the limit, the unit and the observed
    // usage — the recipient is told what it will never receive.
    assert_eq!(
        outcome
            .refusals
            .iter()
            .map(|refusal| (
                refusal.origin_id.as_str(),
                refusal.origin_seq,
                refusal.op_kind.as_str(),
                refusal.code,
                refusal.detail.as_str()
            ))
            .collect::<Vec<_>>(),
        [(
            "peer",
            0,
            "moment.append",
            "share-blob-over-ceiling",
            format!(
                "shared blob exceeds {constraint}: limit {limit_bytes} bytes, observed {} bytes — docs/over-cap.bin",
                limit_bytes + 1
            )
            .as_str()
        )],
        "the skip is counted but the reason never reaches the recipient"
    );
}

fn share_view_chat_fixture() -> (ScratchDir, std::path::PathBuf, EngineStore, ShareBoundary) {
    let (scratch, path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    seed_text_head(&mut engine, "object-in", "shared/docs/in.md", "inside");
    seed_text_head(&mut engine, "object-out", "private/out.md", "outside");
    let boundary = ShareBoundary {
        share_id: "share-view".to_owned(),
        surface: ShareSurface::ShareView,
        channel_wire_id: None,
        granted: Some(ShareGrant {
            reach: None,
            scope: crate::ShareScope::Paths(vec!["shared/docs".to_owned()]),
            version_id: None,
            access: crate::ShareAccess::Comment,
        }),
    };
    (scratch, path, engine, boundary)
}

fn thread_message(seq: i64, thread_id: &str, message_id: &str) -> ReplicationEnvelope {
    envelope(
        "granter",
        seq,
        "chat.message.append",
        json!({
            "messageId": message_id,
            "threadId": thread_id,
            "authorKind": "human",
            "authorDisplayName": "Granter",
            "authorUserId": "granter-user",
            "body": "hello",
            "createdAtMs": 200,
        }),
    )
}

#[test]
fn share_view_refuses_a_thread_scoped_op_whose_thread_is_unknown_or_out_of_grant() {
    let (_scratch, _path, mut engine, boundary) = share_view_chat_fixture();
    // Unknown locally: the four thread-scoped kinds carry no file of their
    // own, so an unresolved thread is the boundary's answer, not a guess.
    assert!(matches!(
        apply_shared_envelope(
            &mut engine,
            &boundary,
            &thread_message(0, "thread-nowhere", "m"),
            &NoFaults
        ),
        Err(SyncError::ShareBoundaryViolation)
    ));

    // Known locally, but bound to a file outside the grant. The thread row is
    // planted directly, because the boundary would never have placed it.
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id,linked_path_hint,linked_at_ms,channel_id) \
                 VALUES ('ws','thread-out','Outside',1,1,'object-out',NULL,1,NULL)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("plant thread");
    for (index, kind, payload) in [
        (
            0_i64,
            "chat.message.append",
            json!({"messageId":"m","threadId":"thread-out","authorKind":"human","authorDisplayName":"G","body":"x","createdAtMs":1}),
        ),
        (
            0,
            "chat.reaction.set",
            json!({"reactionId":"r","messageId":"m","threadId":"thread-out","emoji":"👍","authorId":"u","authorKind":"human","authorDisplayName":"U","state":"added","atMs":1}),
        ),
        (
            0,
            "chat.decision.set",
            json!({"threadId":"thread-out","messageId":"m","state":"open","atMs":1}),
        ),
        (
            0,
            "chat.attachment.add",
            json!({"attachmentId":"a","threadId":"thread-out","messageId":"m","targetKind":"file","createdAtMs":1}),
        ),
    ] {
        assert!(
            matches!(
                apply_shared_envelope(
                    &mut engine,
                    &boundary,
                    &envelope("granter", index, kind, payload),
                    &NoFaults
                ),
                Err(SyncError::ShareBoundaryViolation)
            ),
            "{kind} on an out-of-grant thread must be refused",
        );
    }
}

const SHARED_FILE: &str =
    "share-object:v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// One page of a share's log, as the relay serves it to a named recipient.
pub(super) fn view_page(
    ops: Vec<ShareReplicationEnvelope>,
    next_cursor: i64,
    has_more: bool,
) -> ShareViewResponse {
    ShareViewResponse {
        reach_signatures: None,
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops,
        next_cursor,
        has_more,
    }
}

fn served(
    origin: &str,
    seq: i64,
    kind: &str,
    payload: serde_json::Value,
) -> ShareReplicationEnvelope {
    ShareReplicationEnvelope {
        relay_seq: None,
        origin_id: origin.to_owned(),
        origin_seq: seq,
        op_kind: kind.to_owned(),
        payload,
        recorded_at_ms: 10 + seq,
    }
}

/// A View or Comment reader is served only a file's current version, so a file
/// saved after it was commented on comes after its comments: here on the next
/// page, under a new name, with a deleted comment and a personal agent's.
/// Once the file has been here and left, comments on it are refused.
#[test]
fn a_new_copy_keeps_the_comments_that_come_before_their_file() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let grant = ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(vec!["docs".to_owned()]),
        version_id: None,
        access: crate::ShareAccess::View,
    };
    let body = b"the plan, saved again".to_vec();
    let sha = dohc_engine_storage::hex_sha256(&body);
    let thread = |seq: i64, thread_id: &str, object: &str, path: &str| {
        served(
            "owner",
            seq,
            "chat.thread.create",
            json!({"threadId": thread_id, "title": "", "createdAtMs": 1, "linkedAtMs": 1,
                "linkedObjectId": object, "linkedPathHint": path}),
        )
    };
    let message = |seq: i64, thread_id: &str, message_id: &str| {
        served(
            "owner",
            seq,
            "chat.message.append",
            thread_message(seq, thread_id, message_id).payload,
        )
    };
    let away = SHARED_FILE.replace("0123", "aaaa");
    let mut file = share_view_write_op(9, "docs/renamed.md", &sha);
    file.payload["objectId"] = json!(SHARED_FILE);
    let mut deleted = file.clone();
    deleted.origin_seq = 11;
    deleted.payload["operation"] = json!("delete");
    deleted.payload["payloadBeforePath"] = json!("docs/renamed.md");
    deleted.payload["payloadBeforeBlobSha256"] = json!(sha);
    let agent = "p-aaaaaaaaaaaaaaaaaaaaaaaaaa";
    let client = RelaySyncClient::new(
        PagedShareRelay::new(
            [],
            [
                (
                    0,
                    view_page(
                        vec![
                            thread(0, "t", SHARED_FILE, "docs/plan.md"),
                            message(1, "t", "first"),
                            served(
                                "owner",
                                2,
                                "chat.message.tombstone",
                                json!({"messageId": "gone", "threadId": "t", "authorKind": "human",
                                    "authorDisplayName": "Granter", "createdAtMs": 2, "deletedAtMs": 9}),
                            ),
                            served(
                                &format!("relay:personal-agent:{agent}"),
                                0,
                                "chat.message.append",
                                json!({"messageId": "personal-message:reply", "threadId": "t",
                                    "authorKind": "agent", "authorDisplayName": "Helper",
                                    "authorOwnerDisplayName": "Granter", "authorUserId": "granter-user",
                                    "authorAgentId": agent, "agentConnectionId": "connection",
                                    "body": "from the agent", "createdAtMs": 3}),
                            ),
                            // A file that is never served, and one whose thread
                            // names no place this share gives.
                            thread(3, "t-away", &away, "docs/film.mov"),
                            message(4, "t-away", "about the film"),
                            thread(5, "t-private", &away, "private/plan.md"),
                            message(6, "t-private", "SECRET"),
                        ],
                        7,
                        true,
                    ),
                ),
                (
                    7,
                    view_page(
                        vec![
                            file,
                            message(10, "t", "after"),
                            deleted,
                            message(12, "t", "after the delete"),
                        ],
                        13,
                        false,
                    ),
                ),
            ],
        )
        .with_view_blobs([(sha, body)]),
    );

    let mut refused = Vec::new();
    loop {
        let pull = client
            .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
            .expect("share pull");
        refused.extend(pull.refusals.iter().map(|refusal| refusal.origin_seq));
        client
            .commit_share_view_cursor(&mut engine, "ws", &pull.pending_cursor, &NoFaults)
            .expect("commit cursor");
        if !pull.has_more {
            break;
        }
    }
    assert_eq!(
        refused,
        [5, 6, 12],
        "the thread outside the grant, and the comment on a file that has left"
    );
    for (id, expected) in [
        ("first", Some("hello")),
        ("personal-message:reply", Some("from the agent")),
        ("after", Some("hello")),
        ("about the film", Some("hello")),
        ("SECRET", None),
        ("after the delete", None),
    ] {
        assert_eq!(message_body(&engine, id).as_deref(), expected, "{id}");
    }

    let chats = LinkedChatStore::new(&mut engine);
    let on_file = chats
        .list_messages("ws", "t", 10, None)
        .expect("the thread's messages");
    assert_eq!(
        on_file
            .messages
            .iter()
            .map(|message| (message.message_id.as_str(), message.deleted_at_ms.is_some()))
            .collect::<Vec<_>>(),
        [
            ("first", false),
            ("gone", true),
            ("personal-message:reply", false),
            ("after", false),
        ],
        "in the order the owner's log has them",
    );
}

/// Comments follow the live files, so a share of one version, with or without
/// paths, takes none of them, as the relay's `takesFileComments` does. A share
/// of main takes those on its files.
#[test]
fn share_view_takes_file_comments_only_through_a_share_of_main() {
    let (_scratch, _path, mut engine, live) = share_view_chat_fixture();
    let pinned_to = |paths: Option<Vec<String>>| {
        let mut pinned = live.clone();
        if let Some(grant) = pinned.granted.as_mut() {
            grant.version_id = Some("v1".to_owned());
            if let Some(paths) = paths {
                grant.scope = crate::ShareScope::Paths(paths);
            }
        }
        pinned
    };
    let pinned = [pinned_to(None), pinned_to(Some(Vec::new()))];
    let thread = |seq: i64, thread_id: &str| {
        envelope(
            "granter",
            seq,
            "chat.thread.create",
            json!({
                "threadId": thread_id,
                "title": "About the file",
                "createdAtMs": 100,
                "linkedAtMs": 101,
                "linkedPath": "shared/docs/in.md",
            }),
        )
    };
    for pinned in &pinned {
        assert!(
            matches!(
                apply_shared_envelope(&mut engine, pinned, &thread(0, "thread-pinned"), &NoFaults),
                Err(SyncError::ShareBoundaryViolation)
            ),
            "a share of one version takes no comment on its files",
        );
    }
    apply_shared_envelope(&mut engine, &live, &thread(1, "thread-live"), &NoFaults)
        .expect("a share of main takes a comment on its files");

    // Ops on a comment thread this store holds on a granted file.
    let ops = [
        (
            2_i64,
            "chat.message.append",
            thread_message(2, "thread-live", "m-pinned").payload,
        ),
        (
            3,
            "chat.reaction.set",
            json!({"reactionId":"r","messageId":"m","threadId":"thread-live","emoji":"✅","authorId":"u","authorKind":"human","authorDisplayName":"U","state":"added","atMs":1}),
        ),
        (
            4,
            "chat.decision.set",
            json!({"threadId":"thread-live","messageId":"m","state":"open","atMs":1}),
        ),
    ];
    // A refused op leaves the peer's position where it was, so each shape
    // takes the same seqs.
    for pinned in &pinned {
        for (seq, kind, payload) in &ops {
            let op = envelope("granter", *seq, kind, payload.clone());
            assert!(
                matches!(
                    apply_shared_envelope(&mut engine, pinned, &op, &NoFaults),
                    Err(SyncError::ShareBoundaryViolation)
                ),
                "{kind} must not reach a file through a share of one version",
            );
        }
    }
    apply_shared_envelope(
        &mut engine,
        &live,
        &thread_message(5, "thread-live", "m-live"),
        &NoFaults,
    )
    .expect("a share of main takes a reply");
    assert_eq!(message_body(&engine, "m-pinned"), None);
    assert_eq!(message_body(&engine, "m-live").as_deref(), Some("hello"));
}

#[test]
fn share_view_never_carries_the_readers_own_state_or_any_other_chat_kind() {
    let (_scratch, _path, mut engine, boundary) = share_view_chat_fixture();
    for (kind, payload) in [
        (
            "chat.follow.set",
            json!({"ownerUserId":"u","targetKind":"thread","targetId":"thread-in","state":"following","atMs":1}),
        ),
        (
            "chat.feed.read.set",
            json!({"ownerUserId":"u","lastSeenCreatedAtMs":1,"lastSeenMessageId":"m","atMs":1}),
        ),
        (
            "chat.thread.read.set",
            json!({"accountUserId":"u","threadId":"thread-in","lastReadCreatedAtMs":1,"lastReadMessageId":"m","atMs":1}),
        ),
        (
            "chat.channel.create",
            json!({"channelId":"c","name":"General","slug":"general","kind":"channel","createdAtMs":1,"wireId":"wire"}),
        ),
    ] {
        assert!(
            matches!(
                apply_shared_envelope(
                    &mut engine,
                    &boundary,
                    &envelope("granter", 0, kind, payload),
                    &NoFaults
                ),
                Err(SyncError::ShareBoundaryViolation)
            ),
            "{kind} must never cross a file share",
        );
    }
}

fn seed_share_view_cursor(engine: &mut EngineStore, share_id: &str) {
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO share_view_cursors (workspace_id,share_id,cursor) \
                 VALUES ('ws',?1,'3')",
                [share_id],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .expect("share view cursor");
}
fn record(engine: &mut EngineStore, origin_id: &str) -> ShareViewIdentityOutcome {
    match record_share_view_identity(
        engine,
        "ws",
        ShareViewIdentity {
            origin_id,
            replication_epoch: "epoch-share",
            stream_identity: "stream-share",
        },
        1_000,
        &NoFaults,
    )
    .expect("record share view identity")
    {
        TxnOutcome::Committed(outcome) => outcome,
        TxnOutcome::Crashed { .. } => panic!("recording crashed"),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum JournalLane {
    Owner,
    EditShare,
    Local,
}

fn journal_lane_store(lane: JournalLane) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    if lane == JournalLane::EditShare {
        seed_share_view_cursor(&mut engine, "share-journal");
        assert_eq!(
            record(&mut engine, "local"),
            ShareViewIdentityOutcome::Recorded
        );
    } else {
        adopt_join_identity(
            &mut engine,
            "ws",
            "local",
            "epoch-share",
            "stream-share",
            1_000,
            &NoFaults,
        )
        .expect("identity");
        if lane == JournalLane::Owner {
            crate::cursor::write_pushed_seq(
                &mut engine,
                "ws",
                "local",
                -1,
                &NoFaults,
                &NoLiveLeases,
                1_001,
            )
            .expect("owner relay position");
        }
    }
    (scratch, path, engine)
}

fn local_lane_ops(engine: &EngineStore, kind: &str) -> Vec<ReplicationEnvelope> {
    list_replication_ops(engine, "ws", "local", -1, MAX_PULL_OPS)
        .expect("local operations")
        .into_iter()
        .filter(|op| op.op_kind == kind)
        .collect()
}

fn journal_lane_conflict(
    engine: &mut EngineStore,
) -> crate::conflict_resolve_v1::BuiltConflictResolveV1 {
    use crate::conflict_resolve_v1::*;

    let current = "current";
    let result = "result";
    let current_sha = dohc_engine_storage::hex_sha256(current.as_bytes());
    let result_sha = dohc_engine_storage::hex_sha256(result.as_bytes());
    engine
        .write_with(&NoFaults, |tx| {
            for (sha, text) in [(&current_sha, current), (&result_sha, result)] {
                tx.execute(
                    "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![sha, text.len() as i64, text],
                )
                .map_err(SyncError::persist)?;
            }
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let head = |moment: &str, sha: &str, text: &str, at_ms| {
        HeadV1::Present(PresentHeadV1 {
            path_ref: 0,
            object_id: "object-conflict".to_owned(),
            latest_moment_id: moment.to_owned(),
            content_kind: HeadContentKindV1::Text,
            blob_sha256: sha.to_owned(),
            byte_length: text.len() as i64,
            updated_at_ms: at_ms,
        })
    };
    build_conflict_resolve_v1(ConflictResolveV1 {
        workspace_id: "ws".to_owned(),
        conflict_id: "conflict-journal".to_owned(),
        chosen_from: ResolveChoiceV1::Incoming,
        resolution: ResolutionV1::AppliedIncoming,
        target_version_id: "main".to_owned(),
        source_version_id: "peer-main".to_owned(),
        paths: vec!["shared/docs/conflict.md".to_owned()],
        current: head("moment-current", &current_sha, current, 10),
        incoming: head("moment-incoming", &result_sha, result, 20),
        result: head("moment-result", &result_sha, result, 30),
        effect_context: EffectContextV1 {
            recorded_at_ms: 30,
            metadata: MetadataV1 {
                origin: "api".to_owned(),
                summary: None,
                correlation_id: None,
            },
            author: None,
            current_object_created_at_ms: Some(1),
            result_object_created_at_ms: Some(1),
        },
        effects: vec![EffectV1 {
            kind: EffectKindV1::Write,
            moment_id: "moment-result".to_owned(),
            payload_sha256: String::new(),
        }],
        lineage_transition: None,
        exported_before: None,
    })
    .expect("validated conflict carrier")
}

#[test]
fn origination_and_conflict_outbox_wait_for_owner_contact_not_a_share_cursor() {
    use dohc_engine_collab::{
        ContentKind, DocKey, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
    };

    for lane in [
        JournalLane::Owner,
        JournalLane::EditShare,
        JournalLane::Local,
    ] {
        for first_contact_is_push in [false, true] {
            let (_scratch, database, mut engine) = journal_lane_store(lane);
            let path = "shared/docs/unclaimed.md";
            seed_text_head(&mut engine, "object-unclaimed", path, "draft");
            let key = DocKey::new("ws", "main", "object-unclaimed").unwrap();
            let doc = Ydoc::wire();
            let update = doc.plaintext_insert(0, "draft");
            dohc_engine_collab::record_local_update(
                &mut engine,
                &mut WriterDocCache::new(),
                &key,
                &update,
                LocalAppend {
                    marker: Some(MarkerCreation {
                        path: Some(path),
                        content_kind: ContentKind::Plaintext,
                        regime: Regime::LocalOnly,
                    }),
                    ..Default::default()
                },
                &NoFaults,
                1_100,
                |_, _, _| Ok(()),
            )
            .unwrap();
            let outcome = engine
                .write_with(&NoFaults, |tx| {
                    originate_ydoc_base_in_tx(tx, &key, path, None, None, 1_200)
                })
                .unwrap();
            assert!(
                matches!(
                    outcome,
                    TxnOutcome::Committed(BaseOrigination::Originated { .. })
                ) == (lane == JournalLane::Owner)
            );
            if lane != JournalLane::Owner {
                assert_eq!(outcome, TxnOutcome::Committed(BaseOrigination::NothingToDo));
            }
            let built = journal_lane_conflict(&mut engine);
            let fault = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
            assert!(matches!(
                engine
                    .write_with(fault.as_ref(), |tx| {
                        crate::conflict_outbox::persist_local_conflict_resolve_v1_in_tx(
                            tx, &built, 0,
                        )
                    })
                    .unwrap(),
                TxnOutcome::Crashed { committed: true }
            ));
            drop(engine);
            let mut engine = EngineStore::open(&database, 1_300).unwrap();
            let pending = |engine: &EngineStore| {
                engine
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT COUNT(*) FROM replication_pending_conflict_bundles WHERE workspace_id='ws'",
                        [],
                        |row| row.get::<_, i64>(0),
                    )
                })
                .unwrap()
            };
            assert_eq!(pending(&engine), i64::from(lane != JournalLane::Owner));
            assert_eq!(
                local_lane_ops(&engine, "conflict.resolve").len(),
                usize::from(lane == JournalLane::Owner)
            );
            commit_share_cursor(
                &mut engine,
                "ws",
                &ShareCursor {
                    kind: CursorKind::ShareView,
                    share_id: "share-journal".to_owned(),
                    cursor: 7,
                },
                &NoFaults,
            )
            .unwrap();
            assert_eq!(pending(&engine), i64::from(lane != JournalLane::Owner));
            assert_eq!(
                local_lane_ops(&engine, "ydoc.update").len(),
                usize::from(lane == JournalLane::Owner)
            );
            assert_eq!(
                local_lane_ops(&engine, "conflict.resolve").len(),
                usize::from(lane == JournalLane::Owner)
            );
            if lane != JournalLane::Owner {
                assert!(local_lane_ops(&engine, "moment.append").is_empty());
                let marker = engine
                    .read_with(|conn| dohc_engine_collab::read_marker_in(conn, &key))
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    marker.lineage_claim_status,
                    dohc_engine_collab::LineageClaimStatus::Unclaimed
                );
            }
            let owner_cursor = RelayCursor {
                cursor: 5,
                replication_epoch: "epoch-share".to_owned(),
                stream_identity: "stream-share".to_owned(),
                bootstrap_complete: true,
                settlement_report_id: None,
                ordinary_pull: None,
            };
            let fault = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
            let contact = if first_contact_is_push {
                crate::cursor::write_pushed_seq(
                    &mut engine,
                    "ws",
                    "local",
                    -1,
                    fault.as_ref(),
                    &NoLiveLeases,
                    1_400,
                )
                .map(|outcome| matches!(outcome, TxnOutcome::Crashed { committed: true }))
            } else {
                commit_relay_cursor(
                    &mut engine,
                    "ws",
                    &owner_cursor,
                    fault.as_ref(),
                    &NoLiveLeases,
                    1_400,
                )
                .map(|outcome| matches!(outcome, TxnOutcome::Crashed { committed: true }))
            };
            assert!(contact.expect("owner contact"));
            drop(engine);
            let mut engine = EngineStore::open(&database, 1_500).unwrap();
            if first_contact_is_push {
                assert!(read_relay_cursor(&engine, "ws").unwrap().is_none());
            } else {
                assert_eq!(read_relay_cursor(&engine, "ws").unwrap().unwrap().cursor, 5);
            }
            assert_eq!(
                read_share_cursor(&engine, "ws", "share-journal", CursorKind::ShareView).unwrap(),
                7
            );
            assert_eq!(pending(&engine), 0);
            let bases = local_lane_ops(&engine, "ydoc.update");
            assert_eq!(bases.len(), 1);
            let resolves = local_lane_ops(&engine, "conflict.resolve");
            let shadows = local_lane_ops(&engine, "moment.append");
            assert_eq!(resolves.len(), 1);
            assert_eq!(shadows.len(), 1);
            assert_eq!(shadows[0].origin_seq, resolves[0].origin_seq + 1);
            assert_eq!(bases[0].payload["isBaseState"], true);
            assert_eq!(resolves[0].payload, built.value);
            assert_eq!(shadows[0].payload, built.validated.shadows[0]);
            let before = list_replication_ops(&engine, "ws", "local", -1, MAX_PULL_OPS).unwrap();
            commit_relay_cursor(
                &mut engine,
                "ws",
                &owner_cursor,
                &NoFaults,
                &NoLiveLeases,
                1_600,
            )
            .unwrap();
            assert_eq!(
                list_replication_ops(&engine, "ws", "local", -1, MAX_PULL_OPS).unwrap(),
                before
            );
        }
    }
}

#[test]
fn recovered_share_file_moment_survives_restart_and_submits_within_its_grant() {
    use crate::ydoc_recovery::{RecoveryEnvelopeBinding, recover_lineage_in_tx};
    use dohc_engine_collab::{DocKey, Ydoc};

    for lane in [
        JournalLane::Owner,
        JournalLane::EditShare,
        JournalLane::Local,
    ] {
        for (point, committed) in [
            (FaultPoint::StorageBeforePersist, false),
            (FaultPoint::StorageAfterCommitBeforeAck, true),
        ] {
            let (_scratch, database, mut engine) = journal_lane_store(lane);
            let key = DocKey::new("ws", "main", "object-recovery").unwrap();
            let losing_doc = Ydoc::wire();
            losing_doc.plaintext_insert(0, "saved draft");
            let losing = engine
                .put_binary_blob(&losing_doc.encode_full_state())
                .unwrap();
            let incoming_doc = Ydoc::wire();
            incoming_doc.plaintext_insert(0, "remote winner");
            let incoming = engine
                .put_binary_blob(&incoming_doc.encode_full_state())
                .unwrap();
            let binding = RecoveryEnvelopeBinding {
                content_kind: "plaintext",
                update_blob_sha256: &incoming,
                lineage_claim_id: &incoming,
                is_base_state: true,
            };
            let recover =
                |engine: &mut EngineStore, faults: &dyn dohc_engine_storage::FaultInjector| {
                    engine.write_with(faults, |tx| {
                        recover_lineage_in_tx(
                            tx,
                            &key,
                            "shared/docs/draft.md",
                            binding.clone(),
                            &losing,
                            "saved draft",
                            None,
                            "remote",
                            0,
                            1_200,
                            None,
                        )
                    })
                };
            let fault = ScriptedFaults::crash_at(point);
            assert!(matches!(recover(&mut engine, fault.as_ref()).unwrap(),
                TxnOutcome::Crashed { committed: actual } if actual == committed));
            drop(engine);
            let mut engine = EngineStore::open(&database, 1_300).unwrap();
            assert_eq!(
                local_lane_ops(&engine, "moment.append").len(),
                usize::from(committed && lane != JournalLane::Local)
            );
            let TxnOutcome::Committed(created) = recover(&mut engine, &NoFaults).unwrap() else {
                panic!("recovery retry crashed");
            };
            assert_eq!(
                recover(&mut engine, &NoFaults).unwrap(),
                TxnOutcome::Committed(created.clone())
            );
            let moments = local_lane_ops(&engine, "moment.append");
            assert_eq!(moments.len(), usize::from(lane != JournalLane::Local));
            assert!(local_lane_ops(&engine, "ydoc.update").is_empty());
            let counts: (i64, i64, i64) = engine
                .read_with(|conn| {
                    Ok::<_, rusqlite::Error>((
                        conn.query_row("SELECT COUNT(*) FROM ydoc_recovery_decisions", [], |r| {
                            r.get(0)
                        })?,
                        conn.query_row(
                            "SELECT COUNT(*) FROM moments WHERE moment_id=?1",
                            [&created.moment_id],
                            |r| r.get(0),
                        )?,
                        conn.query_row(
                            "SELECT COUNT(*) FROM materialization_jobs WHERE target_path=?1",
                            [&created.path],
                            |r| r.get(0),
                        )?,
                    ))
                })
                .unwrap();
            assert_eq!(counts, (1, 1, 1));
            let forged = engine.write_with(&NoFaults, |tx| {
                recover_lineage_in_tx(
                    tx,
                    &key,
                    "shared/docs/draft.md",
                    RecoveryEnvelopeBinding {
                        lineage_claim_id: &losing,
                        ..binding.clone()
                    },
                    &losing,
                    "saved draft",
                    None,
                    "remote",
                    0,
                    1_200,
                    None,
                )
            });
            assert!(matches!(forged, Err(SyncError::CoordinateDiverged)));
            if lane != JournalLane::EditShare {
                continue;
            }
            assert_eq!(moments[0].payload["momentId"], created.moment_id);
            let client = RelaySyncClient::new(PagedShareRelay::new([], []));
            for (share, grant) in [
                (
                    "outside",
                    ShareGrant {
                        reach: None,
                        scope: crate::ShareScope::Paths(vec!["private".to_owned()]),
                        version_id: None,
                        access: ShareAccess::Edit,
                    },
                ),
                (
                    "version",
                    ShareGrant {
                        reach: None,
                        scope: crate::ShareScope::Paths(vec![]),
                        version_id: Some("other".to_owned()),
                        access: ShareAccess::Edit,
                    },
                ),
            ] {
                assert_eq!(
                    client
                        .submit_share_proposal(
                            &mut engine,
                            "ws",
                            share,
                            &grant,
                            "excluded",
                            &NoFaults,
                            0
                        )
                        .unwrap()
                        .submitted,
                    0
                );
            }
            assert!(client.transport().proposal_calls.lock().unwrap().is_empty());
            let grant = share_proposal::proposal_grant(ShareAccess::Edit);
            let outcome = client
                .submit_share_proposal(
                    &mut engine,
                    "ws",
                    "share-journal",
                    &grant,
                    "recovered-submit",
                    &NoFaults,
                    0,
                )
                .unwrap();
            assert_eq!(outcome.submitted, 1);
            assert!(outcome.proposal_id.is_some());
            let submits = client.transport().proposal_submits.lock().unwrap();
            assert_eq!(submits.len(), 1);
            assert_eq!(submits[0].ops.len(), 1);
            let change = &submits[0].ops[0];
            assert_eq!(change.operation, "write");
            assert_eq!(change.based_on_path, None);
            assert_eq!(change.based_on_blob_sha256, None);
            assert_eq!(change.after_path.as_deref(), Some(created.path.as_str()));
            let sha = dohc_engine_storage::hex_sha256(b"saved draft");
            assert_eq!(change.after_blob_sha256.as_deref(), Some(sha.as_str()));
            assert_eq!(change.after_content_kind.as_deref(), Some("text"));
            assert_eq!(change.after_byte_length, Some(11));
            assert_eq!(
                client.transport().proposal_calls.lock().unwrap().as_slice(),
                [format!("blob:{sha}"), "submit".to_owned()]
            );
            assert_eq!(
                client.transport().blob_uploads.lock().unwrap()[0]
                    .bytes
                    .as_slice(),
                b"saved draft"
            );
            let scanned: i64 = engine.read_with(|conn| {
                conn.query_row(
                    "SELECT scanned_seq FROM share_proposal_push_state WHERE workspace_id='ws' AND share_id='share-journal'",
                    [], |row| row.get(0),
                )
            }).unwrap();
            assert_eq!(scanned, moments[0].origin_seq);
            drop(submits);
            drop(engine);
            let mut engine = EngineStore::open(&database, 1_400).unwrap();
            assert_eq!(
                client
                    .submit_share_proposal(
                        &mut engine,
                        "ws",
                        "share-journal",
                        &grant,
                        "recovered-again",
                        &NoFaults,
                        0
                    )
                    .unwrap()
                    .submitted,
                0
            );
            assert_eq!(client.transport().proposal_submits.lock().unwrap().len(), 1);
            assert!(local_lane_ops(&engine, "ydoc.update").is_empty());
        }
    }
}

fn received_rename_retry_preserves_recreated_source(fallback: bool, quit: bool) {
    for binary in [false, true] {
        let (_scratch, database, mut engine) = open_store();
        let token = format!("share-object:v1:{}", "e".repeat(64));
        let new_token = format!("share-object:v1:{}", "f".repeat(64));
        let body = b"source content".to_vec();
        let recreated = b"a different file at the old path".to_vec();
        let later = b"fetched after the rename and re-create".to_vec();
        let sha = dohc_engine_storage::hex_sha256(&body);
        let recreated_sha = dohc_engine_storage::hex_sha256(&recreated);
        let later_sha = dohc_engine_storage::hex_sha256(&later);
        let write = |seq, path, sha: &str, token: &str| {
            let mut op = if binary {
                share_view_binary_write_op(seq, path, sha)
            } else {
                share_view_write_op(seq, path, sha)
            };
            op.payload["objectId"] = json!(token);
            op
        };
        let mut rename = write(1, "docs/b.md", &sha, &token);
        rename.payload["operation"] = json!("rename");
        rename.payload["payloadBeforePath"] = json!("docs/a.md");
        let pages = [
            (
                0,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![write(0, "docs/a.md", &sha, &token)],
                    next_cursor: 1,
                    has_more: false,
                },
            ),
            (
                1,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![
                        rename,
                        write(2, "docs/a.md", &recreated_sha, &new_token),
                        share_view_write_op(3, "docs/later.md", &later_sha),
                    ],
                    next_cursor: 4,
                    has_more: false,
                },
            ),
            (
                4,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![],
                    next_cursor: 4,
                    has_more: false,
                },
            ),
        ];
        let blobs = [
            (sha.clone(), body),
            (recreated_sha.clone(), recreated),
            (later_sha.clone(), later),
        ];
        let client = RelaySyncClient::new(
            PagedShareRelay::new([], pages.clone()).with_view_blobs(blobs.clone()),
        );
        let grant = tracked_grant(["docs"]);
        let initial = client
            .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
            .unwrap();
        client
            .commit_share_view_cursor(&mut engine, "ws", &initial.pending_cursor, &NoFaults)
            .unwrap();
        if fallback {
            VersionedTextStore::new(&mut engine)
                .write_text(
                    &dohc_engine_domain::WriteText {
                        workspace_id: "ws".into(),
                        version_id: "main".into(),
                        object_id: token.clone(),
                        path: "docs/a.md".into(),
                        text: "unsubmitted recipient edit".into(),
                        moment_id: "local-edit".into(),
                        request_id: None,
                        metadata_origin: "user".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 10,
                    },
                    &NoFaults,
                )
                .unwrap();
        }
        if quit {
            client
                .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
                .unwrap();
            // Quit after replay, before publishing the returned cursor.
            drop(engine);
            engine = EngineStore::open(&database, 20).unwrap();
        } else {
            let failed = RelaySyncClient::new(
                PagedShareRelay::new([], pages)
                    .with_view_blobs(blobs)
                    .with_view_blob_errors([(later_sha, RelayError::InvalidResponse)]),
            );
            assert_eq!(
                failed
                    .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
                    .unwrap_err(),
                RelayError::InvalidResponse,
            );
        }
        let assert_heads = |engine: &EngineStore| {
            engine.read_with(|conn| {
                for (path, expected_token, expected_sha) in [
                    ("docs/a.md", &new_token, &recreated_sha),
                    ("docs/b.md", &token, &sha),
                ] {
                    let head: Option<(String, String)> = conn.query_row(
                        "SELECT a.object_id,CASE s.content_kind WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END
                         FROM path_aliases a JOIN snapshots s USING(workspace_id,version_id,object_id)
                         WHERE a.workspace_id='ws' AND a.version_id='main' AND a.path=?1",
                        [path], |row| Ok((row.get(0)?,row.get(1)?)),
                    ).optional()?;
                    assert_eq!(head, Some((expected_token.clone(), expected_sha.clone())), "{path}, binary={binary}, fallback={fallback}");
                }
                Ok::<_, rusqlite::Error>(())
            }).unwrap();
        };
        assert_heads(&engine);
        let retry = client
            .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
            .unwrap();
        assert_heads(&engine);
        assert_eq!(retry.applied, usize::from(!quit));
        assert_eq!(retry.skipped, 0);
        client
            .commit_share_view_cursor(&mut engine, "ws", &retry.pending_cursor, &NoFaults)
            .unwrap();
        assert_eq!(
            client
                .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
                .unwrap()
                .applied,
            0
        );
    }
}

#[test]
fn received_native_rename_retry_keeps_recreated_source_after_quit_before_cursor_commit() {
    received_rename_retry_preserves_recreated_source(false, true);
}

/// A membership's view: the chat fixture's store under a workspace grant.
fn member_view_fixture() -> (ScratchDir, std::path::PathBuf, EngineStore, ShareBoundary) {
    let (scratch, path, engine, mut boundary) = share_view_chat_fixture();
    boundary.granted = Some(ShareGrant {
        reach: None,
        scope: crate::ShareScope::Workspace,
        version_id: None,
        access: crate::ShareAccess::Comment,
    });
    (scratch, path, engine, boundary)
}

fn channel_create(seq: i64, wire_id: &str, kind: &str, slug: &str) -> ReplicationEnvelope {
    envelope(
        "granter",
        seq,
        "chat.channel.create",
        json!({
            "channelId": wire_id,
            "name": slug,
            "slug": slug,
            "kind": kind,
            "createdAtMs": 50,
            "wireId": wire_id,
        }),
    )
}

fn group_thread(seq: i64, thread_id: &str, wire_id: &str) -> ReplicationEnvelope {
    envelope(
        "granter",
        seq,
        "chat.thread.create",
        json!({
            "threadId": thread_id,
            "title": "Plans",
            "createdAtMs": 100,
            "channelWireId": wire_id,
            "lane": "posts",
        }),
    )
}

fn message_body(engine: &EngineStore, message_id: &str) -> Option<String> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT body FROM chat_messages WHERE workspace_id='ws' AND message_id=?1",
                params![message_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)
        })
        .expect("message read")
}

#[test]
fn a_member_view_refuses_general_agent_chats_and_direct_messages() {
    let (_scratch, _path, mut engine, boundary) = member_view_fixture();
    for refused in [
        channel_create(0, GENERAL_CHANNEL_WIRE_ID, "channel", "general"),
        channel_create(0, AGENT_CHANNEL_WIRE_ID, "agent", "agent"),
        channel_create(0, "wire-dm", "dm", "ana-and-bo"),
    ] {
        let payload = refused.payload.clone();
        assert!(
            matches!(
                apply_shared_envelope(&mut engine, &boundary, &refused, &NoFaults),
                Err(SyncError::ShareBoundaryViolation)
            ),
            "{payload} must be refused",
        );
    }

    // Channels this store already holds that are not Groups: its own General,
    // its agent's chat, and a direct message.
    LinkedChatStore::new(&mut engine)
        .ensure_general_channel("ws", 10, &NoFaults)
        .expect("general");
    LinkedChatStore::new(&mut engine)
        .ensure_agent_channel("ws", "agent", "Agent", 10, &NoFaults)
        .expect("agent chat");
    LinkedChatStore::new(&mut engine)
        .create_channel("ws", "dm-local", "Bo", ChatChannelKind::Dm, 10, &NoFaults)
        .expect("dm");
    let wires: Vec<String> = engine
        .read_with(|conn| {
            let mut statement = conn
                .prepare("SELECT wire_id FROM chat_channel_wire_ids WHERE workspace_id='ws'")
                .map_err(SyncError::corrupt)?;
            statement
                .query_map([], |row| row.get(0))
                .map_err(SyncError::corrupt)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(SyncError::corrupt)
        })
        .expect("wire ids");
    assert!(wires.iter().any(|wire| wire == GENERAL_CHANNEL_WIRE_ID));
    for (seq, wire) in wires.iter().enumerate() {
        let thread = format!("thread-{seq}");
        assert!(
            matches!(
                apply_shared_envelope(
                    &mut engine,
                    &boundary,
                    &group_thread(seq as i64, &thread, wire),
                    &NoFaults,
                ),
                Err(SyncError::ShareBoundaryViolation)
            ),
            "a thread in {wire} must be refused",
        );
    }

    // A message into a thread this store holds in a direct message.
    LinkedChatStore::new(&mut engine)
        .start_channel_thread(
            &StartChannelThread {
                automation: None,
                workspace_id: "ws".to_owned(),
                channel_id: "dm-local".to_owned(),
                thread_id: "thread-dm".to_owned(),
                message_id: "m-dm-0".to_owned(),
                title: None,
                lane: ChatThreadLane::Posts,
                own_thread: false,
                author_kind: ChatActorKind::Human,
                author_display_name: "Me".to_owned(),
                author_owner_display_name: None,
                author_user_id: Some("me".to_owned()),
                origin: None,
                body: "private".to_owned(),
                needs_decision: false,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms: 20,
                request_id: Some("thread-dm".to_owned()),
            },
            &NoFaults,
        )
        .expect("dm thread");
    assert!(matches!(
        apply_shared_envelope(
            &mut engine,
            &boundary,
            &thread_message(9, "thread-dm", "m-dm-1"),
            &NoFaults,
        ),
        Err(SyncError::ShareBoundaryViolation)
    ));
    assert_eq!(message_body(&engine, "m-dm-1"), None);
}

/// A membership's grant carrying the reach the recipient last stored.
fn reach_grant(signature: &str, visibility_signature: &str) -> ShareGrant {
    ShareGrant {
        reach: Some(crate::ShareReach {
            signature: signature.to_owned(),
            visibility_signature: visibility_signature.to_owned(),
            root_level: Some(crate::ShareAccess::Edit),
            folders: Default::default(),
            group_default: crate::ShareAccess::Edit,
            groups: Default::default(),
        }),
        scope: crate::ShareScope::Workspace,
        version_id: None,
        access: crate::ShareAccess::Edit,
    }
}

/// The relay names the reach it selected each membership page under. A page
/// selected under another reach than the stored one applies nothing and keeps
/// the cursor where it was, whether the levels moved or what the member can
/// see did. The caller reads the reach again before it pulls on.
#[test]
fn a_membership_page_selected_under_another_reach_applies_nothing() {
    let body = b"Day one\n".to_vec();
    let sha = dohc_engine_storage::hex_sha256(&body);
    let page = |signatures: Option<(&str, &str)>| ShareViewResponse {
        reach_signatures: signatures.map(|(signature, visibility_signature)| {
            crate::ShareReachSignatures {
                signature: signature.to_owned(),
                visibility_signature: visibility_signature.to_owned(),
                log_head: 0,
                newest_move: None,
            }
        }),
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops: vec![share_view_write_op(0, "plans/day-1.md", &sha)],
        next_cursor: 1,
        has_more: false,
    };
    let pull = |served: ShareViewResponse| {
        let (_scratch, _path, mut engine) = open_store();
        let client = RelaySyncClient::new(
            PagedShareRelay::new([], [(0, served)]).with_view_blobs([(sha.clone(), body.clone())]),
        );
        let outcome = client.pull_share_view(
            &mut engine,
            "ws",
            "share",
            &reach_grant("r1", "v1"),
            &NoFaults,
        );
        // Nothing applied leaves no main version to read.
        let text = VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", "plans/day-1.md")
            .ok()
            .flatten()
            .map(|snapshot| snapshot.text);
        (outcome, text)
    };

    for (signature, visibility_signature) in [("r2", "v1"), ("r2", "v2")] {
        let (outcome, text) = pull(page(Some((signature, visibility_signature))));
        let outcome = outcome.expect("a page under another reach is an answer, not a failure");
        assert_eq!(
            outcome.reach_changed,
            Some(crate::ShareReachSignatures {
                signature: signature.to_owned(),
                visibility_signature: visibility_signature.to_owned(),
                log_head: 0,
                newest_move: None,
            }),
            "{signature}/{visibility_signature}: the caller is not told to read the reach again"
        );
        assert_eq!(
            (
                outcome.fetched,
                outcome.applied,
                outcome.has_more,
                outcome.pending_cursor.cursor
            ),
            (0, 0, false, 0),
            "{signature}/{visibility_signature}: a page under another reach moved the view"
        );
        assert_eq!(
            text, None,
            "{signature}/{visibility_signature}: the page's write applied"
        );
    }

    let (outcome, text) = pull(page(Some(("r1", "v1"))));
    let outcome = outcome.expect("a page under the stored reach applies");
    assert_eq!((outcome.applied, outcome.reach_changed), (1, None));
    assert_eq!(text.as_deref(), Some("Day one\n"));

    // A membership page that names no reach can't be checked against one.
    let (outcome, text) = pull(page(None));
    assert!(
        matches!(outcome, Err(RelayError::InvalidResponse)),
        "{outcome:?}"
    );
    assert_eq!(text, None);
}

/// A membership page that marks an owner's move across the edge of the
/// member's reach applies nothing once the copy holds earlier pages: the copy
/// may hold History the relay no longer serves, so it closes for a rebuild.
/// A new copy's first page applies it and stores the log's head it names.
/// Every later page applies a move marked at or below that head, whether it is
/// read at a committed cursor or again at cursor 0: the relay already selected
/// it under the moved reach. A move marked after that head stops the pull, and
/// so does a page read before the head was stored. A copy with a cursor and no
/// stored head stops at any marked move.
#[test]
fn a_page_marking_a_move_across_the_reach_stops_a_copy_that_holds_earlier_pages() {
    let body = b"Day one
"
    .to_vec();
    let sha = dohc_engine_storage::hex_sha256(&body);
    // One op at `seq`, marked when `marked`, on a page whose read saw the log's
    // head at `head`, under the levels `signature`.
    let page = |marked: bool, seq: i64, head: i64, signature: &str| ShareViewResponse {
        reach_signatures: Some(crate::ShareReachSignatures {
            signature: signature.to_owned(),
            visibility_signature: "v1".to_owned(),
            log_head: head,
            newest_move: marked.then_some(seq),
        }),
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops: vec![share_view_write_op(seq, &format!("plans/{seq}.md"), &sha)],
        next_cursor: seq + 1,
        has_more: true,
    };
    // Pulls each page in turn from one store, at the cursor it has then, and
    // commits the cursor after each page marked to. Answers what each applied,
    // whether a move stopped it, whether the reach changed, and its cursor.
    let pulls = |committed: Option<i64>, pages: Vec<(ShareViewResponse, bool)>| {
        let (_scratch, _path, mut engine) = open_store();
        let grant = reach_grant("r1", "v1");
        let mut cursor = 0;
        if let Some(committed) = committed {
            cursor = committed;
            crate::commit_share_cursor(
                &mut engine,
                "ws",
                &crate::ShareCursor {
                    kind: crate::CursorKind::ShareView,
                    share_id: "share".to_owned(),
                    cursor,
                },
                &NoFaults,
            )
            .expect("commit");
        }
        let mut answers = Vec::new();
        for (served, commit) in pages {
            let client = RelaySyncClient::new(
                PagedShareRelay::new([], [(cursor, served)])
                    .with_view_blobs([(sha.clone(), body.clone())]),
            );
            let pull = client
                .pull_share_view(&mut engine, "ws", "share", &grant, &NoFaults)
                .expect("a marked page is an answer");
            answers.push((
                pull.applied,
                pull.stopped_at_move,
                pull.reach_changed.is_some(),
                pull.pending_cursor.cursor,
            ));
            if commit {
                client
                    .commit_share_view_cursor(&mut engine, "ws", &pull.pending_cursor, &NoFaults)
                    .expect("commit");
                cursor = pull.pending_cursor.cursor;
            }
        }
        answers
    };
    let first = |head| (page(false, 0, head, "r1"), true);
    assert_eq!(
        pulls(Some(1), vec![(page(true, 3, 4, "r1"), true)]),
        vec![(0, true, true, 1)],
        "a copy with a cursor and no stored head stops at a marked move"
    );
    assert_eq!(
        pulls(None, vec![(page(true, 0, 4, "r1"), true)]),
        vec![(1, false, false, 1)],
        "a new copy's first page applies its move"
    );
    assert_eq!(
        pulls(None, vec![first(4), (page(true, 3, 4, "r1"), true)]),
        vec![(1, false, false, 1), (1, false, false, 4)],
        "a first pull applies a move marked at or below its first head"
    );
    assert_eq!(
        pulls(None, vec![first(4), (page(true, 4, 4, "r1"), true)]),
        vec![(1, false, false, 1), (1, false, false, 5)],
        "the head itself is a move the first page saw"
    );
    assert_eq!(
        pulls(None, vec![first(4), (page(true, 5, 5, "r1"), true)]),
        vec![(1, false, false, 1), (0, true, true, 1)],
        "a move marked after the first page's head stops the pull"
    );
    assert_eq!(
        pulls(
            None,
            vec![
                (page(false, 0, 4, "r1"), false),
                (page(true, 5, 5, "r1"), true)
            ]
        ),
        vec![(1, false, false, 1), (0, true, true, 0)],
        "a first page read again before its cursor commits stops at a later move"
    );
    assert_eq!(
        pulls(
            None,
            vec![
                (page(false, 0, 4, "r1"), false),
                (page(true, 3, 4, "r1"), true)
            ]
        ),
        vec![(1, false, false, 1), (1, false, false, 4)],
        "a first page read again applies a move marked at or below the stored head"
    );
    assert_eq!(
        pulls(
            None,
            vec![
                (page(false, 0, 5, "r1"), false),
                (page(false, 1, 4, "r1"), true)
            ]
        ),
        vec![(1, false, false, 1), (0, true, true, 0)],
        "a page read before the stored head's page stops the pull"
    );
    assert_eq!(
        pulls(None, vec![first(4), (page(true, 3, 4, "r2"), true)]),
        vec![(1, false, false, 1), (0, false, true, 1)],
        "an old mark on a page under other levels is a change of levels, not a move"
    );
}

fn note_text(engine: &mut EngineStore) -> Option<Vec<u8>> {
    VersionedTextStore::new(engine)
        .read_text("ws", "main", "docs/note.md")
        .expect("share-view path read is answerable")
        .map(|snapshot| snapshot.text.into_bytes())
}

fn note_behind_empty_log_pages(empty_pages: i64, note: &[u8]) -> PagedShareRelay {
    let page = |ops, next_cursor, has_more| ShareViewResponse {
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops,
        next_cursor,
        has_more,
        reach_signatures: None,
    };
    let sha256 = dohc_engine_storage::hex_sha256(note);
    PagedShareRelay::new(
        [],
        (0..empty_pages)
            .map(|index| (index * 10, page(Vec::new(), (index + 1) * 10, true)))
            .chain([(
                empty_pages * 10,
                page(
                    vec![share_view_write_op(0, "docs/note.md", &sha256)],
                    empty_pages * 10 + 1,
                    false,
                ),
            )]),
    )
    .with_view_blobs([(sha256, note.to_vec())])
}

fn share_log_pages_read(client: &RelaySyncClient<PagedShareRelay>) -> Vec<i64> {
    client
        .transport()
        .view_pulls
        .lock()
        .expect("view pull calls")
        .iter()
        .map(|(cursor, _)| *cursor)
        .collect()
}

#[test]
fn share_view_pull_stops_reading_empty_log_pages_once_they_have_taken_10_seconds() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let request = crate::PullContinuation::default();
    let clock = request.clone();
    let mut relay = note_behind_empty_log_pages(16, b"The note.\n");
    relay.after_view_pull = Some(Box::new(move || {
        clock.age_share_log_reads(std::time::Duration::from_secs(2));
    }));
    let client = RelaySyncClient::resuming(relay, request);

    let mut pulls = 0;
    loop {
        let outcome = client
            .pull_share_view(
                &mut engine,
                "ws",
                "share",
                &tracked_grant(["docs"]),
                &NoFaults,
            )
            .expect("share view pull");
        pulls += 1;
        if pulls == 1 {
            assert_eq!(
                share_log_pages_read(&client),
                [0, 10, 20, 30, 40],
                "a pull whose log pages take 2 seconds each read past its 10 seconds"
            );
            assert_eq!(
                (
                    outcome.fetched,
                    outcome.has_more,
                    outcome.pending_cursor.cursor
                ),
                (0, true, 50)
            );
        }
        if !outcome.has_more {
            break;
        }
        client
            .commit_share_view_cursor(&mut engine, "ws", &outcome.pending_cursor, &NoFaults)
            .expect("commit the cursor past the pages read");
    }

    assert_eq!(pulls, 5);
    assert_eq!(share_log_pages_read(&client).len(), 18);
    assert_eq!(note_text(&mut engine), Some(b"The note.\n".to_vec()));
}
