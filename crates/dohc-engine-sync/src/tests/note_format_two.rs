use super::*;
use crate::conflict_resolve_v1::{
    ConflictResolveV1, EffectContextV1, HeadContentKindV1, HeadV1, LineageTransitionV1, MetadataV1,
    PresentHeadV1, ResolutionV1, ResolveChoiceV1, SuccessorContentKindV1, SuccessorV1,
    build_conflict_resolve_v1,
};
use dohc_engine_collab::ydoc::{reading_body_sequence_here, writing_new_notes_in_format_two_here};
use dohc_engine_collab::{
    ContentKind, DocKey, LocalAppend, SuccessorIdentity, SuccessorIdentityInput,
    fresh_successor_base,
};
use dohc_engine_domain::{
    CreateNamedVersion, DeleteTextFile, ResolveConflictKind, WriteText,
    select_snapshot_by_path_in_tx,
};
use dohc_engine_storage::hex_sha256;

const NOTE: &str = "A note.\n";
const OTHER_NOTE: &str = "Another note.\n";
const DOC: (&str, &str) = ("object-a", "doc.md");
const OTHER: (&str, &str) = ("object-b", "other.md");

fn on<R>(run: impl FnOnce() -> R) -> R {
    reading_body_sequence_here(run)
}

fn with_new_notes<R>(run: impl FnOnce() -> R) -> R {
    writing_new_notes_in_format_two_here(|| on(run))
}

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
    on(|| {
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
    });
}

fn convert(store: &mut EngineStore, key: &DocKey, leases: &dyn LeaseProbe) -> FormatTwoConversion {
    committed(
        store
            .write_with(&NoFaults, |tx| {
                convert_note_to_format_two_in_tx(tx, key, leases, &NoLiveLeases, 21)
            })
            .unwrap(),
    )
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
    assert_eq!(
        on(|| convert(&mut store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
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
            let cut = json!(["ws", "main", object_id, claim, vector, deletes]);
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
    let carrier = on(|| prebuilt(&mut store, 2, None));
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
    on(|| apply_conflict_envelope(to, &parent, &NoFaults, &NoLiveLeases))
        .map(|outcome| outcome.primary)
}

fn claim(store: &EngineStore, key: &DocKey) -> Option<String> {
    dohc_engine_collab::read_marker(store, key)
        .unwrap()
        .and_then(|marker| marker.lineage_claim_id)
}

fn note(store: &EngineStore, key: &DocKey) -> (u8, String) {
    on(|| {
        let doc = dohc_engine_collab::load_persisted(store, key)
            .unwrap()
            .unwrap()
            .doc;
        let projection = doc.project(ContentKind::Richdoc).unwrap().content;
        let settled = doc
            .settled_markdown_source(&projection, || Ok::<_, ()>(None))
            .unwrap();
        (doc.note_schema_version(), settled.unwrap_or(projection))
    })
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
    on(|| {
        client.pull_chat_workspace(
            peer,
            &mut WriterDocCache::new(),
            "ws",
            &NoFaults,
            leases,
            1_000,
        )
    })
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
    on(|| {
        let successor = carrier["lineageTransition"]["successor"]["updateBlobSha256"]
            .as_str()
            .unwrap();
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&owner_store.get_binary_blob(successor).unwrap().unwrap())
            .unwrap();
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, text)
            .unwrap()
    })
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

fn passes_held(store: &mut EngineStore, kind: &str, payload: serde_json::Value) -> bool {
    let op = envelope("owner", 1, kind, payload);
    committed(
        store
            .write_with(&NoFaults, |tx| {
                crate::deferred::passes_held_work(tx, &op, -1)
            })
            .unwrap(),
    )
}

#[test]
fn a_converted_note_projects_the_same_bytes_in_format_two() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    assert_eq!(note(&store, &key), (1, NOTE.to_owned()));
    let expected = on(|| prebuilt(&mut store, 2, None));
    assert_eq!(
        on(|| convert(&mut store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
    assert_eq!(note(&store, &key), (2, NOTE.to_owned()));
    assert_eq!(text(&mut store), NOTE);
    let carrier = carriers(&store).pop().unwrap();
    assert_eq!(carrier, expected);
    assert_eq!(claim(&store, &key), Some(successor_claim(&carrier)));
}

#[test]
fn a_note_without_a_final_newline_converts_and_keeps_its_bytes() {
    let bare = "A note.";
    let (_scratch, _path, mut store) = open_store();
    let key = seed_note(&mut store, bare, "moment-bare", Some(&base_of(&[bare])));
    assert_eq!(
        on(|| convert(&mut store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
    assert_eq!(text(&mut store), bare);
    assert_eq!(note(&store, &key), (2, bare.to_owned()));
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
fn a_second_call_writes_nothing() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    on(|| {
        assert_eq!(
            convert(&mut store, &key, &NoLiveLeases),
            FormatTwoConversion::Converted
        );
        let second = store
            .write_with(&NoFaults, |tx| {
                let changes = |tx: &rusqlite::Transaction<'_>| {
                    tx.query_row("SELECT total_changes()", [], |row| row.get::<_, i64>(0))
                        .map_err(SyncError::corrupt)
                };
                let before = changes(tx)?;
                let conversion =
                    convert_note_to_format_two_in_tx(tx, &key, &NoLiveLeases, &NoLiveLeases, 22)?;
                Ok::<_, SyncError>((conversion, changes(tx)? - before))
            })
            .unwrap();
        assert_eq!(
            second,
            TxnOutcome::Committed((FormatTwoConversion::NothingToConvert, 0))
        );
    });
    assert_eq!(carriers(&store).len(), 1);
}

#[test]
fn a_crash_at_each_commit_converts_once() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
        let faults = ScriptedFaults::crash_at(point);
        let _ = on(|| {
            store.write_with(&*faults, |tx| {
                convert_note_to_format_two_in_tx(tx, &key, &NoLiveLeases, &NoLiveLeases, 21)
            })
        });
        assert!(faults.fired(), "{point:?}");
        let retried = on(|| convert(&mut store, &key, &NoLiveLeases));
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
            on(|| convert(&mut store, &key, &NoLiveLeases)),
            FormatTwoConversion::DoesNotFit(None),
            "{markdown:?}"
        );
        assert_eq!(claim(&store, &key), before, "{markdown:?}");
        assert_eq!(note(&store, &key), (1, markdown.to_owned()));
        assert!(carriers(&store).is_empty(), "{markdown:?}");
    }
}

#[test]
fn a_note_waits_while_it_is_live_unsent_or_switched_off() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    assert_eq!(
        convert(&mut store, &key, &NoLiveLeases),
        FormatTwoConversion::NotNow("note-format-two-off")
    );
    assert_eq!(
        on(|| convert(&mut store, &key, &AlwaysLive)),
        FormatTwoConversion::NotNow("open-here")
    );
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
        on(|| convert(&mut store, &key, &NoLiveLeases)),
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
    assert_eq!(
        on(|| convert(&mut store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
}

#[test]
fn a_peer_at_the_same_state_adopts_the_conversion() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base);
    let (_scratch, mut peer, key) = owner(&base);
    let applied = receive(&owner_store, &mut peer, &carrier, "owner").unwrap();
    assert!(
        matches!(applied, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, NOTE.to_owned()));
    assert_eq!(open_reviews(&peer), 0);
}

#[test]
fn a_peer_with_another_moment_for_the_same_text_adopts_the_conversion() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base);
    let (_scratch, _path, mut peer) = open_store();
    let key = seed_note(&mut peer, NOTE, "moment-peer", Some(&base));
    let applied = receive(&owner_store, &mut peer, &carrier, "owner").unwrap();
    assert!(
        matches!(applied, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, NOTE.to_owned()));
    assert_eq!(open_reviews(&peer), 0);
}

#[test]
fn a_format_one_keep_current_with_no_effects_installs_nothing_here() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, mut owner_store, _owner_key) = owner(&base);
    let carrier = on(|| prebuilt(&mut owner_store, 1, Some("kept-current")));
    let (_scratch, _path, mut peer) = open_store();
    let key = seed_note(&mut peer, NOTE, "moment-peer", Some(&base));
    let before = claim(&peer, &key);
    let received = receive(&owner_store, &mut peer, &carrier, "owner");
    assert!(
        !matches!(received, Ok(ApplyDisposition::Applied(_))),
        "{received:?}"
    );
    assert_eq!(claim(&peer, &key), before);
    assert_eq!(note(&peer, &key), (1, NOTE.to_owned()));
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
fn a_peer_with_no_ydoc_acknowledges_the_conversion_and_pulls_on() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = peer_without_ydoc(&owner_store, &carrier);
    let client = relay(vec![conversion_op(0, &carrier), later_owner_op(1)]);
    let outcome = pull(&client, &mut peer, &NoLiveLeases);
    assert_eq!(pending_cursor(&outcome), Some(2), "{outcome:?}");
    assert_eq!(read_replication_acked_seq(&peer, "ws", "owner").unwrap(), 1);
    assert_eq!(claim(&peer, &key), None);
    assert_eq!(text(&mut peer), NOTE);
    assert_eq!(open_reviews(&peer), 0);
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
fn a_successor_edit_from_a_third_origin_waits_for_a_retained_conversion() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = peer_without_ydoc(&owner_store, &carrier);
    retain(&mut peer, &predecessor_base(&carrier));
    let third_edit = successor_edit(&owner_store, &carrier, "A third edit.\n");
    let mut third = successor_update(&peer, 0, &carrier, &third_edit);
    third.origin_id = "third".to_owned();
    third.recorded_at_ms = 3_000;
    let client = relay(vec![conversion_op(0, &carrier), third]);
    let outcome = pull(&client, &mut peer, &NoLiveLeases);
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, "A third edit.\n".to_owned()));
    assert_eq!(text(&mut peer), "A third edit.\n");
    assert_eq!(read_replication_acked_seq(&peer, "ws", "third").unwrap(), 0);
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
fn a_successor_edit_to_an_open_note_with_no_ydoc_waits_for_a_retained_base() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = peer_without_ydoc(&owner_store, &carrier);
    retain(&mut peer, &predecessor_base(&carrier));
    let third_edit = successor_edit(&owner_store, &carrier, "A third edit.\n");
    let mut third = successor_update(&peer, 0, &carrier, &third_edit);
    third.origin_id = "third".to_owned();
    third.recorded_at_ms = 3_000;
    let client = relay(vec![conversion_op(0, &carrier), third]);
    let held = pull(&client, &mut peer, &OpenNote("object-a"));
    assert!(matches!(held, SyncPassOutcome::Complete { .. }), "{held:?}");
    assert_eq!(retained(&peer, "third"), 1);
    assert_eq!(claim(&peer, &key), None);
    pull(&client, &mut peer, &NoLiveLeases);
    assert_eq!(note(&peer, &key), (2, "A third edit.\n".to_owned()));
}

