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
    local_moment_payload(moment, object, Some((path, before)), path, after)
}

fn create_moment(moment: &str, object: &str, path: &str, text: &str) -> serde_json::Value {
    local_moment_payload(moment, object, None, path, text)
}

fn seed_synced_schema(
    engine: &mut EngineStore,
    object: &str,
    path: &str,
    text: &str,
    moment: &str,
    now_ms: i64,
) {
    VersionedTextStore::new(engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: object.into(),
                path: path.into(),
                text: text.into(),
                moment_id: moment.into(),
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("pulled schema");
}

fn hold_schema(engine: &mut EngineStore, folder: &str) {
    seed_synced_schema(
        engine,
        &format!("pulled-{folder}"),
        &format!("{folder}/collection.yaml"),
        "fields: {}\n",
        &format!("pulled-moment-{folder}"),
        1_500,
    );
}

#[test]
fn record_creation_uses_the_first_matching_sequence_across_numeric_and_text_ids() {
    let one = "shared/docs/One.md";
    let two = "shared/docs/Two.md";
    let first = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n";
    let second = "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\n---\n";
    let other = "---\nid: rec_cccccccccccccccccccccccccc\n---\n";
    let (_scratch, _db, mut engine) = proposal_fixture(&[other]);
    seed_text_head(&mut engine, "7", one, first);
    seed_text_head(&mut engine, "7.0", two, second);

    // SQLite compares these IDs as text. The earlier key is numeric for One
    // and text for Two. Picking either wrong creation hides the current record.
    for (moment, id, path, text) in [
        ("two-first", json!("7.0"), two, second),
        ("two-later", json!(7.0), two, other),
        ("one-first", json!(7), one, first),
        ("one-later", json!("7"), one, other),
    ] {
        let mut payload = create_moment(moment, "", path, text);
        payload["objectId"] = id;
        journal_local_moment(&mut engine, &payload, 2_000);
    }

    let paths = [one.to_owned(), two.to_owned()];
    let statuses =
        read_record_creation_statuses(&engine, "ws", SHARE, &paths, &edit_grant()).unwrap();
    assert_eq!(
        statuses[one].original_record_id.as_deref(),
        Some("rec_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    );
    assert_eq!(
        statuses[two].original_record_id.as_deref(),
        Some("rec_bbbbbbbbbbbbbbbbbbbbbbbbbb")
    );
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
            relay_seq: None,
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
            relay_seq: None,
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
fn direct_push_takes_dataset_automations_but_leaves_dataset_schema_rules_and_records_on_proposals()
{
    let (_scratch, _db, mut engine) = proposal_fixture(&["old", "new", "rules"]);
    seed_synced_schema(
        &mut engine,
        "dataset",
        "shared/docs/data/dataset.json",
        "old",
        "dataset-seed",
        1_000,
    );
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
fn a_stale_record_creation_reports_the_saved_draft() {
    let path = "shared/docs/packing/One.md";
    let text = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\nMy draft\n";
    let (_scratch, _db, mut engine) = proposal_fixture(&[text]);
    hold_schema(&mut engine, "shared/docs/packing");
    journal_local_moment(
        &mut engine,
        &create_moment("m-1", "record-one", path, text),
        2_000,
    );
    let relay = PagedShareRelay::new([], []);
    relay.collection_write_answers.lock().unwrap().push_back(Ok(
        ShareCollectionWriteResponse::Stale {
            path: path.into(),
            current_blob_sha256: Some("f".repeat(64)),
        },
    ));
    let outcome = push(&RelaySyncClient::new(relay), &mut engine);
    let draft = outcome.writes[0]
        .recovered_draft_path
        .as_deref()
        .expect("saved draft");
    assert!(draft.starts_with("shared/docs/packing/Record draft "));
    let recovered = VersionedTextStore::new(&mut engine)
        .read_text("ws", "main", draft)
        .unwrap()
        .unwrap();
    assert_eq!(recovered.text, text);
}

#[test]
fn a_stale_collection_batch_identifies_the_folder_conflict() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["schema", "record"]);
    let folder = "shared/docs/Recipes";
    for (object, name, text, at) in [
        ("schema", "collection.yaml", "schema", 1_001),
        ("record", "One.md", "record", 1_002),
    ] {
        let path = format!("{folder}/{name}");
        journal_local_moment(
            &mut engine,
            &create_moment(&format!("m-{object}"), object, &path, text),
            at,
        );
    }
    let relay = PagedShareRelay::new([], []);
    relay.collection_write_answers.lock().unwrap().push_back(Ok(
        ShareCollectionWriteResponse::Stale {
            path: folder.into(),
            current_blob_sha256: None,
        },
    ));
    let client = RelaySyncClient::new(relay);
    assert_eq!(push(&client, &mut engine).writes.len(), 1);
    let reason: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT refusal_reason FROM share_direct_write_marks WHERE object_id='record'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert_eq!(reason, "The Collection folder is already in use.");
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
