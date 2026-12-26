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
use dohc_engine_domain::{DeleteTextFile, WriteText, select_snapshot_by_path_in_tx};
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
    let projection = doc.project(ContentKind::Richdoc).unwrap();
    let settled = doc
        .settled_markdown(projection, || Ok::<_, ()>(None), None)
        .unwrap();
    (doc.note_schema_version(), settled.content)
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
fn a_note_whose_edits_cannot_be_projected_keeps_its_original_lineage() {
    use yrs::{Map, ReadTxn, Transact};

    // A retained frontmatter source with body text cannot be spliced back
    // into Markdown. The live note still has text missing from its file.
    let draft = dohc_engine_collab::Ydoc::wire();
    draft.richdoc_append_paragraph("unsaved edit");
    let source = yrs::Doc::new();
    let meta = source.get_or_insert_map("meta");
    meta.insert(
        &mut source.transact_mut(),
        "dohcFrontmatterSource",
        "---\ntitle: Draft\n---\nbody",
    );
    draft
        .apply(
            &source
                .transact()
                .encode_state_as_update_v1(&Default::default()),
        )
        .unwrap();
    let (_scratch, mut store, key) = owner(&draft.encode_full_state());
    let original = claim(&store, &key).unwrap();
    let loaded = dohc_engine_collab::load_persisted(&store, &key)
        .unwrap()
        .unwrap()
        .doc;
    assert!(matches!(
        loaded.project(ContentKind::Richdoc),
        Err(dohc_engine_collab::CollabError::FrontmatterEditRefused)
    ));

    let result = store.write_with(&NoFaults, |tx| {
        convert_note_to_format_two_in_tx(tx, &key, 21)
    });
    assert!(result.is_err(), "{result:?}");
    assert_eq!(claim(&store, &key), Some(original));
    assert!(carriers(&store).is_empty());
    assert_eq!(text(&mut store), NOTE);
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
fn remote_changes_cover_a_late_recovery_inside_the_app_folder() {
    use crate::ydoc_apply::{
        DrainReporting, InactiveScope, UnadmittedBases, apply_ydoc_envelope_in_batch,
        drain_inactive_ydoc_updates,
    };
    use dohc_engine_storage::remote_changes::{remote_changes_applied_in, remote_paths_since_in};

    let base = base_of(&[NOTE]);
    let (_scratch, mut store, key, carrier) = converted_peer(&base);
    // The note was in Orders at conversion. Both the active note and the
    // offline peer's update now name doc.md outside the app.
    exec(
        &mut store,
        "UPDATE ydoc_inactive_lineages SET path='Orders/doc.md' WHERE object_id='object-a'",
    );
    let typed = typed_on_replaced(&store, &base, &carrier, "joiner");
    let count = |store: &EngineStore| {
        store
            .read_with(|conn| remote_changes_applied_in(conn, "ws"))
            .unwrap()
    };
    let paths = |store: &EngineStore, start| {
        let applied = count(store);
        store
            .read_with(|conn| remote_paths_since_in(conn, "ws", start, applied))
            .unwrap()
    };
    let before = count(&store);
    let mut cache = WriterDocCache::new();
    let apply = |store: &mut EngineStore, cache: &mut WriterDocCache| {
        apply_ydoc_envelope_in_batch(
            store,
            cache,
            &typed,
            &NoFaults,
            &NoLiveLeases,
            true,
            None,
            &UnadmittedBases::new(),
        )
        .unwrap()
        .primary
    };
    assert!(
        matches!(apply(&mut store, &mut cache), ApplyDisposition::Applied(result) if result.deferred)
    );
    let parked = count(&store);
    assert_eq!(parked, before + 1);
    assert_eq!(
        paths(&store, parked),
        None,
        "no safe baseline during the wait"
    );
    let tails = cache.released_tails(&store);
    drain_inactive_ydoc_updates(
        &mut store,
        InactiveScope::Document(&key, &[]),
        &tails,
        &mut Vec::new(),
        DrainReporting::Returned,
        &NoFaults,
    )
    .unwrap();
    let recovered: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT path FROM snapshots WHERE metadata_correlation_id GLOB 'ydoc-inactive-recovery:*'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert!(recovered.starts_with("Orders/"), "{recovered}");
    assert_eq!(
        paths(&store, before),
        None,
        "the earlier session must review"
    );
    assert_eq!(
        paths(&store, parked),
        Some(vec![]),
        "safe to start after the drain"
    );
    assert!(matches!(
        apply(&mut store, &mut cache),
        ApplyDisposition::Skipped
    ));
    assert_eq!(
        count(&store),
        parked,
        "neither drain nor redelivery recounts"
    );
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
