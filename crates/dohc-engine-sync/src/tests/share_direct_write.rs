use super::share_proposal::{
    journal_local_moment, local_moment_payload, proposal_fixture, proposal_grant,
};
use super::*;
use dohc_engine_storage::hex_sha256;

const SHARE: &str = "share-direct";

fn edit_grant() -> ShareGrant {
    proposal_grant(crate::ShareAccess::Edit)
}

fn push(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
) -> DirectWritePushOutcome {
    client
        .push_direct_writes(engine, "ws", SHARE, &edit_grant(), false, &NoFaults, 0)
        .expect("direct push")
}

fn propose(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
    submit_id: &str,
) -> ShareProposalSubmitOutcome {
    client
        .submit_share_proposal(engine, "ws", SHARE, &edit_grant(), submit_id, &NoFaults, 0)
        .expect("proposal submit")
}

fn written_paths(client: &RelaySyncClient<PagedShareRelay>) -> Vec<Vec<String>> {
    client
        .transport()
        .collection_writes
        .lock()
        .expect("writes")
        .iter()
        .map(|write| {
            write
                .changes
                .iter()
                .filter_map(|change| change.after_path.clone())
                .collect()
        })
        .collect()
}

fn proposed_paths(client: &RelaySyncClient<PagedShareRelay>) -> Vec<String> {
    client
        .transport()
        .proposal_submits
        .lock()
        .expect("submits")
        .iter()
        .flat_map(|submit| submit.ops.iter())
        .filter_map(|op| op.after_path.clone())
        .collect()
}

fn edit_moment(
    moment: &str,
    object: &str,
    path: &str,
    before: &str,
    after: &str,
) -> serde_json::Value {
    local_moment_payload(moment, object, "write", Some((path, before)), path, after)
}

fn create_moment(moment: &str, object: &str, path: &str, text: &str) -> serde_json::Value {
    local_moment_payload(moment, object, "write", None, path, text)
}