#[test]
fn a_conversion_does_not_wait_for_a_base_another_note_holds_the_path_of() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, _path, mut peer) = open_store();
    seed_identity(&mut peer);
    seed_at(
        &mut peer,
        ("object-b", "doc.md"),
        OTHER_NOTE,
        "moment-other",
        None,
    );
    hand_over(&owner_store, &mut peer, &carrier);
    retain(&mut peer, &predecessor_base(&carrier));
    put_text(&mut peer, NOTE);
    let before = put_text(&mut peer, OTHER_NOTE);
    let after = put_text(&mut peer, "");
    let delete = envelope(
        "owner",
        1,
        "moment.append",
        json!({
            "momentId": "owner-deleted", "versionId": "main", "objectId": "object-b",
            "objectCreatedAtMs": 1, "path": "doc.md", "recordedAtMs": 2_000,
            "operation": "delete",
            "payloadBeforeBlobSha256": before, "payloadBeforePath": "doc.md",
            "payloadAfterBlobSha256": after, "payloadAfterPath": "doc.md",
            "metadata": {"origin": "sync"},
            "beforePresent": "present", "beforeObjectId": "object-b", "beforeVersionId": "main",
            "beforePath": "doc.md", "beforeBlobSha256": before,
            "beforeUpdatedAtMs": 10, "beforeLatestMomentId": "moment-other",
            "beforeMetadata": {"origin": "sync"}
        }),
    );
    let client = relay(vec![conversion_op(0, &carrier), delete]);
    let outcome = pull(&client, &mut peer, &OpenNote("object-a"));
    assert_eq!(pending_cursor(&outcome), Some(2), "{outcome:?}");
    assert_eq!(read_replication_acked_seq(&peer, "ws", "owner").unwrap(), 1);
    assert_eq!(retained(&peer, "owner"), 0);
}

