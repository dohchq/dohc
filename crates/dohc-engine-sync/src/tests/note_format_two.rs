use super::*;
use crate::conflict_resolve_v1::{
    ConflictResolveV1, EffectContextV1, HeadContentKindV1, HeadV1, LineageTransitionV1, MetadataV1,
    PresentHeadV1, ResolutionV1, ResolveChoiceV1, SuccessorContentKindV1, SuccessorV1,
    build_conflict_resolve_v1,
};
use dohc_engine_collab::{
    ContentKind, DocKey, LocalAppend, SuccessorIdentity, SuccessorIdentityInput,
    fresh_successor_base,
};
use dohc_engine_domain::{
    DeleteTextFile, ResolveConflictKind, WriteText, select_snapshot_by_path_in_tx,
};
use dohc_engine_storage::hex_sha256;

const NOTE: &str = "A note.\n";
const OTHER_NOTE: &str = "Another note.\n";
const DOC: (&str, &str) = ("object-a", "doc.md");

fn committed<T: std::fmt::Debug>(outcome: TxnOutcome<T>) -> T {
    match outcome {
        TxnOutcome::Committed(value) => value,
        other => panic!("{other:?}"),
    }
}

fn base_of(texts: &[&str]) -> Vec<u8> {
    let doc = dohc_engine_collab::Ydoc::wire();
    for text in texts {
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, text)
            .unwrap();
    }
    doc.encode_full_state()
}

fn write(store: &mut EngineStore, text: &str, moment_id: &str, now_ms: i64) {
    write_at(store, DOC, text, moment_id, now_ms);
}

fn write_at(
    store: &mut EngineStore,
    (object_id, path): (&str, &str),
    text: &str,
    moment_id: &str,
    now_ms: i64,
) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                object_id: object_id.to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment_id.to_owned(),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

fn seed_note(store: &mut EngineStore, text: &str, moment_id: &str, base: Option<&[u8]>) -> DocKey {
    seed_at(store, DOC, text, moment_id, base)
}

fn seed_at(
    store: &mut EngineStore,
    note: (&str, &str),
    text: &str,
    moment_id: &str,
    base: Option<&[u8]>,
) -> DocKey {
    VersionedTextStore::new(store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    write_at(store, note, text, moment_id, 10);
    let key = DocKey::new("ws", "main", note.0).unwrap();
    if let Some(base) = base {
        dohc_engine_collab::claim_base(store, &key, ContentKind::Richdoc, base, &NoFaults, 11)
            .unwrap();
    }
    key
}

fn owner(base: &[u8]) -> (ScratchDir, EngineStore, DocKey) {
    let (scratch, _path, mut store) = open_store();
    let key = seed_note(&mut store, NOTE, "moment-current", Some(base));
    (scratch, store, key)
}

fn edit(store: &mut EngineStore, key: &DocKey, text: &str, moment_id: &str) {
    edit_keeping_source(store, key, text, moment_id, false);
}

fn edit_keeping_source(
    store: &mut EngineStore,
    key: &DocKey,
    text: &str,
    moment_id: &str,
    keep_source: bool,
) {
    let doc = dohc_engine_collab::load_persisted(store, key)
        .unwrap()
        .unwrap()
        .doc;
    let delta = if keep_source {
        doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, text)
    } else {
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, text)
    }
    .unwrap();
    dohc_engine_collab::record_local_update(
        store,
        &mut WriterDocCache::new(),
        key,
        &delta,
        LocalAppend::default(),
        &NoFaults,
        30,
        |_, _, _| Ok(()),
    )
    .unwrap();
    write(store, text, moment_id, 30);
}

fn convert(store: &mut EngineStore, key: &DocKey) -> FormatTwoConversion {
    committed(
        store
            .write_with(&NoFaults, |tx| {
                convert_note_to_format_two_in_tx(tx, key, 21)
            })
            .unwrap(),
    )
    .0
}

fn carriers(store: &EngineStore) -> Vec<serde_json::Value> {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT payload_json FROM replication_pending_conflict_ops \
                 WHERE op_kind='conflict.resolve' UNION ALL SELECT payload_json \
                 FROM replication_log WHERE op_kind='conflict.resolve'",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()
        })
        .unwrap()
        .iter()
        .map(|payload| serde_json::from_str(payload).unwrap())
        .collect()
}

fn converted_owner(base: &[u8]) -> (ScratchDir, EngineStore, serde_json::Value) {
    let (scratch, mut store, key) = owner(base);
    assert_eq!(convert(&mut store, &key), FormatTwoConversion::Converted);
    let carrier = carriers(&store).pop().unwrap();
    (scratch, store, carrier)
}

fn prebuilt(store: &mut EngineStore, schema_version: u8, named: Option<&str>) -> serde_json::Value {
    prebuilt_at(store, DOC, schema_version, named)
}