fn hold_schema(engine: &mut EngineStore, folder: &str) {
    VersionedTextStore::new(engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: format!("pulled-{folder}"),
                path: format!("{folder}/collection.yaml"),
                text: "fields: {}\n".to_owned(),
                moment_id: format!("pulled-moment-{folder}"),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1_500,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("pulled schema");
}

fn save_status_file(engine: &mut EngineStore, moment: &str, text: &str, before: Option<&str>) {
    let path = "shared/docs/packing/automations.yaml";
    let object_id = VersionedTextStore::new(engine)
        .read_text("ws", "main", path)
        .expect("current status file")
        .map(|snapshot| snapshot.object_id)
        .unwrap_or_else(|| "status-file".to_owned());
    VersionedTextStore::new(engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: object_id.clone(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment.to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2_000,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("save status file");
    let payload = local_moment_payload(
        moment,
        &object_id,
        "write",
        before.map(|text| (path, text)),
        path,
        text,
    );
    journal_local_moment(engine, &payload, 2_000);
}

fn delivery_status(engine: &EngineStore) -> DirectWriteStatus {
    read_direct_write_status(
        engine,
        "ws",
        SHARE,
        "shared/docs/packing/automations.yaml",
        &edit_grant(),
    )
    .expect("status")
}

#[test]
fn record_creation_is_durable_offline_and_retries_the_same_submission_after_restart() {
    let text = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n";
    let path = "shared/docs/packing/One.md";
    let (_scratch, db, mut engine) = proposal_fixture(&[text]);
    hold_schema(&mut engine, "shared/docs/packing");
    VersionedTextStore::new(&mut engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "record-one".to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: "create-one".to_owned(),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2_000,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("record draft");
    journal_local_moment(
        &mut engine,
        &create_moment("create-one", "record-one", path, text),
        2_000,
    );
    let statuses = |store: &EngineStore| {
        read_record_creation_statuses(store, "ws", SHARE, &[path.to_owned()], &edit_grant())
            .unwrap()
    };
    assert_eq!(statuses(&engine)[path].state, DirectWriteState::Pending);
    // The relay takes the creation, but its answer is lost. The next pull
    // brings the creation back under the relay's object id.
    let token = format!("share-object:v1:{}", hex_sha256(b"record-one"));
    let created = hex_sha256(text.as_bytes());
    let relay = PagedShareRelay::new([], [(0, ShareViewResponse {
        reach_signatures: None,
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops: vec![ShareReplicationEnvelope {
            origin_id: "owner-relay-write".to_owned(), origin_seq: 0, op_kind: "moment.append".to_owned(), recorded_at_ms: 2_500,
            payload: json!({ "versionId": "main", "objectId": token, "operation": "write", "path": path,
                "payloadAfterPath": path, "payloadAfterBlobSha256": created, "payloadAfterContentKind": "text" }),
        }], next_cursor: 1, has_more: false,
    })]).with_view_blobs([(created, text.as_bytes().to_vec())]);
    relay
        .collection_write_answers
        .lock()
        .unwrap()
        .push_back(Err(RelayError::Partitioned));
    let client = RelaySyncClient::new(relay);
    assert_eq!(
        client.push_direct_writes(&mut engine, "ws", SHARE, &edit_grant(), false, &NoFaults, 0),
        Err(RelayError::Partitioned)
    );
    drop(engine);
    let mut engine = EngineStore::open(&db, 0).expect("restart");
    assert_eq!(statuses(&engine)[path].state, DirectWriteState::Pending);
    assert!(
        !statuses(&engine)[path].can_discard,
        "resolve the same submission before offering discard"
    );
    let pulled = client
        .pull_share_view(&mut engine, "ws", SHARE, &edit_grant(), &NoFaults)
        .unwrap();
    client
        .commit_share_view_cursor(&mut engine, "ws", &pulled.pending_cursor, &NoFaults)
        .unwrap();
    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", path)
            .unwrap()
            .unwrap()
            .object_id,
        token
    );
    assert_eq!(
        statuses(&engine)[path].state,
        DirectWriteState::Pending,
        "the creation stays pending until its receipt arrives"
    );
    assert!(!statuses(&engine)[path].can_discard);
    push(&client, &mut engine);
    let writes = client.transport().collection_writes.lock().unwrap();
    assert_eq!(writes.len(), 2);
    assert_eq!(writes[0], writes[1]);
    drop(writes);
    assert_eq!(statuses(&engine)[path].state, DirectWriteState::Accepted);
    assert!(
        !statuses(&engine)[path].can_discard,
        "an accepted record is deleted normally"
    );
    assert!(push(&client, &mut engine).writes.is_empty());
    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", path)
            .unwrap()
            .unwrap()
            .text,
        text
    );
    let repaired = "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\n---\n";
    let sha = hex_sha256(repaired.as_bytes());
    let owner = RelaySyncClient::new(PagedShareRelay::new([], [(1, ShareViewResponse {
        reach_signatures: None,
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops: vec![ShareReplicationEnvelope {
            origin_id: "owner-adoption".to_owned(), origin_seq: 0, op_kind: "moment.append".to_owned(), recorded_at_ms: 3_000,
            payload: json!({ "versionId": "main", "operation": "write", "path": path,
                "payloadAfterPath": path, "payloadAfterBlobSha256": sha, "payloadAfterContentKind": "text" }),
        }], next_cursor: 2, has_more: false,
    })]).with_view_blobs([(sha.clone(), repaired.as_bytes().to_vec())]));
    assert_eq!(
        owner
            .pull_share_view(&mut engine, "ws", SHARE, &edit_grant(), &NoFaults)
            .unwrap()
            .applied,
        1
    );
    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "main", path)
            .unwrap()
            .unwrap()
            .text,
        repaired
    );
    assert!(
        statuses(&engine).is_empty(),
        "owner adoption ends creation status when it assigns a different record ID"
    );
}

#[test]
fn direct_status_survives_restart_and_an_old_push_cannot_clear_a_newer_save() {
    let (_scratch, db, mut engine) = proposal_fixture(&["rules", "new rules"]);
    hold_schema(&mut engine, "shared/docs/packing");
    save_status_file(&mut engine, "save-1", "rules", None);
    assert_eq!(delivery_status(&engine).state, DirectWriteState::Pending);
    let relay = PagedShareRelay::new([], []);
    relay
        .collection_write_answers
        .lock()
        .unwrap()
        .push_back(Err(RelayError::Partitioned));
    let client = RelaySyncClient::new(relay);
    assert_eq!(
        client.push_direct_writes(&mut engine, "ws", SHARE, &edit_grant(), false, &NoFaults, 0),
        Err(RelayError::Partitioned),
    );
    drop(engine);
    let mut engine = EngineStore::open(&db, 0).expect("reopen pending");
    assert_eq!(delivery_status(&engine).state, DirectWriteState::Pending);
    // Identical bytes are still a newer local moment.
    save_status_file(&mut engine, "save-2", "rules", Some("rules"));
    push(&client, &mut engine);
    assert_eq!(delivery_status(&engine).state, DirectWriteState::Pending);
    push(&client, &mut engine);
    assert_eq!(delivery_status(&engine).state, DirectWriteState::Accepted);
    assert_eq!(
        delivery_status(&engine).content_hash,
        Some(hex_sha256(b"rules"))
    );
    drop(engine);
    let mut engine = EngineStore::open(&db, 0).expect("reopen accepted");
    assert_eq!(delivery_status(&engine).state, DirectWriteState::Accepted);
    save_status_file(&mut engine, "save-3", "new rules", Some("rules"));
    assert_eq!(delivery_status(&engine).state, DirectWriteState::Pending);
}