#[test]
fn a_resolve_named_in_another_case_has_no_scope_and_is_checked() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, _key) = peer_without_ydoc(&owner_store, &carrier);
    let mut shouting = carrier.clone();
    shouting["conflictId"] = json!(carrier["conflictId"].as_str().unwrap().to_uppercase());
    let op = conversion_op(0, &shouting);
    retain(&mut peer, &op);
    assert_eq!(crate::deferred::hold_key(&op), "owner");
    crate::deferred::claim_report(
        &mut peer,
        "ws",
        std::slice::from_ref(&op),
        &[],
        &mut None,
        &NoFaults,
    )
    .unwrap();
    let checked: i64 = peer
        .read_with(|conn| {
            conn.query_row(
                "SELECT checked_sequence FROM relay_deferred_ops WHERE origin_id='owner'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert!(checked > 0, "{checked}");
}

#[test]
fn a_conversion_before_its_base_from_another_origin_leaves_the_peer_on_the_base() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = peer_without_ydoc(&owner_store, &carrier);
    let owner_edit = successor_edit(&owner_store, &carrier, "An owner edit.\n");
    let client = relay(vec![
        conversion_op(0, &carrier),
        predecessor_base(&carrier),
        successor_update(&peer, 1, &carrier, &owner_edit),
        later_owner_op(2),
    ]);
    let outcome = pull(&client, &mut peer, &NoLiveLeases);
    assert_eq!(pending_cursor(&outcome), Some(4), "{outcome:?}");
    assert_eq!(
        read_replication_acked_seq(&peer, "ws", "creator").unwrap(),
        0
    );
    assert_eq!(read_replication_acked_seq(&peer, "ws", "owner").unwrap(), 2);
    assert_eq!(retained(&peer, "owner"), 0);
    assert_eq!(
        claim(&peer, &key).as_deref(),
        Some(predecessor_claim(&carrier))
    );
    assert_eq!(text(&mut peer), NOTE);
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
fn a_conversion_held_behind_an_open_note_holds_only_that_note() {
    let (base, other_base) = (base_of(&[NOTE]), base_of(&[OTHER_NOTE]));
    let (_owner_scratch, _owner_path, mut owner_store) = open_store();
    seed_at(&mut owner_store, DOC, NOTE, "moment-current", Some(&base));
    seed_at(
        &mut owner_store,
        OTHER,
        OTHER_NOTE,
        "moment-other",
        Some(&other_base),
    );
    let carrier = on(|| prebuilt_at(&mut owner_store, DOC, 2, None));
    let other_carrier = on(|| prebuilt_at(&mut owner_store, OTHER, 2, None));
    let (_scratch, _path, mut peer) = open_store();
    seed_identity(&mut peer);
    let key = seed_at(&mut peer, DOC, NOTE, "moment-current", Some(&base));
    let other_key = seed_at(
        &mut peer,
        OTHER,
        OTHER_NOTE,
        "moment-other",
        Some(&other_base),
    );
    hand_over(&owner_store, &mut peer, &carrier);
    hand_over(&owner_store, &mut peer, &other_carrier);
    let owner_edit = successor_edit(&owner_store, &carrier, "An owner edit.\n");
    let client = relay(vec![
        conversion_op(0, &carrier),
        conversion_op(1, &other_carrier),
        new_note_op(&mut peer, 2),
        successor_update(&peer, 3, &carrier, &owner_edit),
    ]);
    let held = pull(&client, &mut peer, &OpenNote("object-a"));
    assert!(matches!(held, SyncPassOutcome::Complete { .. }), "{held:?}");
    assert_eq!(
        claim(&peer, &other_key),
        Some(successor_claim(&other_carrier))
    );
    assert_eq!(note(&peer, &other_key), (2, OTHER_NOTE.to_owned()));
    assert_eq!(read_at(&mut peer, "notes.md").as_deref(), Some(NEW_NOTE));
    assert_ne!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (1, NOTE.to_owned()));
    let reshaped = |field: &str, value: serde_json::Value| {
        let mut carrier = other_carrier.clone();
        carrier[field] = value;
        carrier
    };
    let file = "moment.append";
    for (label, kind, payload, passes) in [
        (
            "a rename of the held note",
            file,
            json!({"objectId": "object-a", "beforePath": "doc.md", "path": "renamed.md"}),
            false,
        ),
        (
            "a move of the held note",
            file,
            json!({"objectId": "object-a", "beforePath": "doc.md", "path": "notes/doc.md"}),
            false,
        ),
        (
            "a delete of the held note",
            file,
            json!({"objectId": "object-a", "path": "doc.md", "operation": "delete"}),
            false,
        ),
        (
            "a new note at the held path",
            file,
            json!({"objectId": "object-z", "path": "Doc.md"}),
            false,
        ),
        (
            "a new note elsewhere",
            file,
            json!({"objectId": "object-z", "path": "elsewhere.md"}),
            true,
        ),
        (
            "a conversion of another note",
            "conflict.resolve",
            other_carrier.clone(),
            true,
        ),
        (
            "a resolve with an effect",
            "conflict.resolve",
            reshaped("effects", json!([{"kind": "write"}])),
            false,
        ),
        (
            "a resolve that took the other side",
            "conflict.resolve",
            reshaped("resolution", json!("applied-incoming")),
            false,
        ),
    ] {
        assert_eq!(passes_held(&mut peer, kind, payload), passes, "{label}");
    }
    let closed = pull(&client, &mut peer, &NoLiveLeases);
    assert!(
        matches!(closed, SyncPassOutcome::Complete { .. }),
        "{closed:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, "An owner edit.\n".to_owned()));
    assert_eq!(read_replication_acked_seq(&peer, "ws", "owner").unwrap(), 3);
}

#[test]
fn a_note_too_large_for_format_two_does_not_fit() {
    let large = vec!["p"; 50_000].join("\n\n") + "\n";
    let (_scratch, _path, mut store) = open_store();
    let key = seed_note(
        &mut store,
        &large,
        "moment-large",
        Some(&base_of(&[&large])),
    );
    let before = claim(&store, &key);
    let FormatTwoConversion::DoesNotFit(Some(over)) =
        on(|| convert(&mut store, &key, &NoLiveLeases))
    else {
        panic!("the note fits format 2");
    };
    assert_eq!(
        (over.limit, over.unit, over.max),
        ("maxStructVisits", "struct visits", 400_000)
    );
    assert!(over.used > over.max, "{over:?}");
    assert_eq!(claim(&store, &key), before);
    assert_eq!(note(&store, &key).0, 1);
    assert!(carriers(&store).is_empty());
}

#[test]
fn a_peer_on_a_third_lineage_reviews_the_conversion() {
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base_of(&[NOTE]));
    let (_scratch, mut peer, key) = owner(&base_of(&["A draft.\n", NOTE]));
    let before = claim(&peer, &key);
    assert_ne!(before.as_deref(), Some(predecessor_claim(&carrier)));
    receive(&owner_store, &mut peer, &carrier, "owner").unwrap();
    assert_eq!(claim(&peer, &key), before);
    assert_eq!(open_reviews(&peer), 1);
    assert_eq!(text(&mut peer), NOTE);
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

#[test]
fn a_peer_with_the_note_open_holds_the_conversion_until_it_closes() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, owner_store, carrier) = prebuilt_owner(&base);
    let (_scratch, _path, mut peer) = open_store();
    seed_identity(&mut peer);
    let key = seed_note(&mut peer, NOTE, "moment-current", Some(&base));
    hand_over(&owner_store, &mut peer, &carrier);
    let later = version_create_with_shipped_snapshots("later-peer", "later-version", Vec::new());
    let client = relay(vec![conversion_op(0, &carrier), later]);
    let before = claim(&peer, &key);
    let held = pull(&client, &mut peer, &AlwaysLive);
    assert!(matches!(held, SyncPassOutcome::Complete { .. }), "{held:?}");
    assert_eq!(
        read_replication_acked_seq(&peer, "ws", "later-peer").unwrap(),
        0
    );
    assert_eq!(claim(&peer, &key), before);
    assert_ne!(before, Some(successor_claim(&carrier)));
    let closed = pull(&client, &mut peer, &NoLiveLeases);
    assert!(
        matches!(closed, SyncPassOutcome::Complete { .. }),
        "{closed:?}"
    );
    assert_eq!(claim(&peer, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&peer, &key), (2, NOTE.to_owned()));
}

fn convert_all(
    store: &mut EngineStore,
    after: Option<&str>,
    budget: usize,
    here: &dyn LeaseProbe,
) -> FormatTwoPass {
    convert_all_elsewhere(store, after, budget, here, &NoLiveLeases)
}

fn convert_all_elsewhere(
    store: &mut EngineStore,
    after: Option<&str>,
    budget: usize,
    here: &dyn LeaseProbe,
    elsewhere: &dyn LeaseProbe,
) -> FormatTwoPass {
    with_new_notes(|| {
        convert_notes_to_format_two(
            store,
            "ws",
            after,
            None,
            budget,
            here,
            elsewhere,
            &|_, _, _| Ok(None),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
        .unwrap()
    })
}

fn changes(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| conn.query_row("SELECT total_changes()", [], |row| row.get(0)))
        .unwrap()
}

#[test]
fn the_pass_converts_within_its_budget_and_resumes_where_it_stopped() {
    let (_scratch, _path, mut store) = open_store();
    let keys: Vec<DocKey> = (1..=5)
        .map(|n| {
            let text = format!("Note {n}.\n");
            let (object, path) = (format!("note-{n}"), format!("note-{n}.md"));
            seed_at(
                &mut store,
                (&object, &path),
                &text,
                &format!("moment-{n}"),
                Some(&base_of(&[&text])),
            )
        })
        .collect();
    let off = convert_notes_to_format_two(
        &mut store,
        "ws",
        None,
        None,
        2,
        &NoLiveLeases,
        &NoLiveLeases,
        &|_, _, _| Ok(None),
        dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
        &NoFaults,
        21,
    )
    .unwrap();
    assert!(off.off);
    assert_eq!(off.converted.len(), 0);
    let first = convert_all(&mut store, None, 2, &NoLiveLeases);
    assert_eq!(
        (first.converted.as_slice(), first.resume_after.as_deref()),
        (&keys[..2], Some("note-2"))
    );
    let second = convert_all(&mut store, first.resume_after.as_deref(), 2, &NoLiveLeases);
    assert_eq!(
        (second.converted.as_slice(), second.resume_after.as_deref()),
        (&keys[2..4], Some("note-4"))
    );
    let third = convert_all(&mut store, second.resume_after.as_deref(), 2, &NoLiveLeases);
    assert_eq!((third.converted.len(), third.resume_after), (1, None));
    for (n, key) in keys.iter().enumerate() {
        assert_eq!(note(&store, key), (2, format!("Note {}.\n", n + 1)));
    }
    assert_eq!(carriers(&store).len(), 5);
    let before = changes(&store);
    let again = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((again.converted.len(), again.unchanged), (0, 5));
    assert_eq!(changes(&store), before);
    assert_eq!(carriers(&store).len(), 5);
}

#[test]
fn the_pass_converts_only_the_note_it_names() {
    let (_scratch, _path, mut store) = open_store();
    let keys: Vec<DocKey> = (1..=2)
        .map(|n| {
            let text = format!("Note {n}.\n");
            let (object, path) = (format!("note-{n}"), format!("note-{n}.md"));
            seed_at(
                &mut store,
                (&object, &path),
                &text,
                &format!("moment-{n}"),
                Some(&base_of(&[&text])),
            )
        })
        .collect();
    let pass = on(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            Some("note-2"),
            1,
            &NoLiveLeases,
            &NoLiveLeases,
            &|_, _, _| Ok(None),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
        .unwrap()
    });
    assert_eq!(
        (pass.converted.as_slice(), pass.resume_after),
        (&keys[1..], None)
    );
    assert_eq!(note(&store, &keys[0]).0, 1);
    assert_eq!(note(&store, &keys[1]).0, 2);
}