fn prebuilt_at(
    store: &mut EngineStore,
    (object_id, path): (&str, &str),
    schema_version: u8,
    named: Option<&str>,
) -> serde_json::Value {
    let key = DocKey::new("ws", "main", object_id).unwrap();
    let built = store
        .write_with(&NoFaults, |tx| {
            let marker = dohc_engine_collab::read_marker_in(tx, &key).unwrap();
            let claim = marker.unwrap().lineage_claim_id.unwrap();
            let doc = dohc_engine_collab::load_doc_in(tx, &key).unwrap();
            let state = select_snapshot_by_path_in_tx(tx, "ws", "main", path).unwrap();
            let snapshot = state.snapshot.unwrap();
            let vector = hex_sha256(&doc.encode_state_vector());
            let deletes = hex_sha256(&doc.encode_delete_set());
            let cut = json!([
                "ws",
                "main",
                object_id,
                claim,
                vector,
                deletes,
                snapshot.blob_sha256
            ]);
            let conflict_id = named.map_or_else(
                || format!("note-format-two-{}", hex_sha256(cut.to_string().as_bytes())),
                str::to_owned,
            );
            let identity = SuccessorIdentity::derive_with_schema_version(
                SuccessorIdentityInput {
                    key: &key,
                    predecessor_claim_id: &claim,
                    predecessor_state_vector_sha256: &vector,
                    artifact_op_kind: "note.format-two",
                    artifact_id: &conflict_id,
                    artifact_preimage_sha256: &snapshot.blob_sha256,
                    content_kind: ContentKind::Richdoc,
                    result_sha256: &snapshot.blob_sha256,
                },
                schema_version,
            );
            let successor = fresh_successor_base(&identity, &snapshot.text).unwrap();
            let update = dohc_engine_storage::put_binary_blob(tx, &successor.update)
                .map_err(SyncError::Storage)?;
            let state_vector = dohc_engine_storage::put_binary_blob(tx, &successor.state_vector)
                .map_err(SyncError::Storage)?;
            let created: i64 = tx
                .query_row(
                    "SELECT created_at_ms FROM file_objects WHERE object_id=?1",
                    [object_id],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?;
            let head = HeadV1::Present(PresentHeadV1 {
                path_ref: 0,
                object_id: snapshot.object_id.clone(),
                latest_moment_id: snapshot.latest_moment_id.clone(),
                content_kind: HeadContentKindV1::Text,
                blob_sha256: snapshot.blob_sha256.clone(),
                byte_length: i64::try_from(snapshot.text.len()).unwrap(),
                updated_at_ms: snapshot.updated_at_ms,
            });
            build_conflict_resolve_v1(ConflictResolveV1 {
                workspace_id: "ws".to_owned(),
                conflict_id,
                chosen_from: ResolveChoiceV1::Current,
                resolution: ResolutionV1::KeptCurrent,
                target_version_id: "main".to_owned(),
                source_version_id: "main".to_owned(),
                paths: vec![path.to_owned()],
                current: head.clone(),
                incoming: head.clone(),
                result: head,
                effect_context: EffectContextV1 {
                    recorded_at_ms: 21,
                    metadata: MetadataV1 {
                        origin: "sync".to_owned(),
                        summary: None,
                        correlation_id: None,
                    },
                    author: None,
                    current_object_created_at_ms: Some(created),
                    result_object_created_at_ms: Some(created),
                },
                effects: Vec::new(),
                lineage_transition: Some(LineageTransitionV1 {
                    predecessor_claim_id: claim,
                    predecessor_state_vector_sha256: vector,
                    predecessor_delete_set_sha256: deletes,
                    artifact_preimage_sha256: snapshot.blob_sha256.clone(),
                    successor: Some(SuccessorV1 {
                        lineage_claim_id: successor.lineage_claim_id.clone(),
                        epoch_tag: successor.epoch_tag.clone(),
                        content_kind: SuccessorContentKindV1::Richdoc,
                        result_sha256: snapshot.blob_sha256.clone(),
                        update_blob_sha256: update,
                        state_vector_blob_sha256: state_vector,
                    }),
                }),
                exported_before: None,
            })
        })
        .unwrap();
    committed(built).value
}

fn prebuilt_owner(base: &[u8]) -> (ScratchDir, EngineStore, serde_json::Value) {
    let (scratch, mut store, _key) = owner(base);
    let carrier = prebuilt(&mut store, 2, None);
    (scratch, store, carrier)
}

fn successor_claim(carrier: &serde_json::Value) -> String {
    carrier["lineageTransition"]["successor"]["lineageClaimId"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn predecessor_claim(carrier: &serde_json::Value) -> &str {
    carrier["lineageTransition"]["predecessorClaimId"]
        .as_str()
        .unwrap()
}

fn hand_over(from: &EngineStore, to: &mut EngineStore, carrier: &serde_json::Value) {
    let transition = &carrier["lineageTransition"];
    let successor = &transition["successor"];
    for sha in [
        &transition["predecessorClaimId"],
        &successor["updateBlobSha256"],
        &successor["stateVectorBlobSha256"],
    ] {
        let sha = sha.as_str().unwrap();
        to.put_binary_blob(&from.get_binary_blob(sha).unwrap().unwrap())
            .unwrap();
    }
}

fn receive(
    from: &EngineStore,
    to: &mut EngineStore,
    carrier: &serde_json::Value,
    origin: &str,
) -> Result<ApplyDisposition<ConflictApplyResult>, SyncError> {
    hand_over(from, to, carrier);
    let mut parent = envelope(origin, 0, "conflict.resolve", carrier.clone());
    parent.recorded_at_ms = carrier["effectContext"]["recordedAtMs"].as_i64().unwrap();
    apply_conflict_envelope(to, &parent, &NoFaults, &NoLiveLeases).map(|outcome| outcome.primary)
}

fn claim(store: &EngineStore, key: &DocKey) -> Option<String> {
    dohc_engine_collab::read_marker(store, key)
        .unwrap()
        .and_then(|marker| marker.lineage_claim_id)
}

fn note(store: &EngineStore, key: &DocKey) -> (u8, String) {
    let doc = dohc_engine_collab::load_persisted(store, key)
        .unwrap()
        .unwrap()
        .doc;
    let projection = doc.project(ContentKind::Richdoc).unwrap().content;
    let settled = doc
        .settled_markdown_source(&projection, || Ok::<_, ()>(None))
        .unwrap();
    (doc.note_schema_version(), settled.unwrap_or(projection))
}

fn text(store: &mut EngineStore) -> String {
    VersionedTextStore::new(store)
        .read_text("ws", "main", "doc.md")
        .unwrap()
        .unwrap()
        .text
}

fn open_reviews(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM conflicts WHERE workspace_id='ws' AND status='open'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

fn read_at(store: &mut EngineStore, path: &str) -> Option<String> {
    VersionedTextStore::new(store)
        .read_text("ws", "main", path)
        .unwrap()
        .map(|snapshot| snapshot.text)
}

struct OpenNote(&'static str);

impl LeaseProbe for OpenNote {
    fn is_live(&self, key: &DocKey) -> bool {
        key.object_id == self.0
    }
}

fn relay(ops: Vec<ReplicationEnvelope>) -> RelaySyncClient<FakeRelay> {
    let next_cursor = i64::try_from(ops.len()).unwrap();
    RelaySyncClient::new(FakeRelay {
        pull: Mutex::new(Some(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops,
            next_cursor,
            has_more: false,
        })),
        ..Default::default()
    })
}

fn pull(
    client: &RelaySyncClient<FakeRelay>,
    peer: &mut EngineStore,
    leases: &dyn LeaseProbe,
) -> SyncPassOutcome {
    client
        .pull_chat_workspace(
            peer,
            &mut WriterDocCache::new(),
            "ws",
            &NoFaults,
            leases,
            1_000,
        )
        .expect("the pull goes on")
}

fn pending_cursor(outcome: &SyncPassOutcome) -> Option<i64> {
    match outcome {
        SyncPassOutcome::Complete { pending_cursor, .. } => {
            pending_cursor.as_ref().map(|cursor| cursor.cursor)
        }
        _ => None,
    }
}

fn conversion_op(seq: i64, carrier: &serde_json::Value) -> ReplicationEnvelope {
    let mut op = envelope("owner", seq, "conflict.resolve", carrier.clone());
    op.recorded_at_ms = 21;
    op
}

fn later_owner_op(seq: i64) -> ReplicationEnvelope {
    let mut op = version_create_with_shipped_snapshots("owner", "later-version", Vec::new());
    op.origin_seq = seq;
    op
}

fn peer_without_ydoc(
    owner_store: &EngineStore,
    carrier: &serde_json::Value,
) -> (ScratchDir, EngineStore, DocKey) {
    let (scratch, _path, mut peer) = open_store();
    seed_identity(&mut peer);
    let key = seed_note(&mut peer, NOTE, "moment-current", None);
    hand_over(owner_store, &mut peer, carrier);
    (scratch, peer, key)
}

fn successor_edit(owner_store: &EngineStore, carrier: &serde_json::Value, text: &str) -> Vec<u8> {
    let successor = carrier["lineageTransition"]["successor"]["updateBlobSha256"]
        .as_str()
        .unwrap();
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&owner_store.get_binary_blob(successor).unwrap().unwrap())
        .unwrap();
    doc.rewrite_content_to_markdown(ContentKind::Richdoc, text)
        .unwrap()
}

fn successor_update(
    peer: &EngineStore,
    seq: i64,
    carrier: &serde_json::Value,
    update: &[u8],
) -> ReplicationEnvelope {
    envelope(
        "owner",
        seq,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-a",
            "path": "doc.md",
            "contentKind": "richdoc",
            "updateBlobSha256": peer.put_binary_blob(update).unwrap(),
            "lineageClaimId": successor_claim(carrier),
            "isBaseState": false
        }),
    )
}

fn predecessor_base(carrier: &serde_json::Value) -> ReplicationEnvelope {
    envelope(
        "creator",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-a",
            "path": "doc.md",
            "contentKind": "richdoc",
            "updateBlobSha256": predecessor_claim(carrier),
            "lineageClaimId": predecessor_claim(carrier),
            "isBaseState": true
        }),
    )
}