#[test]
fn direct_push_takes_dataset_automations_but_leaves_dataset_schema_rules_and_records_on_proposals()
{
    let (_scratch, _db, mut engine) = proposal_fixture(&["old", "new", "rules"]);
    VersionedTextStore::new(&mut engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "dataset".to_owned(),
                path: "shared/docs/data/dataset.json".to_owned(),
                text: "old".to_owned(),
                moment_id: "dataset-seed".to_owned(),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1_000,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("dataset manifest");
    journal_local_moment(
        &mut engine,
        &create_moment(
            "auto",
            "dataset-auto",
            "shared/docs/data/automations.yaml",
            "rules",
        ),
        1_001,
    );
    for (index, name) in ["dataset.json", "rules.yaml", "record.md"]
        .iter()
        .enumerate()
    {
        journal_local_moment(
            &mut engine,
            &edit_moment(
                &format!("edit-{index}"),
                &format!("object-{index}"),
                &format!("shared/docs/data/{name}"),
                "old",
                "new",
            ),
            1_002 + index as i64,
        );
    }
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    push(&client, &mut engine);
    assert_eq!(
        written_paths(&client),
        vec![vec!["shared/docs/data/automations.yaml".to_owned()]]
    );
    assert_eq!(propose(&client, &mut engine, "proposal").submitted, 3);
}

#[test]
fn a_stale_or_refused_write_is_not_sent_again_and_stays_available_to_send_changes() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["v1", "v2"]);
    let first = "shared/docs/one/collection.yaml";
    let second = "shared/docs/two/collection.yaml";
    journal_local_moment(
        &mut engine,
        &edit_moment("m-1", "object-one", first, "v1", "v2"),
        1_001,
    );
    journal_local_moment(
        &mut engine,
        &edit_moment("m-2", "object-two", second, "v1", "v2"),
        1_002,
    );
    let relay = PagedShareRelay::new([], []);
    relay
        .collection_write_answers
        .lock()
        .expect("answers")
        .extend([
            Ok(ShareCollectionWriteResponse::Stale {
                path: first.to_owned(),
                current_blob_sha256: Some("f".repeat(64)),
            }),
            Ok(ShareCollectionWriteResponse::Refused {
                reason: "not a valid collection.yaml".to_owned(),
            }),
        ]);
    let client = RelaySyncClient::new(relay);

    let outcome = push(&client, &mut engine);
    assert_eq!(
        outcome
            .writes
            .iter()
            .map(|write| write.result.clone())
            .collect::<Vec<_>>(),
        vec![
            DirectWriteResult::Stale {
                path: first.to_owned(),
                current_blob_sha256: Some("f".repeat(64)),
            },
            DirectWriteResult::Refused {
                reason: "not a valid collection.yaml".to_owned(),
            },
        ],
    );
    assert!(
        push(&client, &mut engine).writes.is_empty(),
        "a decided write is not sent again"
    );
    assert_eq!(written_paths(&client).len(), 2);

    propose(&client, &mut engine, "submit-1");
    let mut proposed = proposed_paths(&client);
    proposed.sort();
    assert_eq!(proposed, vec![first, second]);
}

#[test]
fn direct_push_writes_nothing_below_edit_or_on_another_version() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["v1", "v2"]);
    journal_local_moment(
        &mut engine,
        &edit_moment(
            "m-1",
            "object-schema",
            "shared/docs/packing/collection.yaml",
            "v1",
            "v2",
        ),
        1_001,
    );
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let mut version = edit_grant();
    version.version_id = Some("draft".to_owned());
    for granted in [
        proposal_grant(crate::ShareAccess::View),
        proposal_grant(crate::ShareAccess::Comment),
        version,
    ] {
        let outcome = client
            .push_direct_writes(&mut engine, "ws", SHARE, &granted, false, &NoFaults, 0)
            .expect("push");
        assert!(outcome.writes.is_empty());
    }
    assert!(
        client
            .transport()
            .proposal_calls
            .lock()
            .expect("calls")
            .is_empty()
    );
}