#[test]
fn the_pass_skips_an_open_note_and_converts_it_on_the_next_run() {
    let (_scratch, _path, mut store) = open_store();
    let key = seed_note(&mut store, NOTE, "moment-a", Some(&base_of(&[NOTE])));
    let other = seed_at(
        &mut store,
        OTHER,
        OTHER_NOTE,
        "moment-b",
        Some(&base_of(&[OTHER_NOTE])),
    );
    let held = convert_all(&mut store, None, 10, &OpenNote("object-a"));
    assert_eq!(held.converted.len(), 1);
    assert_eq!(
        held.skipped,
        vec![(key.clone(), "doc.md".to_owned(), "open-here")]
    );
    assert_eq!(note(&store, &key).0, 1);
    assert_eq!(note(&store, &other).0, 2);
    let closed = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((closed.converted.len(), closed.unchanged), (1, 1));
    assert!(closed.skipped.is_empty());
    assert_eq!(note(&store, &key), (2, NOTE.to_owned()));
}

#[test]
fn the_pass_converts_only_the_main_version() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    VersionedTextStore::new(&mut store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: "ws".to_owned(),
                from_version_id: "main".to_owned(),
                new_version_id: "named".to_owned(),
                name: "Named".to_owned(),
                now_ms: 15,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    let named = DocKey::new("ws", "named", "object-a").unwrap();
    dohc_engine_collab::claim_base(
        &mut store,
        &named,
        ContentKind::Richdoc,
        &base_of(&[NOTE]),
        &NoFaults,
        16,
    )
    .unwrap();
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((pass.converted.len(), pass.unchanged), (1, 0));
    assert_eq!(note(&store, &key), (2, NOTE.to_owned()));
    assert_eq!(note(&store, &named), (1, NOTE.to_owned()));
}

#[test]
fn the_pass_names_a_note_too_large_for_format_two_and_leaves_it() {
    let large = vec!["p"; 50_000].join("\n\n") + "\n";
    let (_scratch, _path, mut store) = open_store();
    let key = seed_note(
        &mut store,
        &large,
        "moment-large",
        Some(&base_of(&[&large])),
    );
    let before = (claim(&store, &key), changes(&store));
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    let [(named, path, Some(over))] = pass.does_not_fit.as_slice() else {
        panic!("{:?}", pass.does_not_fit);
    };
    assert_eq!(
        (named, path.as_str(), over.limit),
        (&key, "doc.md", "maxStructVisits")
    );
    assert_eq!(pass.converted.len(), 0);
    assert_eq!((claim(&store, &key), changes(&store)), before);
    assert_eq!(note(&store, &key).0, 1);
    assert!(carriers(&store).is_empty());
}

fn local_note(
    store: &mut EngineStore,
    text: &str,
    base: &[u8],
    seed_source: Option<&str>,
) -> DocKey {
    let key = seed_note(store, text, "moment-local", None);
    dohc_engine_collab::record_local_update(
        store,
        &mut WriterDocCache::new(),
        &key,
        base,
        LocalAppend {
            marker: Some(dohc_engine_collab::MarkerCreation {
                path: Some("doc.md"),
                content_kind: ContentKind::Richdoc,
                regime: dohc_engine_collab::Regime::LocalOnly,
            }),
            is_seed: seed_source.is_some(),
            seed_source_sha256: seed_source,
            ..Default::default()
        },
        &NoFaults,
        12,
        |_, _, _| Ok(()),
    )
    .unwrap();
    key
}

fn projected(store: &EngineStore, key: &DocKey) -> String {
    on(|| {
        dohc_engine_collab::load_persisted(store, key)
            .unwrap()
            .unwrap()
            .doc
            .project(ContentKind::Richdoc)
            .unwrap()
            .content
    })
}

fn settled_local_note(store: &mut EngineStore, text: &str) -> DocKey {
    let key = local_note(store, text, &base_of(&[text]), None);
    let projected = projected(store, &key);
    settle(store, &projected);
    key
}

fn settle(store: &mut EngineStore, settled: &str) {
    exec(
        store,
        &format!(
            "UPDATE ydoc_docs SET last_settled_sha='{}', pending_authors_json='[]'",
            hex_sha256(settled.as_bytes())
        ),
    );
}

fn head(store: &EngineStore, key: &DocKey) -> (i64, i64) {
    let marker = dohc_engine_collab::read_marker(store, key)
        .unwrap()
        .unwrap();
    (marker.head_update_seq, marker.head_snapshot_seq)
}

fn exec(store: &mut EngineStore, sql: &str) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(sql).map_err(SyncError::persist)
        })
        .unwrap();
}

#[test]
fn a_bare_local_marker_in_a_synced_workspace_counts_as_unchanged() {
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    assert_eq!(
        convert_all(&mut store, None, 10, &NoLiveLeases)
            .converted
            .len(),
        1
    );
    assert_eq!(head(&store, &key), (0, 0));
    exec(
        &mut store,
        "INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) \
         VALUES('ws','probe-origin','epoch','stream',1); \
         INSERT INTO sync_relay_cursors(workspace_id,cursor,replication_epoch,stream_identity) \
         VALUES('ws','0','epoch','stream');",
    );
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((pass.unchanged, pass.skipped), (1, Vec::new()));
}

#[test]
fn a_held_local_note_keeps_its_cache() {
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    exec(
        &mut store,
        &format!(
            "INSERT INTO capture_file_holds VALUES('ws','main','object-a','doc.md','{}',5,\
             'ydoc-resolution-not-representable',1,1,0)",
            "a".repeat(64)
        ),
    );
    let before = head(&store, &key);
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!(
        pass.skipped,
        vec![(key.clone(), "doc.md".to_owned(), "held")]
    );
    assert_eq!(head(&store, &key), before);
}

#[test]
fn a_local_note_with_an_unsettled_edit_keeps_it_whatever_the_file_proof() {
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    edit(&mut store, &key, OTHER_NOTE, "moment-edit");
    exec(&mut store, "UPDATE ydoc_docs SET pending_authors_json='[]'");
    let before = head(&store, &key);
    let settled = hex_sha256(NOTE.as_bytes());
    let pass = with_new_notes(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            10,
            &NoLiveLeases,
            &NoLiveLeases,
            &|_, _, _| Ok(Some(settled.clone())),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
        .unwrap()
    });
    assert_eq!(
        pass.skipped,
        vec![(key.clone(), "doc.md".to_owned(), "ydoc-unsettled")]
    );
    assert_eq!(head(&store, &key), before);
    assert_eq!(note(&store, &key), (1, OTHER_NOTE.to_owned()));
    let projected = projected(&store, &key);
    settle(&mut store, &projected);
    let settled = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((settled.converted.len(), head(&store, &key)), (1, (0, 0)));
}

#[test]
fn a_settled_local_note_that_keeps_its_files_bytes_drops_its_cache() {
    let file = "A note.";
    let kept = dohc_engine_collab::Ydoc::wire();
    kept.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, file)
        .unwrap();
    let (_scratch, _path, mut store) = open_store();
    let key = local_note(&mut store, file, &kept.encode_full_state(), None);
    assert_ne!(projected(&store, &key), file);
    settle(&mut store, file);
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((pass.converted.len(), pass.skipped), (1, Vec::new()));
    assert_eq!(head(&store, &key), (0, 0));
    assert_eq!(text(&mut store), file);
}

#[test]
fn a_deleted_local_note_counts_as_unchanged_and_keeps_its_cache() {
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    VersionedTextStore::new(&mut store)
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
    let before = head(&store, &key);
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((pass.unchanged, pass.converted.len()), (1, 0));
    assert_eq!(head(&store, &key), before);
}

#[test]
fn a_local_note_whose_file_format_two_cannot_hold_keeps_its_cache() {
    let linked = "Run [`npm install`](https://example.com) first\n";
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    write(&mut store, linked, "moment-linked", 13);
    let before = (head(&store, &key), changes(&store));
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!(
        pass.does_not_fit,
        vec![(key.clone(), "doc.md".to_owned(), None)]
    );
    assert_eq!((head(&store, &key), changes(&store)), before);
}

#[test]
fn a_local_only_workspace_drops_its_format_one_cache_offline() {
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    assert_eq!(note(&store, &key), (1, NOTE.to_owned()));
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!(pass.skipped, Vec::new());
    assert_eq!(pass.converted.len(), 1);
    assert_eq!(head(&store, &key), (0, 0));
    assert_eq!(text(&mut store), NOTE);
    assert!(carriers(&store).is_empty());
    let journaled: i64 = store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM replication_log", [], |row| row.get(0))
        })
        .unwrap();
    assert_eq!(journaled, 0);
    let before = changes(&store);
    let again = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!((again.converted.len(), again.unchanged), (0, 1));
    assert_eq!(changes(&store), before);
}