fn retain(store: &mut EngineStore, op: &ReplicationEnvelope) {
    let identity = read_sync_identity(store, "ws").unwrap().unwrap();
    crate::deferred::retain_waiting(store, &identity, None, &[op], &BTreeMap::new(), &NoFaults)
        .unwrap();
}

fn retained(store: &EngineStore, origin: &str) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM relay_deferred_ops WHERE origin_id=?1",
                [origin],
                |row| row.get(0),
            )
        })
        .unwrap()
}

fn put_text(store: &mut EngineStore, text: &str) -> String {
    let sha = hex_sha256(text.as_bytes());
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO blobs(sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha, i64::try_from(text.len()).unwrap(), text],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    sha
}

const NEW_NOTE: &str = "A new note.\n";

fn new_note_op(store: &mut EngineStore, seq: i64) -> ReplicationEnvelope {
    let sha = put_text(store, NEW_NOTE);
    envelope(
        "owner",
        seq,
        "moment.append",
        json!({
            "momentId": "owner-new-moment", "versionId": "main",
            "objectId": "object-c", "objectCreatedAtMs": 1,
            "path": "notes.md", "recordedAtMs": 2_000, "operation": "write",
            "payloadBeforeBlobSha256": null, "payloadBeforePath": null,
            "payloadAfterBlobSha256": sha, "payloadAfterPath": "notes.md",
            "payloadAfterContentKind": "text", "metadata": {"origin": "sync"},
            "beforePresent": "absent",
        }),
    )
}

