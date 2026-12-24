use super::*;
use dohc_engine_collab::{ContentKind, DocKey, WriterDocCache, Ydoc};
use yrs::{Map, ReadTxn, Transact};

const PATH: &str = "notes/held.md";
const ORIGIN: &str = "held-peer";

fn unsafe_witness_reader(scratch: &ScratchDir) -> dohc_engine_reader::Config {
    witness_reader(scratch, "witness-unsafe")
}

pub(super) fn witness_reader(scratch: &ScratchDir, mode: &str) -> dohc_engine_reader::Config {
    use dohc_engine_storage::hex_sha256;
    let node = std::env::var_os("DOHC_READER_TEST_NODE").unwrap_or_else(|| "node".into());
    let output = std::process::Command::new(node).args(["-p", "JSON.stringify({path:process.execPath,version:process.versions.node,platform:process.platform,arch:process.arch,unicode:process.versions.unicode,icu:process.versions.icu})"]).output().unwrap();
    assert!(output.status.success());
    let mut runtime: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let node = std::path::PathBuf::from(
        runtime
            .as_object_mut()
            .unwrap()
            .remove("path")
            .unwrap()
            .as_str()
            .unwrap(),
    );
    runtime["sha256"] = hex_sha256(&std::fs::read(&node).unwrap()).into();
    let mut manifest = json!({"version":1,"runtime":runtime,"buildSha256":"test","parentCwd":std::env::current_dir().unwrap()});
    let script = include_str!("../../../dohc-engine-reader/src/fake.cjs")
        .replace("MANIFEST", &manifest.to_string())
        .replace("MODE", &serde_json::to_string(mode).unwrap());
    let bundle = scratch.path().join("unsafe-witness-reader.cjs");
    std::fs::write(&bundle, &script).unwrap();
    manifest["bundleSha256"] = hex_sha256(script.as_bytes()).into();
    manifest["sources"] = json!([]);
    let manifest_path = scratch.path().join("reader-manifest.json");
    std::fs::write(&manifest_path, manifest.to_string()).unwrap();
    dohc_engine_reader::Config {
        node,
        bundle,
        manifest: manifest_path,
    }
}