#[test]
fn a_local_only_note_waits_while_new_notes_are_written_in_format_one() {
    let (_scratch, _path, mut store) = open_store();
    let key = settled_local_note(&mut store, NOTE);
    let before = (head(&store, &key), changes(&store));
    let pass = on(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            10,
            &NoLiveLeases,
            &NoLiveLeases,
            &|_, _, _| Ok(None),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
        .unwrap()
    });
    assert_eq!(
        (pass.converted.len(), pass.skipped),
        (
            0,
            vec![(
                key.clone(),
                "doc.md".to_owned(),
                "local-new-notes-format-one"
            )]
        )
    );
    assert_eq!((head(&store, &key), changes(&store)), before);
    assert_eq!(
        convert_all(&mut store, None, 10, &NoLiveLeases)
            .converted
            .len(),
        1
    );
}

#[test]
fn a_local_only_note_in_format_two_is_not_listed_while_new_notes_are_format_one() {
    let (_scratch, _path, mut store) = open_store();
    let base = dohc_engine_collab::ydoc::format_two_note_for_test(NOTE).encode_full_state();
    on(|| local_note(&mut store, NOTE, &base, None));
    let pass = on(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            10,
            &NoLiveLeases,
            &NoLiveLeases,
            &|_, _, _| Ok(None),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
        .unwrap()
    });
    assert_eq!(
        (pass.converted.len(), pass.unchanged, pass.skipped),
        (0, 1, vec![])
    );
}

#[test]
fn a_pristine_local_seed_is_dropped_only_with_the_callers_file_proof() {
    let (_scratch, _path, mut store) = open_store();
    let source = hex_sha256(NOTE.as_bytes());
    let key = local_note(&mut store, NOTE, &base_of(&[NOTE]), Some(&source));
    let unproven = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!(
        unproven.skipped,
        vec![(key.clone(), "doc.md".to_owned(), "ydoc-unsettled")]
    );
    assert_eq!(head(&store, &key), (1, 0));
    let file_proof = |_: &EngineStore, proven: &DocKey, path: &str| {
        Ok((proven.object_id == "object-a" && path == "doc.md").then(|| source.clone()))
    };
    let proven = with_new_notes(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            10,
            &NoLiveLeases,
            &NoLiveLeases,
            &file_proof,
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
        .unwrap()
    });
    assert_eq!((proven.converted.len(), proven.skipped), (1, Vec::new()));
    assert_eq!(head(&store, &key), (0, 0));
    assert_eq!(text(&mut store), NOTE);
}

#[test]
fn a_zero_budget_is_refused_and_converts_nothing() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    let refused = on(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            0,
            &NoLiveLeases,
            &NoLiveLeases,
            &|_, _, _| Ok(None),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
    });
    assert!(matches!(refused, Err(SyncError::InvalidInput { .. })));
    assert_eq!(note(&store, &key).0, 1);
    assert!(carriers(&store).is_empty());
}

#[test]
fn a_sqlite_engine_failure_stops_the_pass_and_a_bad_row_fails_only_its_note() {
    let corrupt = |source: rusqlite::Error| {
        SyncError::Storage(dohc_engine_storage::StorageError::StateCorrupt {
            source: Some(Box::new(source)),
        })
    };
    let io = rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR),
        None,
    );
    let row =
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, "bad".into());
    let fatal = |source| {
        !crate::conflict_resolve_v1::note_format_two::fails_only_the_note(&corrupt(source))
    };
    assert!(fatal(io));
    assert!(!fatal(row));
}

#[test]
fn a_damaged_note_is_reported_and_the_pass_goes_on() {
    for damaged in ["snapshot_blob_sha256", "state_vector_blob_sha256"] {
        pass_over_a_damaged_note(damaged);
    }
}

fn pass_over_a_damaged_note(damaged: &str) {
    let (_scratch, _path, mut store) = open_store();
    let keys: Vec<DocKey> = (1..=3)
        .map(|n| {
            let text = format!("Note {n}.\n");
            let (object, path) = (format!("note-{n}"), format!("note-{n}.md"));
            seed_at(
                &mut store,
                (&object, &path),
                &text,
                &format!("moment-{n}"),
                Some(&base_of(&[&text])),
            )
        })
        .collect();
    store
        .write_with(&NoFaults, |tx| {
            let blob: String = tx
                .query_row(
                    &format!("SELECT {damaged} FROM ydoc_snapshots WHERE object_id='note-2'"),
                    [],
                    |row| row.get(0),
                )
                .map_err(SyncError::persist)?;
            let mut bytes: Vec<u8> = tx
                .query_row(
                    "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                    [&blob],
                    |row| row.get(0),
                )
                .map_err(SyncError::persist)?;
            let last = bytes.len() - 1;
            bytes[last] ^= 1;
            tx.execute(
                "UPDATE binary_blobs SET bytes=?2 WHERE sha256=?1",
                params![blob, bytes],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let pass = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!(pass.converted.len(), 2, "{damaged}");
    assert_eq!(
        pass.failed
            .iter()
            .map(|(object_id, path, _)| (object_id.as_str(), path.as_str()))
            .collect::<Vec<_>>(),
        vec![(keys[1].object_id.as_str(), "note-2.md")],
        "{damaged}"
    );
    assert_eq!(note(&store, &keys[0]).0, 2);
    assert_eq!(note(&store, &keys[2]).0, 2);
    assert_eq!(pass.resume_after, None);
}

#[test]
fn bad_ids_fail_one_by_one_and_the_pass_reaches_the_note_after_them() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    let bad: Vec<String> = (0..10)
        .map(|n| format!("a{}{n:02}", char::from(1)))
        .collect();
    for n in 0..10 {
        exec(
            &mut store,
            &format!(
                "INSERT INTO file_objects(workspace_id,object_id,created_at_ms) \
                 VALUES('ws','a'||char(1)||'{n:02}',1); \
                 INSERT INTO ydoc_docs(workspace_id,version_id,object_id,content_kind,updated_at_ms) \
                 VALUES('ws','main','a'||char(1)||'{n:02}','richdoc',1)"
            ),
        );
    }
    let first = convert_all(&mut store, None, 10, &NoLiveLeases);
    assert_eq!(
        first
            .failed
            .iter()
            .map(|(object_id, _, _)| object_id.clone())
            .collect::<Vec<_>>(),
        bad
    );
    assert!(first.converted.is_empty());
    assert_eq!(first.resume_after.as_deref(), Some(bad[9].as_str()));
    let second = convert_all(&mut store, first.resume_after.as_deref(), 10, &NoLiveLeases);
    assert_eq!(
        (second.converted, second.resume_after),
        (vec![key.clone()], None)
    );
    assert_eq!(note(&store, &key), (2, NOTE.to_owned()));
}

#[test]
fn an_empty_id_in_the_first_batch_fails_and_the_next_batch_resumes_after_it() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    exec(
        &mut store,
        "INSERT INTO file_objects(workspace_id,object_id,created_at_ms) VALUES('ws','',1); \
         INSERT INTO ydoc_docs(workspace_id,version_id,object_id,content_kind,updated_at_ms) \
         VALUES('ws','main','','richdoc',1)",
    );
    let first = convert_all(&mut store, None, 1, &NoLiveLeases);
    assert_eq!(
        first
            .failed
            .iter()
            .map(|(object_id, _, _)| object_id.as_str())
            .collect::<Vec<_>>(),
        vec![""]
    );
    assert!(first.converted.is_empty());
    assert_eq!(first.resume_after.as_deref(), Some(""));
    let second = convert_all(&mut store, first.resume_after.as_deref(), 1, &NoLiveLeases);
    assert_eq!(
        (second.converted, second.resume_after),
        (vec![key.clone()], None)
    );
}

#[test]
fn an_unreadable_path_after_the_batch_does_not_stop_the_notes_before_it() {
    let (_scratch, _path, mut store) = open_store();
    let keys: Vec<DocKey> = (1..=3)
        .map(|n| {
            let text = format!("Note {n}.\n");
            let (object, path) = (format!("note-{n}"), format!("note-{n}.md"));
            seed_at(
                &mut store,
                (&object, &path),
                &text,
                &format!("moment-{n}"),
                Some(&base_of(&[&text])),
            )
        })
        .collect();
    exec(
        &mut store,
        "UPDATE snapshots SET path=CAST(X'FF' AS TEXT) WHERE object_id='note-2'",
    );
    let first = convert_all(&mut store, None, 1, &NoLiveLeases);
    assert_eq!(first.converted, vec![keys[0].clone()]);
    let rest = convert_all(&mut store, first.resume_after.as_deref(), 10, &NoLiveLeases);
    assert_eq!(
        rest.failed
            .iter()
            .map(|(object_id, _, _)| object_id.as_str())
            .collect::<Vec<_>>(),
        vec!["note-2"]
    );
    assert_eq!(rest.converted, vec![keys[2].clone()]);
}

#[test]
fn a_damaged_unsent_edit_stops_the_pass_instead_of_failing_a_note() {
    let (_scratch, mut store, _key) = owner(&base_of(&[NOTE]));
    exec(
        &mut store,
        "INSERT INTO replication_log \
         (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
         VALUES('ws','origin-damaged',1,'collection.update','{',1,0)",
    );
    let result = on(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            10,
            &NoLiveLeases,
            &NoLiveLeases,
            &|_, _, _| Ok(None),
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
    });
    assert!(result.is_err(), "{result:?}");
}