#[test]
fn a_converted_note_projects_the_same_bytes_in_format_two() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    assert_eq!(note(&store, &key), (1, NOTE.to_owned()));
    let expected = prebuilt(&mut store, 2, None);
    assert_eq!(convert(&mut store, &key), FormatTwoConversion::Converted);
    assert_eq!(note(&store, &key), (2, NOTE.to_owned()));
    assert_eq!(text(&mut store), NOTE);
    let carrier = carriers(&store).pop().unwrap();
    assert_eq!(carrier, expected);
    assert_eq!(claim(&store, &key), Some(successor_claim(&carrier)));
}

#[test]
fn two_stores_at_one_state_build_the_same_successor() {
    let base = base_of(&[NOTE]);
    let (_first_scratch, first, first_carrier) = converted_owner(&base);
    let (_second_scratch, second, second_carrier) = converted_owner(&base);
    assert_eq!(first_carrier, second_carrier);
    let claim = successor_claim(&first_carrier);
    assert_eq!(
        first.get_binary_blob(&claim).unwrap(),
        second.get_binary_blob(&claim).unwrap()
    );
}

#[test]
fn a_crash_at_each_commit_converts_once() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
        let faults = ScriptedFaults::crash_at(point);
        let _ = {
            store.write_with(&*faults, |tx| {
                convert_note_to_format_two_in_tx(tx, &key, 21)
            })
        };
        assert!(faults.fired(), "{point:?}");
        let retried = convert(&mut store, &key);
        let expected = if point == FaultPoint::StorageBeforePersist {
            FormatTwoConversion::Converted
        } else {
            FormatTwoConversion::NothingToConvert
        };
        assert_eq!(retried, expected, "{point:?}");
        assert_eq!(carriers(&store).len(), 1, "{point:?}");
        assert_eq!(note(&store, &key), (2, NOTE.to_owned()), "{point:?}");
    }
}

#[test]
fn a_note_format_two_cannot_hold_is_left_in_format_one() {
    let linked = "Run [`npm install`](https://example.com) first\n";
    let proto = "---\nnested:\n  __proto__: preserved\n---\n\nBody\n";
    for markdown in [linked, proto] {
        let (_scratch, _path, mut store) = open_store();
        let key = seed_note(
            &mut store,
            markdown,
            "moment-linked",
            Some(&base_of(&[markdown])),
        );
        let before = claim(&store, &key);
        assert_eq!(
            convert(&mut store, &key),
            FormatTwoConversion::DoesNotFit(None),
            "{markdown:?}"
        );
        assert_eq!(claim(&store, &key), before, "{markdown:?}");
        assert_eq!(note(&store, &key), (1, markdown.to_owned()));
        assert!(carriers(&store).is_empty(), "{markdown:?}");
    }
}

#[test]
fn a_note_waits_while_it_has_an_unsent_edit() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_log \
                 (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                 VALUES ('ws','local',5,'moment.append',?1,1,0)",
                [json!({"versionId": "main", "objectId": "object-a"}).to_string()],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    assert_eq!(
        convert(&mut store, &key),
        FormatTwoConversion::NotNow("unsent-edit")
    );
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                 VALUES ('ws','local',5)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    assert_eq!(convert(&mut store, &key), FormatTwoConversion::Converted);
}

#[test]
fn a_duplicate_conversion_keeps_the_first_and_a_later_edit() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base);
    for edited in [false, true] {
        let (_scratch, mut peer, key) = owner(&base);
        receive(&owner_store, &mut peer, &carrier, "owner").unwrap();
        assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
        if edited {
            edit(&mut peer, &key, "An edited note.\n", "moment-edit");
        }
        let applied = receive(&owner_store, &mut peer, &carrier, "twin").unwrap();
        assert!(
            matches!(applied, ApplyDisposition::Applied(_)),
            "edited {edited}: {applied:?}"
        );
        assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
        assert_eq!(open_reviews(&peer), 0, "edited {edited}");
        let expected = if edited { "An edited note.\n" } else { NOTE };
        assert_eq!(text(&mut peer), expected);
        assert_eq!(note(&peer, &key), (2, expected.to_owned()));
    }
}