#[tokio::test]
async fn markdown_hold_winning_lineage_keeps_the_losing_source_and_recovers_local_edits() {
    use dohc_engine_storage::hex_sha256;
    // A reader that cannot check the note holds it as an unsafe one does.
    for (deferred, pending_dependency, checked) in [
        (false, false, true),
        (true, false, true),
        (false, true, true),
        (true, true, true),
        (false, false, false),
        (true, false, false),
        (false, true, false),
        (true, true, false),
    ] {
        let mut f = Fixture::new();
        let source = "<div>Source meaning stays in this file</div>\n";
        let source_sha = seed_text_head(&mut f.store, &f.key.object_id, PATH, source);
        std::fs::create_dir_all(f.scratch.path().join("notes")).unwrap();
        std::fs::write(f.scratch.path().join(PATH), source).unwrap();
        let modified = std::fs::metadata(f.scratch.path().join(PATH))
            .unwrap()
            .modified()
            .unwrap();
        let local = Ydoc::wire();
        local.richdoc_append_paragraph("Source meaning stays in this file");
        let wire = yrs::Doc::new();
        let meta = wire.get_or_insert_map("meta");
        let projection_sha = hex_sha256(
            local
                .project(ContentKind::Richdoc)
                .unwrap()
                .content
                .as_bytes(),
        );
        {
            let mut tx = wire.transact_mut();
            meta.insert(&mut tx, "dohcMarkdownSource", source);
            meta.insert(&mut tx, "dohcMarkdownSourceSha256", source_sha.as_str());
            meta.insert(
                &mut tx,
                "dohcMarkdownSourceProjectionSha256",
                projection_sha.as_str(),
            );
        }
        local
            .apply(
                &wire
                    .transact()
                    .encode_state_as_update_v1(&yrs::StateVector::default()),
            )
            .unwrap();
        let base = local.encode_full_state();
        dohc_engine_collab::claim_base_at_relay(
            &mut f.store,
            &f.key,
            ContentKind::Richdoc,
            &base,
            &dohc_engine_collab::BaseRelayCoordinate::new("local", 0, 20).unwrap(),
            &NoFaults,
            1000,
        )
        .unwrap();
        f.store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_docs SET path=?1,last_settled_sha=?2",
                    params![PATH, source_sha],
                )
                .map_err(SyncError::persist)
            })
            .unwrap();
        let update = local.richdoc_append_paragraph("Losing local edits need their own copy");
        f.store
            .write_with(&NoFaults, |tx| {
                dohc_engine_collab::record_update_in_tx(tx, &f.key, &update, None, None, 1001)
            })
            .unwrap();
        if pending_dependency {
            let dependency = Ydoc::wire();
            dependency.plaintext_insert(0, "Missing predecessor");
            let pending = dependency.plaintext_insert(0, "Pending dependency");
            f.store
                .write_with(&NoFaults, |tx| {
                    dohc_engine_collab::record_update_in_tx(tx, &f.key, &pending, None, None, 1002)
                })
                .unwrap();
            assert!(
                dohc_engine_collab::load_persisted(&f.store, &f.key)
                    .unwrap()
                    .unwrap()
                    .doc
                    .has_pending_dependencies()
            );
        }
        let incoming = Ydoc::wire();
        incoming.apply(&base).unwrap();
        incoming.richdoc_append_paragraph("Winning lineage text");
        let bytes = incoming.encode_full_state();
        f.claim = f.store.put_binary_blob(&bytes).unwrap();
        let resolver = std::sync::Arc::new(
            dohc_engine_collab::reader_resolver::ReaderResolver::new(std::sync::Arc::new(
                dohc_engine_reader::Reader::new(checked.then(|| unsafe_witness_reader(&f.scratch))),
            )),
        );
        f.cache.reader_resolver = Some(resolver.clone());
        f.cache.pass_check_failed = Some(false.into());
        let mut op = f.op(0, &bytes, true);
        op.relay_seq = Some(10);
        let leases: &dyn LeaseProbe = if deferred { &AlwaysLive } else { &NoLiveLeases };
        loop {
            let result = if deferred {
                apply_ydoc_envelope(&mut f.store, &mut f.cache, &op, &NoFaults, leases).unwrap();
                drain_deferred_ydoc_for_key(&mut f.store, &mut f.cache, &f.key, &NoFaults)
                    .map(|_| ())
            } else {
                apply_ydoc_envelope(&mut f.store, &mut f.cache, &op, &NoFaults, leases).map(|_| ())
            };
            match result {
                Ok(()) => break,
                Err(SyncError::MarkdownWitnessCheckPending { pending, .. }) => {
                    pending.resolve().await
                }
                Err(error) => panic!("{error:?}"),
            }
        }
        let saved = VersionedTextStore::new(&mut f.store)
            .read_text("ws", "main", PATH)
            .unwrap()
            .unwrap();
        assert_eq!(saved.text, source);
        assert_eq!(saved.blob_sha256, source_sha);
        assert_eq!(
            std::fs::read_to_string(f.scratch.path().join(PATH)).unwrap(),
            source
        );
        assert_eq!(
            std::fs::metadata(f.scratch.path().join(PATH))
                .unwrap()
                .modified()
                .unwrap(),
            modified
        );
        let recovered: Vec<String> = f.store.read_with(|conn| {
            let mut stmt = conn.prepare("SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.path<>?1")?;
            stmt.query_map([PATH], |row| row.get(0))?.collect::<rusqlite::Result<Vec<_>>>()
        }).unwrap();
        assert!(
            recovered
                .iter()
                .any(|text| text.contains("Losing local edits need their own copy"))
        );
        assert_eq!(f.store.table_row_count("conflicts").unwrap(), 0);
        assert_eq!(
            read_replication_acked_seq(&f.store, "ws", ORIGIN).unwrap(),
            0
        );
        // Arrival counts the op once, when it applies or parks it. The drain
        // counts the base again when it installs it over the waiting local
        // edits, whether it keeps them as incomplete or replaces them.
        assert_eq!(
            f.store
                .read_with(|conn| dohc_engine_storage::remote_changes_applied_in(conn, "ws"))
                .unwrap(),
            1 + i64::from(deferred),
            "deferred={deferred} pending_dependency={pending_dependency} checked={checked}"
        );
    }
}