#[test]
fn a_note_open_in_this_workspace_folder_is_skipped_as_open_here() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    let registry = dohc_engine_collab::LeaseRegistry::new();
    let folder = registry.scoped(std::path::Path::new("workspace-folder"));
    let _open = folder.acquire(&key).unwrap();
    assert!(!registry.is_live(&key));
    let pass = convert_all(&mut store, None, 10, &folder);
    assert_eq!(
        pass.skipped,
        vec![(key.clone(), "doc.md".to_owned(), "open-here")]
    );
    assert_eq!(note(&store, &key).0, 1);
}

#[test]
fn a_note_live_on_the_relay_is_skipped_as_open_elsewhere_and_converts_once_it_closes() {
    let (_scratch, mut store, key) = owner(&base_of(&[NOTE]));
    let other = seed_at(
        &mut store,
        OTHER,
        OTHER_NOTE,
        "moment-b",
        Some(&base_of(&[OTHER_NOTE])),
    );
    let first = convert_all_elsewhere(&mut store, None, 10, &NoLiveLeases, &OpenNote("object-a"));
    assert_eq!(
        first.skipped,
        vec![(key.clone(), "doc.md".to_owned(), "open-elsewhere")]
    );
    assert_eq!(first.converted, vec![other]);
    let again = convert_all_elsewhere(&mut store, None, 10, &NoLiveLeases, &OpenNote("object-b"));
    assert_eq!(
        (again.converted, again.unchanged, again.skipped),
        (vec![key.clone()], 1, Vec::new())
    );
}

#[test]
fn a_storage_failure_reading_the_file_proof_stops_the_pass() {
    let (_scratch, _path, mut store) = open_store();
    let source = hex_sha256(NOTE.as_bytes());
    let key = local_note(&mut store, NOTE, &base_of(&[NOTE]), Some(&source));
    let file_proof = |_: &EngineStore, _: &DocKey, _: &str| {
        Err(dohc_engine_collab::CollabError::Storage(
            dohc_engine_storage::StorageError::persist_public(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR),
                None,
            )),
        ))
    };
    let stopped = with_new_notes(|| {
        convert_notes_to_format_two(
            &mut store,
            "ws",
            None,
            None,
            10,
            &NoLiveLeases,
            &NoLiveLeases,
            &file_proof,
            dohc_engine_collab::new_note_schema_version(ContentKind::Richdoc) == 2,
            &NoFaults,
            21,
        )
    });
    assert!(matches!(stopped, Err(SyncError::Storage(_))), "{stopped:?}");
    assert_eq!(head(&store, &key), (1, 0));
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
    assert_eq!(
        on(|| convert(&mut store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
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
    let typed = on(|| {
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(base).unwrap();
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, text)
            .unwrap()
    });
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

#[test]
fn a_save_of_a_successor_edit_by_a_device_that_typed_on_the_replaced_claim_is_not_buried() {
    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    let typed = typed_on_replaced(&store, &base, &carrier, "settler");
    let outcome = pull(&relay(vec![typed]), &mut store, &NoLiveLeases);
    assert_eq!(pending_cursor(&outcome), Some(1), "{outcome:?}");
    let saved = crate::ydoc_apply::ydoc_apply_moment_id(&key, "doc.md", "peer", 0);
    let save = saved_as(&mut store, "settler", &saved, "A peer's edit.\n");
    let waits = on(|| {
        crate::moment_apply::apply_moment_envelope(
            &mut store,
            &save,
            &NoFaults,
            &crate::ydoc_apply::AlwaysLive,
            &dohc_engine_collab::live_update_application::ReleasedTails::default(),
        )
    });
    assert!(
        matches!(waits, Err(SyncError::RetryableState { .. })),
        "{waits:?}"
    );
    assert!(!recorded(&store, &saved));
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
    on(|| {
        VersionedTextStore::new(store).resolve_text_conflict_with(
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
    })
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
fn a_kept_review_of_an_edited_conversion_is_reviewed_once_there_and_converges() {
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    let later = later_edit(&mut owner_store, &key, EDITED_THERE);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));
    let kept = resolve_review(&mut peer, ResolveConflictKind::KeepCurrent, "moment-kept");
    assert_eq!(predecessor_claim(&kept), successor_claim(&carrier));
    put_text(&mut owner_store, KEPT_HERE);
    receive(&peer, &mut owner_store, &kept, "peer").unwrap();
    assert_eq!(open_reviews(&owner_store), 1);
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&carrier)));
    assert_eq!(text(&mut owner_store), EDITED_THERE);
    assert_eq!(note(&owner_store, &key), (2, EDITED_THERE.to_owned()));

    let answered = resolve_review(
        &mut owner_store,
        ResolveConflictKind::KeepCurrent,
        "moment-answered",
    );
    assert_eq!(predecessor_claim(&answered), successor_claim(&kept));
    put_text(&mut peer, EDITED_THERE);
    let applied = receive(&owner_store, &mut peer, &answered, "owner-answer").unwrap();
    assert!(
        matches!(applied, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );
    assert_eq!(open_reviews(&peer), 0);
    assert_eq!(claim(&peer, &key), Some(successor_claim(&answered)));
    assert_eq!(claim(&owner_store, &key), claim(&peer, &key));
    assert_eq!(text(&mut peer), EDITED_THERE);
    assert_eq!(note(&peer, &key), (2, EDITED_THERE.to_owned()));
}

#[test]
fn an_applied_review_of_an_edited_conversion_takes_its_latest_text_and_converges() {
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    let later = later_edit(&mut owner_store, &key, EDITED_THERE);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));
    let taken = resolve_review(
        &mut peer,
        ResolveConflictKind::ApplyIncoming,
        "moment-taken",
    );
    assert_eq!(predecessor_claim(&taken), successor_claim(&carrier));
    assert_eq!(text(&mut peer), EDITED_THERE);
    assert_eq!(note(&peer, &key), (2, EDITED_THERE.to_owned()));
    put_text(&mut owner_store, KEPT_HERE);
    let applied = receive(&peer, &mut owner_store, &taken, "peer").unwrap();
    assert!(
        matches!(applied, ApplyDisposition::Applied(_)),
        "{applied:?}"
    );
    assert_eq!(open_reviews(&owner_store), 0);
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&taken)));
    assert_eq!(text(&mut owner_store), EDITED_THERE);
    assert_eq!(note(&owner_store, &key), (2, EDITED_THERE.to_owned()));
}

#[test]
fn a_merged_review_of_a_conversion_builds_on_it_and_the_converter_adopts_it() {
    const MERGED: &str = "Merged on the reviewing desktop.\n";
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, None);
    let merged = resolve_review(
        &mut peer,
        ResolveConflictKind::ApplyMerged {
            text: MERGED.to_owned(),
        },
        "moment-merged",
    );
    assert_eq!(predecessor_claim(&merged), successor_claim(&carrier));
    put_text(&mut owner_store, KEPT_HERE);
    put_text(&mut owner_store, MERGED);
    receive(&peer, &mut owner_store, &merged, "peer").unwrap();
    assert_eq!(open_reviews(&owner_store), 0);
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&merged)));
    assert_eq!(claim(&peer, &key), claim(&owner_store, &key));
    assert_eq!(text(&mut owner_store), MERGED);
    assert_eq!(note(&owner_store, &key), (2, MERGED.to_owned()));
}