#[test]
fn a_peer_with_no_ydoc_waits_for_a_retained_base_then_takes_the_conversion() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = peer_without_ydoc(&owner_store, &carrier);
    retain(&mut peer, &predecessor_base(&carrier));
    let owner_edit = successor_edit(&owner_store, &carrier, "An owner edit.\n");
    let client = relay(vec![
        conversion_op(0, &carrier),
        new_note_op(&mut peer, 1),
        successor_update(&peer, 2, &carrier, &owner_edit),
    ]);
    let held = pull(&client, &mut peer, &OpenNote("object-a"));
    assert!(matches!(held, SyncPassOutcome::Complete { .. }), "{held:?}");
    assert_eq!(claim(&peer, &key), None);
    assert_eq!(read_at(&mut peer, "notes.md").as_deref(), Some(NEW_NOTE));
    assert_eq!(retained(&peer, "owner"), 2);
    let closed = pull(&client, &mut peer, &NoLiveLeases);
    assert!(
        matches!(closed, SyncPassOutcome::Complete { .. }),
        "{closed:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, "An owner edit.\n".to_owned()));
    assert_eq!(text(&mut peer), "An owner edit.\n");
    assert_eq!(read_replication_acked_seq(&peer, "ws", "owner").unwrap(), 2);
    assert_eq!(open_reviews(&peer), 0);
}

#[test]
fn a_successor_edit_to_an_open_note_waits_for_the_conversion_and_lands_on_close() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base);
    let (_scratch, _path, mut peer) = open_store();
    seed_identity(&mut peer);
    let key = seed_note(&mut peer, NOTE, "moment-current", Some(&base));
    hand_over(&owner_store, &mut peer, &carrier);
    let third_edit = successor_edit(&owner_store, &carrier, "A third edit.\n");
    let mut third = successor_update(&peer, 0, &carrier, &third_edit);
    third.origin_id = "third".to_owned();
    third.recorded_at_ms = 3_000;
    let client = relay(vec![conversion_op(0, &carrier), third]);
    let held = pull(&client, &mut peer, &OpenNote("object-a"));
    assert!(matches!(held, SyncPassOutcome::Complete { .. }), "{held:?}");
    let closed = pull(&client, &mut peer, &NoLiveLeases);
    assert!(
        matches!(closed, SyncPassOutcome::Complete { .. }),
        "{closed:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, "A third edit.\n".to_owned()));
    assert_eq!(text(&mut peer), "A third edit.\n");
    assert_eq!(open_reviews(&peer), 0);
}

#[test]
fn a_peer_that_deleted_the_note_offline_keeps_it_deleted_and_pulls_on() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = peer_without_ydoc(&owner_store, &carrier);
    VersionedTextStore::new(&mut peer)
        .delete_text_file(
            &DeleteTextFile {
                workspace_id: "ws".to_owned(),
                version_id: "main".to_owned(),
                path: "doc.md".to_owned(),
                moment_id: "moment-deleted".to_owned(),
                request_id: None,
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 15,
            },
            &NoFaults,
        )
        .unwrap();
    let client = relay(vec![conversion_op(0, &carrier), later_owner_op(1)]);
    let outcome = pull(&client, &mut peer, &NoLiveLeases);
    assert_eq!(pending_cursor(&outcome), Some(2), "{outcome:?}");
    assert_eq!(read_replication_acked_seq(&peer, "ws", "owner").unwrap(), 1);
    assert_eq!(read_at(&mut peer, "doc.md"), None);
    assert_eq!(claim(&peer, &key), None);
    assert_eq!(open_reviews(&peer), 0);
}

#[test]
fn a_peer_with_an_unsent_edit_keeps_it_in_review() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base);
    let (_scratch, mut peer, key) = owner(&base);
    let before = claim(&peer, &key);
    edit(&mut peer, &key, "An unsent edit.\n", "moment-unsent");
    receive(&owner_store, &mut peer, &carrier, "owner").unwrap();
    assert_eq!(claim(&peer, &key), before);
    assert_eq!(open_reviews(&peer), 1);
    assert_eq!(text(&mut peer), "An unsent edit.\n");
    assert_eq!(note(&peer, &key), (1, "An unsent edit.\n".to_owned()));
}

fn exec(store: &mut EngineStore, sql: &str) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(sql).map_err(SyncError::persist)
        })
        .unwrap();
}

const STALE: &str = "Typed on the old note.\n";

fn converted_peer(base: &[u8]) -> (ScratchDir, EngineStore, DocKey, serde_json::Value) {
    converted_at(base, "moment-current")
}

fn converted_at(
    base: &[u8],
    moment_id: &str,
) -> (ScratchDir, EngineStore, DocKey, serde_json::Value) {
    let (scratch, _path, mut store) = open_store();
    seed_identity(&mut store);
    let key = seed_note(&mut store, NOTE, moment_id, Some(base));
    assert_eq!(convert(&mut store, &key), FormatTwoConversion::Converted);
    let carrier = carriers(&store).pop().unwrap();
    (scratch, store, key, carrier)
}