struct Fixture {
    db: std::path::PathBuf,
    store: EngineStore,
    cache: WriterDocCache,
    doc: Ydoc,
    key: DocKey,
    claim: String,
    scratch: ScratchDir,
}

impl Fixture {
    fn new() -> Self {
        let (scratch, db, mut store) = open_store();
        seed_replication_version(&mut store, "main", "main");
        let doc = Ydoc::wire();
        doc.richdoc_append_paragraph("Accepted base text");
        // An incomplete witness is unsafe without a reader request.
        let wire = yrs::Doc::new();
        wire.get_or_insert_map("meta").insert(
            &mut wire.transact_mut(),
            "dohcMarkdownSource",
            "Source bytes have no complete witness",
        );
        doc.apply(
            &wire
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .unwrap();
        let base = doc.encode_full_state();
        let claim = store.put_binary_blob(&base).unwrap();
        Self {
            scratch,
            db,
            store,
            cache: WriterDocCache::new(),
            doc,
            key: DocKey::new("ws", "main", "held-object").unwrap(),
            claim,
        }
    }

    fn op(&mut self, sequence: i64, bytes: &[u8], base: bool) -> ReplicationEnvelope {
        let sha = self.store.put_binary_blob(bytes).unwrap();
        envelope(
            ORIGIN,
            sequence,
            "ydoc.update",
            json!({
                "versionId":"main", "objectId":self.key.object_id, "path":PATH,
                "contentKind":"richdoc", "updateBlobSha256":sha,
                "lineageClaimId":self.claim, "isBaseState":base,
            }),
        )
    }

    fn base(&mut self) {
        let bytes = self.doc.encode_full_state();
        let op = self.op(0, &bytes, true);
        assert!(matches!(
            apply_ydoc_envelope(
                &mut self.store,
                &mut self.cache,
                &op,
                &NoFaults,
                &NoLiveLeases
            )
            .unwrap()
            .primary,
            ApplyDisposition::Applied(_)
        ));
        self.assert_absent();
    }

    fn assert_absent(&mut self) {
        assert!(
            VersionedTextStore::new(&mut self.store)
                .read_text("ws", "main", PATH)
                .unwrap()
                .is_none()
        );
        assert!(!self.scratch.path().join(PATH).exists());
        assert_eq!(self.store.table_row_count("moments").unwrap(), 0);
        assert_eq!(
            self.store.table_row_count("materialization_jobs").unwrap(),
            0
        );
        assert_eq!(
            self.store
                .table_row_count("live_device_settlements")
                .unwrap(),
            0
        );
        let marker = dohc_engine_collab::read_marker(&self.store, &self.key)
            .unwrap()
            .unwrap();
        assert_eq!(
            marker.lineage_claim_id.as_deref(),
            Some(self.claim.as_str())
        );
        assert!(
            dohc_engine_collab::read_last_settled_sha(&self.store, &self.key)
                .unwrap()
                .is_none()
        );
    }
}

#[test]
fn markdown_hold_delayed_drain_cleanup_survives_restart_and_keeps_the_refusal() {
    let mut f = Fixture::new();
    f.base();
    let delta = f.doc.richdoc_append_paragraph("Retained cleanup content");
    let op = f.op(1, &delta, false);
    apply_ydoc_envelope(&mut f.store, &mut f.cache, &op, &NoFaults, &AlwaysLive).unwrap();
    let (first, _unacknowledged) = crate::drain_deferred_ydoc_for_key_holding_cleanup(
        &mut f.store,
        &mut f.cache,
        &f.key,
        &NoFaults,
    )
    .unwrap();
    assert_eq!(first.drained, 1);
    assert!(first.refusals.is_empty());
    assert_eq!(f.store.table_row_count("ydoc_deferred_updates").unwrap(), 1);
    let sequence = dohc_engine_collab::read_marker(&f.store, &f.key)
        .unwrap()
        .unwrap()
        .head_update_seq;
    f.assert_absent();
    drop(f.store);
    f.store = EngineStore::open(&f.db, 3000).unwrap();
    f.cache = WriterDocCache::new();
    let (second, cleanup) = crate::drain_deferred_ydoc_for_key_holding_cleanup(
        &mut f.store,
        &mut f.cache,
        &f.key,
        &NoFaults,
    )
    .unwrap();
    assert_eq!(second.drained, 1);
    assert_eq!(
        dohc_engine_collab::read_marker(&f.store, &f.key)
            .unwrap()
            .unwrap()
            .head_update_seq,
        sequence
    );
    let refusal = crate::complete_deferred_ydoc_drain_cleanup(&mut f.store, cleanup, &NoFaults)
        .unwrap()
        .expect("the terminal hold travels with delayed cleanup");
    assert!(
        matches!(refusal.reason, RefusalReason::InvalidInput { reason } if reason == "markdown-write-held")
    );
    assert_eq!(f.store.table_row_count("ydoc_deferred_updates").unwrap(), 0);
    assert_eq!(
        read_replication_acked_seq(&f.store, "ws", ORIGIN).unwrap(),
        1
    );
    f.assert_absent();
    assert!(
        !crate::list_refusal_notices(&f.store, "ws")
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_file_beside_a_note_the_reader_cannot_check_keeps_both() {
    use crate::ydoc_apply::{
        ImportedTextHead, NoteCheck, READER_UNAVAILABLE, ensure_ydoc_lineage_complete_in_tx,
        imported_text_head_in_tx,
    };
    use dohc_engine_collab::reader_resolver::ReaderResolver;
    use std::sync::Arc;
    let mut f = Fixture::new();
    let source = "Source text in the file\n";
    let source_sha = seed_text_head(&mut f.store, &f.key.object_id, PATH, source);
    let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, source)
        .unwrap();
    doc.richdoc_append_paragraph("Edit the file lacks");
    let projected = doc.project(ContentKind::Richdoc).unwrap().content;
    let base = doc.encode_full_state();
    dohc_engine_collab::claim_base_at_relay(
        &mut f.store,
        &f.key,
        ContentKind::Richdoc,
        &base,
        &dohc_engine_collab::BaseRelayCoordinate::new("local", 0, 20).unwrap(),
        &NoFaults,
        1000,
    )
    .unwrap();
    f.cache.reader_resolver = Some(Arc::new(ReaderResolver::new(Arc::new(
        dohc_engine_reader::Reader::new(None),
    ))));
    f.cache.pass_check_failed = Some(false.into());
    let (store, cache, key) = (&mut f.store, &f.cache, &f.key);
    let mut decide = |check: NoteCheck<'_>| {
        let mut decision = None;
        store
            .write_with(&NoFaults, |tx| {
                let complete = ensure_ydoc_lineage_complete_in_tx(tx, key)?;
                decision = Some(imported_text_head_in_tx(
                    tx,
                    &complete,
                    PATH,
                    "Text saved on another computer\n",
                    Some(&source_sha),
                    false,
                    check,
                ));
                Ok::<_, SyncError>(())
            })
            .unwrap();
        decision.unwrap()
    };
    let Err(SyncError::MarkdownWitnessCheckPending { pending, .. }) =
        decide(NoteCheck::setting_aside_in_pass(cache))
    else {
        panic!("the check runs before the answer");
    };
    pending.resolve().await;
    assert!(matches!(
        decide(NoteCheck::setting_aside_in_pass(cache)),
        Ok(ImportedTextHead::Recover(kept)) if kept == projected
    ));
    let Err(SyncError::MarkdownWitnessCheckPending { pending, .. }) =
        decide(NoteCheck::reporting(cache.reader_resolver.as_deref()))
    else {
        panic!("a failed check is asked for again");
    };
    pending.resolve().await;
    assert!(matches!(
        decide(NoteCheck::reporting(cache.reader_resolver.as_deref())),
        Err(SyncError::RetryableState {
            reason: READER_UNAVAILABLE
        })
    ));
}

/// Another computer deletes a note whose last edit this one holds back from
/// the file. The delete goes on, and the edit stays as a recovery copy.
#[test]
fn a_delete_of_a_note_with_a_held_edit_keeps_the_edit() {
    for (has_file, seen, older) in [
        (false, false, false),
        (true, false, false),
        (false, true, false),
        (true, true, false),
        (true, false, true),
    ] {
        delete_a_note_with_a_held_edit(has_file, seen, older, false);
    }
}

#[test]
fn a_delete_goes_on_past_a_held_edit_too_large_for_a_file() {
    delete_a_note_with_a_held_edit(true, false, false, true);
}

#[test]
fn a_delete_that_asks_leaves_a_held_edit_too_large_for_a_file() {
    delete_a_note_with_a_held_edit(true, false, true, true);
}

/// `has_file`: the note has a file here. `seen`: the computer that deleted it
/// had seen the held edit. `older`: it deleted an older file than this one,
/// which asks the person. `too_large`: no file can hold the edit.
fn delete_a_note_with_a_held_edit(has_file: bool, seen: bool, older: bool, too_large: bool) {
    use dohc_engine_collab::markdown_write_obligations::pending_in;
    let case = format!("has_file={has_file} seen={seen} older={older} too_large={too_large}");
    let mut f = Fixture::new();
    let source = "Source text in the file\n";
    if has_file {
        seed_text_head(&mut f.store, &f.key.object_id, PATH, source);
    }
    let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, source)
        .unwrap();
    if has_file {
        // The file is this computer's settled text of the note.
        dohc_engine_collab::claim_base_at_relay(
            &mut f.store,
            &f.key,
            ContentKind::Richdoc,
            &doc.encode_full_state(),
            &dohc_engine_collab::BaseRelayCoordinate::new("local", 0, 20).unwrap(),
            &NoFaults,
            1000,
        )
        .unwrap();
        f.store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_docs SET path=?1,last_settled_sha=?2",
                    params![PATH, dohc_engine_storage::hex_sha256(source.as_bytes())],
                )
                .map_err(SyncError::persist)
            })
            .unwrap();
    }
    let claimed = doc.encode_full_state();
    let mut text = "Edit held back from the file".to_owned();
    if too_large {
        text.push_str(&"x".repeat(dohc_engine_domain::MAX_TEXT_BYTES));
    }
    let edit = doc.richdoc_append_paragraph(&text);
    let held = doc.project(ContentKind::Richdoc).unwrap().content;
    let bytes = doc.encode_full_state();
    let base = if has_file {
        f.claim = f.store.put_binary_blob(&claimed).unwrap();
        f.op(0, &edit, false)
    } else {
        f.claim = f.store.put_binary_blob(&bytes).unwrap();
        f.op(0, &bytes, true)
    };
    let head = |f: &mut Fixture, path: &str| {
        VersionedTextStore::new(&mut f.store)
            .read_text("ws", "main", path)
            .unwrap()
            .map(|head| head.text)
    };
    let copies = |f: &Fixture| -> Vec<String> {
        f.store
            .read_with(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.path NOT IN (?1,'other.md')",
                )?;
                stmt.query_map([PATH], |row| row.get(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap()
    };
    let sha = |text: &str| dohc_engine_storage::hex_sha256(text.as_bytes());
    let before = match (seen, older) {
        (true, _) => held.as_str(),
        (_, true) => "Older text\n",
        _ => source,
    };
    for text in [before, "", "Unrelated text"] {
        f.store
            .read_with(|conn| {
                conn.execute(
                    "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![sha(text), text.len() as i64, text],
                )
            })
            .unwrap();
    }
    let before_moment = if older {
        "older".to_owned()
    } else {
        format!("seed-{}", f.key.object_id)
    };
    let delete = envelope(
        ORIGIN,
        1,
        "moment.append",
        json!({
            "momentId":"delete-held", "versionId":"main", "objectId":f.key.object_id,
            "objectCreatedAtMs":1, "path":PATH, "recordedAtMs":2_000, "operation":"delete",
            "payloadBeforeBlobSha256":sha(before), "payloadBeforePath":PATH,
            "payloadAfterBlobSha256":sha(""), "payloadAfterPath":PATH,
            "metadata":{"origin":"sync","summary":"peer"}, "beforePresent":"present",
            "beforeObjectId":f.key.object_id, "beforeVersionId":"main", "beforePath":PATH,
            "beforeBlobSha256":sha(before), "beforeUpdatedAtMs":1,
            "beforeLatestMomentId":before_moment, "beforeMetadata":{"origin":"api"},
        }),
    );
    let other = envelope(
        ORIGIN,
        2,
        "moment.append",
        json!({
            "momentId":"other", "versionId":"main", "objectId":"other",
            "objectCreatedAtMs":1, "path":"other.md", "recordedAtMs":2_000, "operation":"write",
            "payloadAfterBlobSha256":sha("Unrelated text"), "payloadAfterPath":"other.md",
            "metadata":{"origin":"sync","summary":"peer"}, "beforePresent":"absent",
        }),
    );
    let apply = |f: &mut Fixture, op: &ReplicationEnvelope| {
        apply_replication_envelope(&mut f.store, &mut f.cache, op, &NoFaults, &NoLiveLeases)
            .unwrap_or_else(|error| panic!("{case}: {error:?}"))
    };
    apply(&mut f, &base);
    assert_eq!(
        head(&mut f, PATH).as_deref(),
        has_file.then_some(source),
        "{case}"
    );
    assert_eq!(
        f.store
            .read_with(|conn| pending_in(conn, "ws"))
            .unwrap()
            .len(),
        1,
        "{case}"
    );
    for restart in [false, true] {
        if restart {
            drop(f.store);
            f.store = EngineStore::open(&f.db, 3000).unwrap();
            f.cache = WriterDocCache::new();
        }
        apply(&mut f, &delete);
        apply(&mut f, &other);
        assert_eq!(
            head(&mut f, PATH).as_deref(),
            older.then_some(source),
            "{case}"
        );
        assert_eq!(
            head(&mut f, "other.md").as_deref(),
            Some("Unrelated text"),
            "{case}"
        );
        let kept = if seen || too_large {
            vec![]
        } else {
            vec![held.clone()]
        };
        assert!(copies(&f) == kept, "{case}");
        // A note that stays with an edit no copy holds is still set aside.
        let set_aside = usize::from(older && too_large);
        assert_eq!(
            f.store
                .read_with(|conn| pending_in(conn, "ws"))
                .unwrap()
                .len(),
            set_aside,
            "{case}"
        );
        assert_eq!(
            crate::list_refusal_notices(&f.store, "ws").unwrap().len(),
            set_aside,
            "{case}"
        );
        assert_eq!(
            f.store.table_row_count("conflicts").unwrap(),
            i64::from(older),
            "{case}"
        );
        assert_eq!(
            read_replication_acked_seq(&f.store, "ws", ORIGIN).unwrap(),
            2
        );
    }
}

/// Two edits wait for the reader, and another computer saved the first alone.
/// Once both are in the file here, that computer's delete of the first must
/// not take the second with it.
#[tokio::test]
async fn a_file_with_two_held_edits_is_not_the_version_with_the_first() {
    use dohc_engine_collab::markdown_write_obligations::pending_in;
    use dohc_engine_storage::hex_sha256;
    let mut f = Fixture::new();
    let source = "Source text in the file\n";
    seed_text_head(&mut f.store, &f.key.object_id, PATH, source);
    let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, source)
        .unwrap();
    let base = doc.encode_full_state();
    dohc_engine_collab::claim_base_at_relay(
        &mut f.store,
        &f.key,
        ContentKind::Richdoc,
        &base,
        &dohc_engine_collab::BaseRelayCoordinate::new("local", 0, 20).unwrap(),
        &NoFaults,
        1000,
    )
    .unwrap();
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE ydoc_docs SET path=?1,last_settled_sha=?2",
                params![PATH, hex_sha256(source.as_bytes())],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    f.claim = f.store.put_binary_blob(&base).unwrap();
    let first = doc.richdoc_append_paragraph("First held edit");
    let first_text = doc.project(ContentKind::Richdoc).unwrap().content;
    let second = doc.richdoc_append_paragraph("Second held edit");
    let both = doc.project(ContentKind::Richdoc).unwrap().content;
    for (sequence, edit) in [(0, first), (1, second)] {
        let op = f.op(sequence, &edit, false);
        apply_replication_envelope(&mut f.store, &mut f.cache, &op, &NoFaults, &NoLiveLeases)
            .unwrap();
    }
    let held = f.store.read_with(|conn| pending_in(conn, "ws")).unwrap();
    assert_eq!(held.len(), 2);
    let resolver = dohc_engine_collab::reader_resolver::ReaderResolver::new(std::sync::Arc::new(
        dohc_engine_reader::Reader::new(Some(witness_reader(&f.scratch, "witness-safe"))),
    ));
    for owed in &held {
        loop {
            let retried = f.store.write_with(&NoFaults, |tx| {
                crate::retry_markdown_projection_in_tx(tx, owed, Some(&resolver), None, 2000)
            });
            match retried {
                Ok(_) => break,
                Err(SyncError::MarkdownWitnessCheckPending { pending, .. }) => {
                    pending.resolve().await
                }
                Err(error) => panic!("{error:?}"),
            }
        }
    }
    assert!(
        f.store
            .read_with(|conn| pending_in(conn, "ws"))
            .unwrap()
            .is_empty()
    );
    for text in [first_text.as_str(), ""] {
        f.store
            .read_with(|conn| {
                conn.execute(
                    "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![hex_sha256(text.as_bytes()), text.len() as i64, text],
                )
            })
            .unwrap();
    }
    let delete = envelope(
        ORIGIN,
        2,
        "moment.append",
        json!({
            "momentId":"delete-first", "versionId":"main", "objectId":f.key.object_id,
            "objectCreatedAtMs":1, "path":PATH, "recordedAtMs":3_000, "operation":"delete",
            "payloadBeforeBlobSha256":hex_sha256(first_text.as_bytes()), "payloadBeforePath":PATH,
            "payloadAfterBlobSha256":hex_sha256(b""), "payloadAfterPath":PATH,
            "metadata":{"origin":"sync","summary":"peer"}, "beforePresent":"present",
            "beforeObjectId":f.key.object_id, "beforeVersionId":"main", "beforePath":PATH,
            "beforeBlobSha256":hex_sha256(first_text.as_bytes()), "beforeUpdatedAtMs":1,
            "beforeLatestMomentId":
                crate::ydoc_apply::ydoc_apply_moment_id(&f.key, PATH, ORIGIN, 0),
            "beforeMetadata":{"origin":"api"},
        }),
    );
    apply_replication_envelope(
        &mut f.store,
        &mut f.cache,
        &delete,
        &NoFaults,
        &NoLiveLeases,
    )
    .unwrap();
    let head = VersionedTextStore::new(&mut f.store)
        .read_text("ws", "main", PATH)
        .unwrap()
        .map(|head| head.text);
    assert_eq!(head, Some(both));
    assert_eq!(f.store.table_row_count("conflicts").unwrap(), 1);
}