#[test]
fn a_kept_review_of_a_conversion_with_a_deletion_there_is_reviewed_there() {
    const DELETED: &str = "A .\n";
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    let later = later_edit(&mut owner_store, &key, DELETED);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));
    let kept = resolve_review(&mut peer, ResolveConflictKind::KeepCurrent, "moment-kept");
    assert_eq!(predecessor_claim(&kept), successor_claim(&carrier));
    put_text(&mut owner_store, KEPT_HERE);
    receive(&peer, &mut owner_store, &kept, "peer").unwrap();
    assert_eq!(open_reviews(&owner_store), 1);
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&carrier)));
    assert_eq!(text(&mut owner_store), DELETED);
    assert_eq!(note(&owner_store, &key), (2, DELETED.to_owned()));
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

#[test]
fn an_applied_review_with_an_update_out_of_order_there_takes_the_reviewed_text() {
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    edit(&mut owner_store, &key, EDITED_THERE, "moment-first");
    let later = later_edit(&mut owner_store, &key, "Edited twice there.\n");
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));
    let taken = resolve_review(
        &mut peer,
        ResolveConflictKind::ApplyIncoming,
        "moment-taken",
    );
    assert_eq!(predecessor_claim(&taken), successor_claim(&carrier));
    assert_eq!(text(&mut peer), NOTE);
    assert_eq!(note(&peer, &key), (2, NOTE.to_owned()));
    let edited_twice = claim(&owner_store, &key);
    put_text(&mut owner_store, KEPT_HERE);
    receive(&peer, &mut owner_store, &taken, "peer").unwrap();
    assert_eq!(open_reviews(&owner_store), 1);
    assert_eq!(text(&mut owner_store), "Edited twice there.\n");
    assert_eq!(claim(&owner_store, &key), edited_twice);
}

#[test]
fn a_merged_review_of_an_edited_conversion_is_reviewed_there_and_keeps_its_edit() {
    const MERGED: &str = "Merged on the reviewing desktop.\n";
    let base = base_of(&[NOTE]);
    let key = doc_key();
    let (_owner_scratch, mut owner_store, carrier) = converted_owner(&base);
    let later = later_edit(&mut owner_store, &key, EDITED_THERE);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));
    let merged = resolve_review(
        &mut peer,
        ResolveConflictKind::ApplyMerged {
            text: MERGED.to_owned(),
        },
        "moment-merged",
    );
    assert_eq!(predecessor_claim(&merged), successor_claim(&carrier));
    put_text(&mut owner_store, KEPT_HERE);
    put_text(&mut owner_store, MERGED);
    receive(&peer, &mut owner_store, &merged, "peer").unwrap();
    assert_eq!(open_reviews(&owner_store), 1);
    assert_eq!(claim(&owner_store, &key), Some(successor_claim(&carrier)));
    assert_eq!(text(&mut owner_store), EDITED_THERE);
    assert_eq!(note(&owner_store, &key), (2, EDITED_THERE.to_owned()));
}