fn typed_on_replaced(
    store: &EngineStore,
    base: &[u8],
    carrier: &serde_json::Value,
    origin: &str,
) -> ReplicationEnvelope {
    typed_on_replaced_as(store, base, carrier, origin, STALE)
}

fn typed_on_replaced_as(
    store: &EngineStore,
    base: &[u8],
    carrier: &serde_json::Value,
    origin: &str,
    text: &str,
) -> ReplicationEnvelope {
    let typed = {
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(base).unwrap();
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, text)
            .unwrap()
    };
    envelope(
        origin,
        0,
        "ydoc.update",
        json!({
            "versionId": "main", "objectId": "object-a", "path": "doc.md",
            "contentKind": "richdoc",
            "updateBlobSha256": store.put_binary_blob(&typed).unwrap(),
            "lineageClaimId": predecessor_claim(carrier), "isBaseState": false
        }),
    )
}

fn saved_as(
    store: &mut EngineStore,
    origin: &str,
    moment_id: &str,
    text: &str,
) -> ReplicationEnvelope {
    let (before, before_at, before_moment): (String, i64, String) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT blob_sha256,updated_at_ms,latest_moment_id FROM snapshots \
                 WHERE object_id='object-a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
        })
        .unwrap();
    let after = put_text(store, text);
    envelope(
        origin,
        1,
        "moment.append",
        json!({
            "momentId": moment_id, "versionId": "main", "objectId": "object-a",
            "objectCreatedAtMs": 1, "path": "doc.md", "recordedAtMs": 2_000,
            "operation": "write",
            "payloadBeforeBlobSha256": before, "payloadBeforePath": "doc.md",
            "payloadAfterBlobSha256": after, "payloadAfterPath": "doc.md",
            "metadata": {"origin": "sync"},
            "beforePresent": "present", "beforeObjectId": "object-a", "beforeVersionId": "main",
            "beforePath": "doc.md", "beforeBlobSha256": before, "beforeContentKind": "text",
            "beforeUpdatedAtMs": before_at, "beforeLatestMomentId": before_moment,
            "beforeMetadata": {"origin": "sync"}
        }),
    )
}

fn recorded(store: &EngineStore, moment_id: &str) -> bool {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM moments WHERE moment_id=?1)",
                [moment_id],
                |row| row.get(0),
            )
        })
        .unwrap()
}

#[test]
fn a_save_typed_on_the_replaced_claim_is_history_and_the_owner_pulls_on() {
    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    let typed = typed_on_replaced(&store, &base, &carrier, "joiner");
    let saved = format!("moment-ydoc-{}", "c".repeat(64));
    let save = saved_as(&mut store, "joiner", &saved, STALE);
    let outcome = pull(&relay(vec![typed, save]), &mut store, &NoLiveLeases);
    assert_eq!(pending_cursor(&outcome), Some(2), "{outcome:?}");
    assert_eq!(
        read_replication_acked_seq(&store, "ws", "joiner").unwrap(),
        1
    );
    assert_eq!(claim(&store, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&store, &key), (2, NOTE.to_owned()));
    assert_eq!(text(&mut store), NOTE);
    assert!(recorded(&store, &saved));
    let recovered: Vec<String> = store
        .read_with(|conn| {
            conn.prepare(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.metadata_correlation_id GLOB 'ydoc-inactive-recovery:*'",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()
        })
        .unwrap();
    assert_eq!(recovered, vec![STALE.to_owned()]);
}

const KEPT_HERE: &str = "Kept on the reviewing desktop.\n";
const EDITED_THERE: &str = "Edited on the converting desktop.\n";

fn doc_key() -> DocKey {
    DocKey::new("ws", "main", "object-a").unwrap()
}

fn later_edit(store: &mut EngineStore, key: &DocKey, text: &str) -> Vec<u8> {
    later_edit_keeping_source(store, key, text, false)
}

fn later_edit_keeping_source(
    store: &mut EngineStore,
    key: &DocKey,
    text: &str,
    keep_source: bool,
) -> Vec<u8> {
    edit_keeping_source(store, key, text, "moment-later", keep_source);
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.bytes FROM ydoc_updates u \
                 JOIN binary_blobs b ON b.sha256=u.update_blob_sha256 \
                 WHERE u.object_id='object-a' ORDER BY u.seq DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

fn reviewing_peer(
    owner_store: &EngineStore,
    base: &[u8],
    carrier: &serde_json::Value,
    later: Option<&[u8]>,
) -> (ScratchDir, EngineStore) {
    reviewing_peer_of(owner_store, NOTE, base, carrier, later)
}

fn reviewing_peer_of(
    owner_store: &EngineStore,
    seed: &str,
    base: &[u8],
    carrier: &serde_json::Value,
    later: Option<&[u8]>,
) -> (ScratchDir, EngineStore) {
    let (scratch, _path, mut peer) = open_store();
    seed_identity(&mut peer);
    let key = seed_note(&mut peer, seed, "moment-current", Some(base));
    edit(&mut peer, &key, KEPT_HERE, "moment-kept-here");
    hand_over(owner_store, &mut peer, carrier);
    let mut ops = vec![conversion_op(0, carrier)];
    if let Some(later) = later {
        ops.push(successor_update(&peer, 1, carrier, later));
    }
    let outcome = pull(&relay(ops), &mut peer, &NoLiveLeases);
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
    assert_eq!(open_reviews(&peer), 1);
    (scratch, peer)
}

fn resolve_review(
    store: &mut EngineStore,
    resolution: ResolveConflictKind,
    moment_id: &str,
) -> serde_json::Value {
    let conflict_id: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT conflict_id FROM conflicts WHERE workspace_id='ws' AND status='open'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    let input = dohc_engine_domain::ResolveTextConflict {
        workspace_id: "ws".to_owned(),
        conflict_id,
        resolution,
        object_id: "object-a".to_owned(),
        write_moment_id: moment_id.to_owned(),
        delete_moment_id: format!("{moment_id}-delete"),
        metadata_origin: "sync".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 40,
        request_id: None,
        conflict_answer_budget_bytes: usize::MAX,
    };
    let map_error = |error: SyncError| {
        dohc_engine_domain::DomainError::Storage(dohc_engine_storage::StorageError::corrupt_public(
            error,
        ))
    };
    VersionedTextStore::new(store)
        .resolve_text_conflict_with(
            &input,
            &NoFaults,
            |tx, conflict, _| {
                crate::prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict)
                    .map_err(map_error)
            },
            |tx, result, prepared| {
                crate::commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result)
                    .map(drop)
                    .map_err(map_error)
            },
        )
        .unwrap();
    let installed = claim(store, &doc_key());
    carriers(store)
        .into_iter()
        .find(|carrier| {
            carrier["lineageTransition"]["successor"]["lineageClaimId"].as_str()
                == installed.as_deref()
        })
        .unwrap()
}