#[test]
fn record_name_race_releases_winner_and_keeps_local_content_after_restart() {
    let text = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nTitle: My packing list\n---\nKeep my typed content.\n";
    let latest = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nTitle: My packing list\n---\nKeep my typed content, including the later edit.\n";
    let path = "shared/docs/packing/One.md";
    let (_scratch, db, mut engine) = proposal_fixture(&[text, latest]);
    hold_schema(&mut engine, "shared/docs/packing");
    VersionedTextStore::new(&mut engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "record-one".to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: "create-one".to_owned(),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2_000,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("record draft");
    journal_local_moment(
        &mut engine,
        &create_moment("create-one", "record-one", path, text),
        2_000,
    );
    let statuses = |store: &EngineStore| {
        read_record_creation_statuses(store, "ws", SHARE, &[path.to_owned()], &edit_grant())
            .unwrap()
    };

    let relay = PagedShareRelay::new([], []);
    relay.collection_write_answers.lock().unwrap().extend([
        Err(RelayError::HttpStatus(429)),
        Ok(ShareCollectionWriteResponse::Stale {
            path: path.to_owned(),
            current_blob_sha256: None,
        }),
    ]);
    let client = RelaySyncClient::new(relay);
    assert_eq!(
        client.push_direct_writes(&mut engine, "ws", SHARE, &edit_grant(), false, &NoFaults, 0),
        Err(RelayError::HttpStatus(429)),
    );
    let submitted = client.transport().collection_writes.lock().unwrap()[0].clone();
    let identity = hex_sha256(format!("ws\0{}\0{path}", submitted.submit_id).as_bytes());
    let occupied_path = format!("shared/docs/packing/Record draft {}-1.txt", &identity[..12]);
    for (object_id, moment_id, file_path, content) in [
        (
            "occupied-draft",
            "occupied-draft-moment",
            occupied_path.as_str(),
            "Keep this existing file.",
        ),
        ("record-one", "edit-one", path, latest),
    ] {
        VersionedTextStore::new(&mut engine)
            .write_text(
                &dohc_engine_domain::WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: object_id.to_owned(),
                    path: file_path.to_owned(),
                    text: content.to_owned(),
                    moment_id: moment_id.to_owned(),
                    metadata_origin: "local-file".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2_001,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
    }
    journal_local_moment(
        &mut engine,
        &edit_moment("edit-one", "record-one", path, text, latest),
        2_001,
    );
    let outcome = push(&client, &mut engine);
    let recovered_path = format!("shared/docs/packing/Record draft {}-2.txt", &identity[..12]);
    assert_eq!(
        outcome.writes[0].recovered_draft_path.as_deref(),
        Some(recovered_path.as_str())
    );
    let other = "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\n---\n";
    VersionedTextStore::new(&mut engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "record-one".to_owned(),
                path: path.to_owned(),
                text: other.to_owned(),
                moment_id: "moment-share-other".to_owned(),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 3_000,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    drop(engine);
    let engine = EngineStore::open(&db, 0).unwrap();
    assert!(
        statuses(&engine).is_empty(),
        "the winner is an ordinary shared record"
    );
    engine
        .read_with(|conn| {
            let kept: Vec<(String, String)> = conn.prepare(
                "SELECT s.path,b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.workspace_id='ws' AND s.path LIKE 'shared/docs/packing/Record draft %.txt'"
            ).unwrap().query_map([], |row| Ok((row.get(0)?,row.get(1)?))).unwrap().map(Result::unwrap).collect();
            assert_eq!(kept.len(), 2);
            assert!(kept.iter().any(|(path, text)| path == &occupied_path && text == "Keep this existing file."));
            let recovered_path = format!("shared/docs/packing/Record draft {}-2.txt", &identity[..12]);
            assert!(kept.iter().any(|(path, text)| path == &recovered_path && text == latest));
            let outbound_copies: i64 = conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE workspace_id='ws' AND json_extract(payload_json,'$.payloadAfterPath')=?1",
                [&recovered_path], |row| row.get(0),
            ).unwrap();
            assert_eq!(outbound_copies, 0, "the recovery copy stays on this computer");
            let winner: String = conn.query_row("SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.workspace_id='ws' AND s.path=?1",[path],|row|row.get(0)).unwrap();
            assert_eq!(winner, other, "the draft never enters the winner's record");
            Ok::<(), SyncError>(())
        })
        .unwrap();
}

// ---------------------------------------------------------------------------
// A person in the owner's workspace writes a new page directly at Edit.
// ---------------------------------------------------------------------------

fn workspace_grant() -> ShareGrant {
    ShareGrant {
        reach: None,
        scope: crate::ShareScope::Workspace,
        version_id: None,
        access: crate::ShareAccess::Edit,
    }
}

fn push_as_member(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
) -> DirectWritePushOutcome {
    client
        .push_direct_writes(engine, "ws", SHARE, &workspace_grant(), false, &NoFaults, 0)
        .expect("direct push")
}

fn save_dataset_descriptor(engine: &mut EngineStore, descriptor: &str) {
    VersionedTextStore::new(engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: "descriptor".to_owned(),
                path: "docs/people/dataset.json".to_owned(),
                text: descriptor.to_owned(),
                moment_id: "local-descriptor".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1_500,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

#[test]
fn admin_plans_all_transactional_collection_sources_together() {
    let descriptor = r#"{"formatVersion":2,"operationsPath":"code/rules.ts"}"#;
    let files = [
        ("descriptor", "docs/people/dataset.json", descriptor),
        (
            "schema",
            "docs/people/schema.sql",
            "CREATE TABLE people(id TEXT);",
        ),
        (
            "operations",
            "docs/people/code/rules.ts",
            "globalThis.operations = {};",
        ),
        ("migration", "docs/people/migrations/001.sql", "SELECT 1;"),
    ];
    for (admin, order) in [
        (false, [1, 2, 3, 0]),
        (true, [1, 2, 3, 0]),
        (true, [0, 1, 2, 3]),
    ] {
        let (_scratch, _path, mut engine) = proposal_fixture(&files.map(|(_, _, body)| body));
        save_dataset_descriptor(&mut engine, descriptor);
        for index in order {
            let (id, path, body) = files[index];
            journal_local_moment(&mut engine, &create_moment(id, id, path, body), 2_000);
        }
        let client = RelaySyncClient::new(PagedShareRelay::new([], []));
        client
            .push_direct_writes(
                &mut engine,
                "ws",
                SHARE,
                &workspace_grant(),
                admin,
                &NoFaults,
                0,
            )
            .unwrap();
        let writes = written_paths(&client);
        if admin {
            assert_eq!(writes.len(), 1);
            assert_eq!(writes[0][0], files[0].1);
            assert_eq!(
                writes[0]
                    .iter()
                    .map(String::as_str)
                    .collect::<BTreeSet<_>>(),
                BTreeSet::from(files.map(|(_, path, _)| path)),
            );
        } else {
            assert!(writes.is_empty());
        }
    }
}

#[test]
fn a_workspace_grant_writes_new_pages_and_leaves_other_changes_on_proposals() {
    let (_scratch, _path, mut engine) =
        proposal_fixture(&["v1", "v2", "page", "top", "record", "note"]);
    hold_schema(&mut engine, "trip/packing");
    for (index, moment) in [
        create_moment("m-1", "object-page", "docs/idea.md", "page"),
        create_moment("m-2", "object-top", "top.md", "top"),
        create_moment("m-3", "object-record", "trip/packing/a.md", "record"),
        edit_moment("m-4", "object-plan", "docs/plan.md", "v1", "v2"),
        create_moment("m-5", "object-note", "docs/notes.txt", "note"),
    ]
    .iter()
    .enumerate()
    {
        journal_local_moment(&mut engine, moment, 1_001 + index as i64);
    }
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));

    push_as_member(&client, &mut engine);
    let mut written = written_paths(&client);
    written.sort();
    assert_eq!(
        written,
        vec![
            vec!["docs/idea.md".to_owned()],
            vec!["top.md".to_owned()],
            vec!["trip/packing/a.md".to_owned()],
        ],
    );

    client
        .submit_share_proposal(
            &mut engine,
            "ws",
            SHARE,
            &workspace_grant(),
            "submit-1",
            &NoFaults,
            0,
        )
        .expect("proposal submit");
    let mut proposed = proposed_paths(&client);
    proposed.sort();
    assert_eq!(proposed, vec!["docs/notes.txt", "docs/plan.md"]);
}

#[test]
fn a_path_grant_keeps_a_new_page_on_proposals() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["page"]);
    journal_local_moment(
        &mut engine,
        &create_moment("m-1", "object-page", "shared/docs/idea.md", "page"),
        1_001,
    );
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    push(&client, &mut engine);
    assert!(written_paths(&client).is_empty());
    propose(&client, &mut engine, "submit-1");
    assert_eq!(proposed_paths(&client), vec!["shared/docs/idea.md"]);
}