#[test]
fn an_applied_review_of_an_edited_raw_html_conversion_keeps_the_html_and_the_edit() {
    const RAW_HTML: &str = "<div>Source meaning stays in this file</div>\n";
    let edited = format!("{RAW_HTML}\nAdded there.\n");
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, RAW_HTML)
        .unwrap();
    let base = doc.encode_full_state();
    let key = doc_key();
    let (_owner_scratch, _path, mut owner_store) = open_store();
    seed_note(&mut owner_store, RAW_HTML, "moment-current", Some(&base));
    assert_eq!(
        on(|| convert(&mut owner_store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
    let carrier = carriers(&owner_store).pop().unwrap();
    assert_eq!(note(&owner_store, &key), (2, RAW_HTML.to_owned()));
    let later = later_edit_keeping_source(&mut owner_store, &key, &edited, true);
    assert_eq!(note(&owner_store, &key), (2, edited.clone()));
    let (_peer_scratch, mut peer) =
        reviewing_peer_of(&owner_store, RAW_HTML, &base, &carrier, Some(&later));
    resolve_review(
        &mut peer,
        ResolveConflictKind::ApplyIncoming,
        "moment-taken",
    );
    assert_eq!(text(&mut peer), edited);
}

fn settled(digit: char) -> String {
    format!("moment-ydoc-{}", digit.to_string().repeat(64))
}

fn deliver(store: &mut EngineStore, op: &ReplicationEnvelope) {
    let applied = on(|| {
        crate::apply_replication_envelope(
            store,
            &mut WriterDocCache::new(),
            op,
            &NoFaults,
            &NoLiveLeases,
        )
    })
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
fn a_save_on_the_replaced_claim_after_an_edit_here_is_history_and_recovered() {
    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    let typed = typed_on_replaced(&store, &base, &carrier, "joiner");
    let saved = settled('c');
    let save = saved_as(&mut store, "joiner", &saved, STALE);
    edit(&mut store, &key, EDITED_THERE, "moment-later");
    let outcome = pull(&relay(vec![typed, save]), &mut store, &NoLiveLeases);
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
    assert_eq!(open_reviews(&store), 0);
    assert!(recorded(&store, &saved));
    assert_eq!(claim(&store, &key), Some(successor_claim(&carrier)));
    assert_eq!(note(&store, &key), (2, EDITED_THERE.to_owned()));
    assert_eq!(text(&mut store), EDITED_THERE);
    assert_eq!(recovered_copies(&store), vec![STALE.to_owned()]);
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

fn joiner() -> serde_json::Value {
    json!({"kind": "human", "humanId": "joiner", "humanName": "Joiner"})
}

fn settled_on(mut save: ReplicationEnvelope, claim: &str) -> ReplicationEnvelope {
    save.payload["settlementReference"] = json!({"record": {
        "settlementId": "settlement", "momentId": save.payload["momentId"],
        "binding": {"workspaceId": "ws", "lineageClaimId": claim}
    }});
    save.relay_seq = Some(1);
    save.settlement_admission = Some(crate::SettlementAdmission::Accepted {
        settlement_id: "settlement".into(),
    });
    save.admitted_author_snapshot = Some(json!([joiner()]));
    save
}

fn history_only(store: &EngineStore, moment_id: &str) -> (i64, serde_json::Value) {
    let (record_only, authors): (i64, String) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT sync_record_only,COALESCE(author_json,'null') FROM moments WHERE moment_id=?1",
                [moment_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap();
    (record_only, serde_json::from_str(&authors).unwrap())
}

#[test]
fn a_settled_save_on_the_replaced_claim_is_history_and_its_text_stays_visible() {
    let base = base_of(&[NOTE]);
    for update in ["applied", "refused", "missing"] {
        let (_scratch, mut store, key, carrier) = converted_peer(&base);
        let mut save = saved_as(&mut store, "joiner", &settled('e'), SAVED);
        save.origin_seq = i64::from(update != "missing");
        let save = settled_on(save, predecessor_claim(&carrier));
        let other = typed_on_replaced(&store, &base, &carrier, "other");
        deliver(&mut store, &other);
        let own = typed_on_replaced(&store, &base, &carrier, "joiner");
        match update {
            "applied" => deliver(&mut store, &own),
            "refused" => exec(
                &mut store,
                &format!(
                    "INSERT INTO replication_log (workspace_id,origin_id,origin_seq,op_kind, \
                     payload_json,recorded_at_ms,imported,apply_disposition) \
                     VALUES('ws','joiner',0,'ydoc.update','{}',1,1,'refused')",
                    own.payload
                ),
            ),
            _ => {}
        }
        edit(&mut store, &key, EDITED_THERE, "moment-later");
        deliver(&mut store, &save);
        assert_eq!(open_reviews(&store), 0, "{update}");
        assert_eq!(text(&mut store), EDITED_THERE, "{update}");
        let mut author = joiner();
        author["relayConfirmed"] = json!(true);
        assert_eq!(
            history_only(&store, &settled('e')),
            (1, json!([author])),
            "{update}"
        );
        assert!(
            recovered_copies(&store).contains(&SAVED.to_owned()),
            "{update}"
        );
        author.as_object_mut().unwrap().remove("humanName");
        let credited: Vec<serde_json::Value> = strings(&store, SAVE_COPY_AUTHORS)
            .iter()
            .map(|json| serde_json::from_str(json).unwrap())
            .collect();
        assert_eq!(credited, vec![json!([author])], "{update}");
        assert!(strings(&store, REFUSALS).is_empty(), "{update}");
    }
}

const SAVE_COPIES: &str = "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
     WHERE s.metadata_correlation_id GLOB 'ydoc-inactive-recovery:save:*'";
const PROJECTION_COPIES: &str = "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
     WHERE s.metadata_correlation_id GLOB 'ydoc-inactive-recovery:*' \
       AND s.metadata_correlation_id NOT GLOB 'ydoc-inactive-recovery:save:*'";
const SAVE_COPY_HISTORY: &str = "SELECT b.text FROM moments m JOIN blobs b ON b.sha256=m.after_blob_sha256 \
     WHERE m.metadata_correlation_id GLOB 'ydoc-inactive-recovery:save:*' ORDER BY m.rowid";
const SAVE_COPY_AUTHORS: &str = "SELECT COALESCE(author_json,'null') FROM moments \
     WHERE metadata_correlation_id GLOB 'ydoc-inactive-recovery:save:*'";
const REFUSALS: &str = "SELECT reason_message FROM replication_pending_refusals";

fn strings(store: &EngineStore, sql: &str) -> Vec<String> {
    store
        .read_with(|conn| {
            conn.prepare(sql)?
                .query_map([], |row| row.get(0))?
                .collect::<Result<Vec<String>, _>>()
        })
        .unwrap()
}

fn saves_on_the_replaced_claim(saves: &[(char, &str)]) -> (ScratchDir, EngineStore) {
    let base = base_of(&[NOTE]);
    let (scratch, mut store, key, carrier) = converted_peer(&base);
    let saves: Vec<ReplicationEnvelope> = saves
        .iter()
        .zip(0..)
        .map(|(&(digit, text), seq)| {
            let mut save = saved_as(&mut store, "joiner", &settled(digit), text);
            save.origin_seq = seq;
            settled_on(save, predecessor_claim(&carrier))
        })
        .collect();
    let other = typed_on_replaced(&store, &base, &carrier, "other");
    deliver(&mut store, &other);
    edit(&mut store, &key, EDITED_THERE, "moment-later");
    for save in &saves {
        deliver(&mut store, save);
    }
    assert_eq!(open_reviews(&store), 0);
    assert_eq!(text(&mut store), EDITED_THERE);
    (scratch, store)
}

#[test]
fn saves_on_the_replaced_claim_share_one_copy_whose_history_keeps_each_text() {
    let (_scratch, store) = saves_on_the_replaced_claim(&[('6', SAVED), ('7', OTHER_NOTE)]);
    assert_eq!(strings(&store, PROJECTION_COPIES), vec![STALE.to_owned()]);
    assert_eq!(strings(&store, SAVE_COPIES), vec![OTHER_NOTE.to_owned()]);
    assert_eq!(
        strings(&store, SAVE_COPY_HISTORY),
        vec![SAVED.to_owned(), OTHER_NOTE.to_owned()]
    );
}

#[test]
fn a_save_back_to_an_earlier_text_makes_no_new_copy() {
    let (_scratch, store) =
        saves_on_the_replaced_claim(&[('8', SAVED), ('9', OTHER_NOTE), ('0', SAVED)]);
    assert_eq!(strings(&store, PROJECTION_COPIES), vec![STALE.to_owned()]);
    assert_eq!(strings(&store, SAVE_COPIES), vec![SAVED.to_owned()]);
}

#[test]
fn a_save_after_an_origins_earlier_save_on_the_replaced_claim_still_opens_a_review() {
    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    let typed = typed_on_replaced(&store, &base, &carrier, "joiner");
    let first = saved_as(&mut store, "joiner", &settled('c'), STALE);
    let mut second = saved_as(&mut store, "joiner", &settled('f'), OTHER_NOTE);
    second.origin_seq = 2;
    let outcome = pull(&relay(vec![typed, first]), &mut store, &NoLiveLeases);
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
    assert_eq!(history_only(&store, &settled('c')).0, 1);
    edit(&mut store, &key, EDITED_THERE, "moment-later");
    deliver(&mut store, &second);
    assert_eq!(open_reviews(&store), 1);
    assert_eq!(text(&mut store), EDITED_THERE);
}

#[test]
fn a_diverging_save_on_the_converted_claim_still_opens_a_review() {
    let base = base_of(&[NOTE]);
    for reference in [false, true] {
        let (_scratch, mut store, key, carrier) = converted_peer(&base);
        let mut save = saved_as(&mut store, "joiner", &settled('1'), OTHER_NOTE);
        save.origin_seq = 0;
        if reference {
            save = settled_on(save, &successor_claim(&carrier));
        }
        let other = typed_on_replaced(&store, &base, &carrier, "other");
        deliver(&mut store, &other);
        edit(&mut store, &key, EDITED_THERE, "moment-later");
        deliver(&mut store, &save);
        assert_eq!(open_reviews(&store), 1, "{reference}");
        assert_eq!(text(&mut store), EDITED_THERE, "{reference}");
    }
}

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

#[test]
fn a_save_after_an_update_waiting_on_a_missing_one_is_in_a_recovered_copy() {
    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    let save = saved_as(&mut store, "joiner", &settled('3'), SAVED);
    let waiting = on(|| {
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&base).unwrap();
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, STALE)
            .unwrap();
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, SAVED)
            .unwrap()
    });
    let mut typed = typed_on_replaced(&store, &base, &carrier, "joiner");
    typed.payload["updateBlobSha256"] = json!(store.put_binary_blob(&waiting).unwrap());
    deliver(&mut store, &typed);
    edit(&mut store, &key, EDITED_THERE, "moment-later");
    deliver(&mut store, &save);
    assert_eq!(open_reviews(&store), 0);
    assert_eq!(text(&mut store), EDITED_THERE);
    assert!(recovered_copies(&store).contains(&SAVED.to_owned()));
}

const BOTH_PARAGRAPHS: &str = "Kept.\n\nGone.\n";
const KEPT_PARAGRAPH: &str = "Kept.\n";
const TYPED_INTO_GONE: &str = "Kept.\n\nGone, and typed into offline.\n";

#[test]
fn a_save_typed_into_a_paragraph_deleted_before_the_conversion_is_in_a_recovered_copy() {
    let both = base_of(&[BOTH_PARAGRAPHS]);
    let (_scratch, _path, mut store) = open_store();
    seed_identity(&mut store);
    let key = seed_note(&mut store, BOTH_PARAGRAPHS, "moment-current", Some(&both));
    let save = saved_as(&mut store, "joiner", &settled('4'), TYPED_INTO_GONE);
    edit(&mut store, &key, KEPT_PARAGRAPH, "moment-deleted");
    assert_eq!(
        on(|| convert(&mut store, &key, &NoLiveLeases)),
        FormatTwoConversion::Converted
    );
    let carrier = carriers(&store).pop().unwrap();
    let typed = typed_on_replaced_as(&store, &both, &carrier, "joiner", TYPED_INTO_GONE);
    deliver(&mut store, &typed);
    deliver(&mut store, &save);
    assert_eq!(open_reviews(&store), 0);
    assert_eq!(text(&mut store), KEPT_PARAGRAPH);
    assert!(recovered_copies(&store).contains(&TYPED_INTO_GONE.to_owned()));
}

#[test]
fn a_hosted_save_on_the_converted_claim_is_history_where_the_conversion_is_reviewed() {
    let base = base_of(&[NOTE]);
    let (_owner_scratch, mut owner_store, key, carrier) = converted_at(&base, "moment-here");
    let mut hosted = saved_as(&mut owner_store, "host", &settled('5'), EDITED_THERE);
    hosted.origin_seq = 0;
    hosted.payload["beforeLatestMomentId"] = json!("moment-current");
    let hosted = settled_on(hosted, &successor_claim(&carrier));
    let later = later_edit(&mut owner_store, &key, EDITED_THERE);
    let (_peer_scratch, mut peer) = reviewing_peer(&owner_store, &base, &carrier, Some(&later));
    put_text(&mut peer, EDITED_THERE);
    deliver(&mut peer, &hosted);
    assert_eq!(open_reviews(&peer), 1);
    assert!(recorded(&peer, &settled('5')));
    assert_eq!(text(&mut peer), KEPT_HERE);
    assert!(files_holding(&peer, EDITED_THERE) > 0);
}