#[test]
fn a_kept_review_of_a_conversion_builds_on_it_and_the_converter_adopts_it() {
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, None);
    let kept = resolve_review(&mut peer, ResolveConflictKind::KeepCurrent, "moment-kept");
    assert_eq!(predecessor_claim(&kept), successor_claim(&carrier));
    assert_eq!(note(&peer, &key), (2, KEPT_HERE.to_owned()));
    put_text(&mut owner_store, KEPT_HERE);
    let applied = receive(&peer, &mut owner_store, &kept, "peer").unwrap();
    assert!(
        matches!(applied, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );
    assert_eq!(open_reviews(&owner_store), 0);
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&kept)));
    assert_eq!(claim(&peer, &key), claim(&owner_store, &key));
    assert_eq!(text(&mut owner_store), KEPT_HERE);
    assert_eq!(note(&owner_store, &key), (2, KEPT_HERE.to_owned()));
}

#[test]
fn a_late_edit_of_the_old_note_after_adopting_a_kept_review_is_recovered() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, mut owner_store, key, carrier) = converted_peer(&base);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, None);
    let kept = resolve_review(&mut peer, ResolveConflictKind::KeepCurrent, "moment-kept");
    put_text(&mut owner_store, KEPT_HERE);
    receive(&peer, &mut owner_store, &kept, "peer").unwrap();
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&kept)));
    let typed = typed_on_replaced(&owner_store, &base, &carrier, "joiner");
    let outcome = pull(&relay(vec![typed]), &mut owner_store, &NoLiveLeases);
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&kept)));
    assert_eq!(text(&mut owner_store), KEPT_HERE);
    assert_eq!(note(&owner_store, &key), (2, KEPT_HERE.to_owned()));
    let recovered: Vec<String> = owner_store
        .read_with(|conn| {
            conn.prepare(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.metadata_correlation_id GLOB 'ydoc-inactive-recovery:*'",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()
        })
        .unwrap();
    assert_eq!(recovered, vec![STALE.to_owned()]);
}

fn settled(digit: char) -> String {
    format!("moment-ydoc-{}", digit.to_string().repeat(64))
}

fn deliver(store: &mut EngineStore, op: &ReplicationEnvelope) {
    let applied = {
        crate::apply_replication_envelope(
            store,
            &mut WriterDocCache::new(),
            op,
            &NoFaults,
            &NoLiveLeases,
        )
    }
    .unwrap();
    assert!(
        matches!(applied.primary, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );
}

fn files_holding(store: &EngineStore, text: &str) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.workspace_id='ws' AND b.text=?1",
                [text],
                |row| row.get(0),
            )
        })
        .unwrap()
}

fn in_history(store: &EngineStore, text: &str) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM moments m JOIN blobs b ON b.sha256=m.after_blob_sha256 \
                 WHERE m.workspace_id='ws' AND b.text=?1",
                [text],
                |row| row.get(0),
            )
        })
        .unwrap()
}

fn recovered_copies(store: &EngineStore) -> Vec<String> {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.metadata_correlation_id GLOB 'ydoc-inactive-recovery:*'",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()
        })
        .unwrap()
}

#[test]
fn a_save_on_an_archived_conversion_is_history_and_both_desktops_converge() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, mut owner_store, key, carrier) = converted_at(&base, "moment-here");
    let owner_saved = settled('a');
    let mut owner_save = saved_as(&mut owner_store, "owner", &owner_saved, EDITED_THERE);
    owner_save.origin_seq = 2;
    owner_save.payload["beforeLatestMomentId"] = json!("moment-current");
    let typed = typed_on_replaced_as(&owner_store, &base, &carrier, "reviewer", KEPT_HERE);
    let reviewer_saved = settled('b');
    let mut reviewer_save = saved_as(&mut owner_store, "reviewer", &reviewer_saved, KEPT_HERE);
    reviewer_save.payload["beforeLatestMomentId"] = json!("moment-current");
    let later = later_edit(&mut owner_store, &key, EDITED_THERE);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));

    put_text(&mut peer, EDITED_THERE);
    deliver(&mut peer, &owner_save);
    assert_eq!(open_reviews(&peer), 1);
    assert!(recorded(&peer, &owner_saved));
    assert!(files_holding(&peer, EDITED_THERE) > 0);
    let kept = resolve_review(&mut peer, ResolveConflictKind::KeepCurrent, "moment-kept");
    assert_eq!(open_reviews(&peer), 0);
    assert_eq!(text(&mut peer), KEPT_HERE);

    let outcome = pull(
        &relay(vec![typed, reviewer_save]),
        &mut owner_store,
        &NoLiveLeases,
    );
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
    assert_eq!(open_reviews(&owner_store), 0);
    assert!(recorded(&owner_store, &reviewer_saved));
    assert!(files_holding(&owner_store, KEPT_HERE) > 0);
    receive(&peer, &mut owner_store, &kept, "peer").unwrap();
    assert_eq!(open_reviews(&owner_store), 1);
    let answered = resolve_review(
        &mut owner_store,
        ResolveConflictKind::KeepCurrent,
        "moment-answered",
    );
    let applied = receive(&owner_store, &mut peer, &answered, "owner-answer").unwrap();
    assert!(
        matches!(applied, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );

    assert_eq!(open_reviews(&owner_store), 0);
    assert_eq!(open_reviews(&peer), 0);
    assert_eq!(claim(&peer, &key), Some(successor_claim(&answered)));
    assert_eq!(claim(&owner_store, &key), claim(&peer, &key));
    assert_eq!(text(&mut owner_store), EDITED_THERE);
    assert_eq!(text(&mut peer), EDITED_THERE);
    for word in [KEPT_HERE, EDITED_THERE] {
        assert!(files_holding(&owner_store, word) > 0, "{word}");
    }
    assert!(files_holding(&peer, EDITED_THERE) > 0);
    assert!(in_history(&peer, KEPT_HERE) > 0);
    assert_eq!(recovered_copies(&owner_store), vec![KEPT_HERE.to_owned()]);
    assert_eq!(recovered_copies(&peer), vec![EDITED_THERE.to_owned()]);
}

#[test]
fn a_diverging_save_on_a_claim_nothing_replaced_still_opens_a_review() {
    let base = base_of(&[NOTE]);
    for lineage in [None, Some("claim-elsewhere")] {
        let (_scratch, _path, mut store) = open_store();
        seed_identity(&mut store);
        let key = seed_note(&mut store, NOTE, "moment-current", Some(&base));
        let mut save = saved_as(&mut store, "other", &settled('d'), OTHER_NOTE);
        edit(&mut store, &key, KEPT_HERE, "moment-kept-here");
        save.origin_seq = i64::from(lineage.is_some());
        if let Some(lineage) = lineage {
            let update = json!({
                "versionId": "main", "objectId": "object-a", "path": "doc.md",
                "contentKind": "richdoc", "lineageClaimId": lineage, "isBaseState": false
            });
            exec(
                &mut store,
                &format!(
                    "INSERT INTO replication_log (workspace_id,origin_id,origin_seq,op_kind, \
                     payload_json,recorded_at_ms,imported,apply_disposition) \
                     VALUES('ws','other',0,'ydoc.update','{update}',1,1,'applied')"
                ),
            );
        }
        deliver(&mut store, &save);
        assert_eq!(open_reviews(&store), 1, "{lineage:?}");
        assert_eq!(note(&store, &key), (1, KEPT_HERE.to_owned()));
        assert_eq!(text(&mut store), KEPT_HERE);
    }
}

const SAVED: &str = "Typed on the old note, then saved.\n";

#[test]
fn a_save_after_a_refused_update_on_the_replaced_claim_is_in_a_recovered_copy() {
    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    let mut save = saved_as(&mut store, "joiner", &settled('2'), SAVED);
    save.origin_seq = 2;
    let refused = typed_on_replaced_as(&store, &base, &carrier, "joiner", OTHER_NOTE);
    exec(
        &mut store,
        &format!(
            "INSERT INTO replication_log (workspace_id,origin_id,origin_seq,op_kind, \
             payload_json,recorded_at_ms,imported,apply_disposition) \
             VALUES('ws','joiner',0,'ydoc.update','{}',1,1,'refused')",
            refused.payload
        ),
    );
    let mut typed = typed_on_replaced(&store, &base, &carrier, "joiner");
    typed.origin_seq = 1;
    deliver(&mut store, &typed);
    edit(&mut store, &key, EDITED_THERE, "moment-later");
    deliver(&mut store, &save);
    assert_eq!(open_reviews(&store), 0);
    assert_eq!(text(&mut store), EDITED_THERE);
    assert!(recovered_copies(&store).contains(&SAVED.to_owned()));
}
