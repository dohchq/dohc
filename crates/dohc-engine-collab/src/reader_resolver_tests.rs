use super::*;
use crate::ContentKind;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;

fn fixture() -> (Connection, DocKey, Ydoc, String, ReaderResolver) {
    let data: Value = serde_json::from_str(include_str!("../tests/reader-resolver.json")).unwrap();
    let source = data["source"].as_str().unwrap().to_owned();
    let doc = Ydoc::wire();
    doc.apply(
        &STANDARD
            .decode(data["checkpoint"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE ydoc_docs (
      workspace_id TEXT,version_id TEXT,object_id TEXT,content_kind TEXT DEFAULT 'richdoc',
      regime TEXT DEFAULT 'local-only',head_update_seq INTEGER DEFAULT 1,head_snapshot_seq INTEGER DEFAULT 0,
      lineage_claim_status TEXT DEFAULT 'exact',lineage_claim_id TEXT DEFAULT 'l',lineage_parent_claim_id TEXT,
      lineage_epoch_tag TEXT DEFAULT 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',path TEXT DEFAULT 'note.md',base_origin_id TEXT,base_origin_seq INTEGER,
      base_relay_seq INTEGER,base_relay_confirmed_absent INTEGER DEFAULT 0,file_export_lane INTEGER DEFAULT 0,last_settled_sha TEXT);
      INSERT INTO ydoc_docs(workspace_id,version_id,object_id) VALUES('w','main','fixture');
      CREATE TABLE snapshots(workspace_id TEXT,version_id TEXT,object_id TEXT,content_kind TEXT,
        blob_sha256 TEXT,latest_moment_id TEXT,path TEXT);
      CREATE TABLE blobs(sha256 TEXT,text TEXT,byte_length INTEGER);
      CREATE TABLE live_restore_fences(workspace_id TEXT,main_version_id TEXT,object_id TEXT,
        new_generation INTEGER,resume_receipt_json TEXT,cancelled_json TEXT,relay_database_namespace TEXT,
        lineage_claim_id TEXT,operation_id TEXT,input_json TEXT,receipt_json TEXT);").unwrap();
    let sha = crate::hex_sha256(source.as_bytes());
    conn.execute(
        "INSERT INTO blobs VALUES(?1,?2,?3)",
        params![sha, source, source.len() as i64],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO snapshots VALUES('w','main','fixture','text',?1,'moment','note.md')",
        [&sha],
    )
    .unwrap();
    (
        conn,
        DocKey::new("w", "main", "fixture").unwrap(),
        doc,
        source,
        ReaderResolver::new(Arc::new(Reader::new(None))),
    )
}

#[test]
fn construction_as_proof_refuses_body_deletions() {
    use yrs::{updates::decoder::Decode, ReadTxn, Transact, XmlFragment};
    let (_, _, live, _, _) = fixture();
    let before = live.encode_full_state();
    let clone = yrs::Doc::new();
    clone
        .transact_mut()
        .apply_update(yrs::Update::decode_v1(&before).unwrap())
        .unwrap();
    let vector = clone.transact().state_vector();
    let body = clone.get_or_insert_xml_fragment("body");
    let length = body.len(&clone.transact());
    assert!(length > 0);
    body.remove_range(&mut clone.transact_mut(), 0, length);
    let delta = clone.transact().encode_state_as_update_v1(&vector);
    assert!(!crate::replay_parity::reader_metadata_only(&before, &delta).unwrap());
    assert_eq!(live.encode_full_state(), before);
}

#[test]
fn native_fold_candidate_rejects_pending_updates() {
    let base = Ydoc::wire();
    base.rewrite_content_to_markdown(ContentKind::Richdoc, "Before")
        .unwrap();
    let missing = Ydoc::wire();
    missing.richdoc_append_paragraph("Missing dependency");
    let delta = missing.richdoc_append_paragraph("Cannot integrate");
    assert!(base.native_fold_candidate(&delta).is_err());
}

#[test]
fn construction_as_proof_cannot_change_content_or_unknown_metadata() {
    let (_, _, doc, _, _) = fixture();
    let before = doc.encode_full_state();
    let body = doc.richdoc_append_paragraph("must not be repaired by proof");
    assert!(!crate::replay_parity::reader_metadata_only(&before, &body).unwrap());
    use yrs::{updates::decoder::Decode, Map, ReadTxn, Transact, Xml, XmlFragment};
    for key in ["schemaVersion", "dohcLineageEpoch", "foreign"] {
        let raw = yrs::Doc::new();
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&before).unwrap())
            .unwrap();
        let vector = raw.transact().state_vector();
        raw.get_or_insert_map("meta")
            .insert(&mut raw.transact_mut(), key, "changed");
        let delta = raw.transact().encode_state_as_update_v1(&vector);
        assert!(
            !crate::replay_parity::reader_metadata_only(&before, &delta).unwrap(),
            "{key}"
        );
    }
    let raw = yrs::Doc::new();
    raw.transact_mut()
        .apply_update(yrs::Update::decode_v1(&before).unwrap())
        .unwrap();
    let vector = raw.transact().state_vector();
    let root = raw.get_or_insert_xml_fragment("body");
    let element = root.get(&raw.transact(), 0).unwrap();
    let yrs::XmlOut::Element(element) = element else {
        panic!("expected element")
    };
    element.insert_attribute(&mut raw.transact_mut(), "foreign", "value");
    let delta = raw.transact().encode_state_as_update_v1(&vector);
    assert!(!crate::replay_parity::reader_metadata_only(&before, &delta).unwrap());
    // The body edit above belongs only to this local test document. Proof
    // construction receives immutable checkpoint bytes, never that document.
    let (_, _, live, _, _) = fixture();
    let unchanged = live.encode_full_state();
    assert!(!crate::replay_parity::reader_metadata_only(&before, &delta).unwrap());
    assert_eq!(live.encode_full_state(), unchanged);
}

#[test]
#[ignore = "the Rust gate's reader phase runs it with DOHC_ENGINE_READER_CONFIG"]
fn real_reader_proves_frontmatter_source_without_rewriting_live_state() {
    let config =
        serde_json::from_str(&std::env::var("DOHC_ENGINE_READER_CONFIG").unwrap()).unwrap();
    let (conn, key, doc, source, _) = fixture();
    let resolver = ReaderResolver::new(Arc::new(Reader::new(Some(config))));
    let markdown = format!("---\ntitle: changed\n---\n{source}");
    doc.frontmatter_set_preserving_markdown_source("title", "changed", &markdown)
        .unwrap();
    let sha = crate::hex_sha256(markdown.as_bytes());
    conn.execute(
        "UPDATE blobs SET sha256=?1,text=?2,byte_length=?3",
        params![sha, markdown, markdown.len() as i64],
    )
    .unwrap();
    conn.execute("UPDATE snapshots SET blob_sha256=?1", [&sha])
        .unwrap();
    let before = doc.encode_full_state();
    run(pending(lookup(&conn, &key, &doc, &resolver)).resolve());
    assert_eq!(
        lookup(&conn, &key, &doc, &resolver).unwrap(),
        Some(markdown)
    );
    assert_eq!(doc.encode_full_state(), before);
    assert!(doc.has_reader_source());
}

#[test]
fn an_expired_proof_leaves_the_engine_its_own_projection() {
    // The reader writes Markdown its own way, so its projection digest is not
    // this engine's. Expiry still hands the engine its own projection.
    use std::{fs, process::Command};
    let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
    let node = std::env::var_os("DOHC_READER_TEST_NODE").unwrap_or_else(|| "node".into());
    let output = Command::new(node).args(["-p", "JSON.stringify({path:process.execPath,version:process.versions.node,platform:process.platform,arch:process.arch,unicode:process.versions.unicode,icu:process.versions.icu})"]).output().unwrap();
    assert!(output.status.success());
    let mut runtime: Value = serde_json::from_slice(&output.stdout).unwrap();
    let node = std::path::PathBuf::from(
        runtime
            .as_object_mut()
            .unwrap()
            .remove("path")
            .unwrap()
            .as_str()
            .unwrap(),
    );
    runtime["sha256"] = crate::hex_sha256(&fs::read(&node).unwrap()).into();
    let identity = serde_json::json!({"version":1,"runtime":runtime,"buildSha256":"test","parentCwd":std::env::current_dir().unwrap()});
    let script = include_str!("../../dohc-engine-reader/src/fake.cjs")
        .replace("MANIFEST", &identity.to_string())
        .replace("MODE", "\"normal\"")
        .replace("const fault = r.currentPath;", "const fault = 'expired';");
    let bundle = scratch.path().join("fake.cjs");
    fs::write(&bundle, &script).unwrap();
    let mut manifest = identity;
    manifest["bundleSha256"] = crate::hex_sha256(script.as_bytes()).into();
    manifest["sources"] = serde_json::json!([]);
    let manifest_path = scratch.path().join("manifest.json");
    fs::write(&manifest_path, manifest.to_string()).unwrap();
    let resolver = ReaderResolver::new(Arc::new(Reader::new(Some(dohc_engine_reader::Config {
        node,
        bundle,
        manifest: manifest_path,
    }))));
    let (conn, key, doc, _, _) = fixture();
    // Force prove, rather than metadata-only construction, to exercise Expired.
    use yrs::{updates::decoder::Decode, Map, ReadTxn, Transact};
    let raw = yrs::Doc::new();
    raw.transact_mut()
        .apply_update(yrs::Update::decode_v1(&doc.encode_full_state()).unwrap())
        .unwrap();
    let before = raw.transact().state_vector();
    raw.get_or_insert_map("meta").insert(
        &mut raw.transact_mut(),
        "dohcMarkdownSourceProjectionSha256",
        "0".repeat(64),
    );
    doc.apply(&raw.transact().encode_state_as_update_v1(&before))
        .unwrap();
    let proof = pending(lookup(&conn, &key, &doc, &resolver));
    run(proof.resolve());
    assert!(
        matches!(proof.result.get(), Some(Ok(false))),
        "{:?}",
        proof.result.get()
    );
    drop(proof);
    for _ in 0..2 {
        assert!(matches!(lookup(&conn, &key, &doc, &resolver), Ok(None)));
    }
}
fn lookup(
    conn: &Connection,
    key: &DocKey,
    doc: &Ydoc,
    resolver: &ReaderResolver,
) -> Result<Option<String>, CollabError> {
    resolve(
        conn,
        key,
        doc,
        &doc.project(ContentKind::Richdoc)?.content,
        Some(resolver),
    )
}
fn pending(result: Result<Option<String>, CollabError>) -> Arc<PendingProof> {
    match result {
        Err(CollabError::MarkdownReaderPending(p)) => p,
        other => panic!("{other:?}"),
    }
}

#[test]
fn snapshot_digest_and_length_are_checked_before_dispatch() {
    for sql in [
        "UPDATE blobs SET text='forged'",
        "UPDATE blobs SET byte_length=0",
        "UPDATE snapshots SET blob_sha256='forged'",
    ] {
        let (conn, key, doc, _, resolver) = fixture();
        conn.execute(sql, []).unwrap();
        assert!(
            matches!(
                lookup(&conn, &key, &doc, &resolver),
                Err(CollabError::MarkdownReaderUnavailable)
            ),
            "{sql}"
        );
        assert!(resolver.entries.lock().unwrap().is_empty());
    }
}
#[test]
fn pending_entries_are_bounded_and_restart_has_no_proofs() {
    let (conn, key, doc, _, resolver) = fixture();
    let mut held = Vec::new();
    for index in 0..MAX_ENTRIES {
        conn.execute(
            "UPDATE snapshots SET latest_moment_id=?1",
            [index.to_string()],
        )
        .unwrap();
        held.push(pending(lookup(&conn, &key, &doc, &resolver)));
    }
    conn.execute("UPDATE snapshots SET latest_moment_id='overflow'", [])
        .unwrap();
    assert!(matches!(
        lookup(&conn, &key, &doc, &resolver),
        Err(CollabError::MarkdownReaderUnavailable)
    ));
    assert_eq!(resolver.entries.lock().unwrap().len(), MAX_ENTRIES);
    for proof in &held {
        proof.result.set(Ok(true)).unwrap();
    }
    assert!(matches!(
        lookup(&conn, &key, &doc, &resolver),
        Err(CollabError::MarkdownReaderUnavailable)
    ));
    drop(held);
    pending(lookup(&conn, &key, &doc, &resolver));
    let restarted = ReaderResolver::new(Arc::new(Reader::new(None)));
    pending(lookup(&conn, &key, &doc, &restarted));
}

fn fail_next_request(
    conn: &Connection,
    key: &DocKey,
    doc: &Ydoc,
    resolver: &ReaderResolver,
    failure: Failure,
) {
    pending(lookup(conn, key, doc, resolver))
        .result
        .set(Err(failure))
        .unwrap();
}

fn assert_terminal(failure: Failure) {
    let expected = ended(&failure).code();
    for after_backoff in [false, true] {
        let (conn, key, doc, _, resolver) = fixture();
        if after_backoff {
            fail_next_request(&conn, &key, &doc, &resolver, Failure::TimedOut);
            fail_next_request(&conn, &key, &doc, &resolver, Failure::TimedOut);
            assert!(matches!(
                lookup(&conn, &key, &doc, &resolver),
                Err(CollabError::MarkdownReaderRetryable)
            ));
        }
        fail_next_request(&conn, &key, &doc, &resolver, failure);
        let failed = Arc::as_ptr(&resolver.entries.lock().unwrap()[0].pending);
        for _ in 0..3 {
            assert!(
                matches!(
                    lookup(&conn, &key, &doc, &resolver),
                    Err(error) if error.code() == expected
                ),
                "{failure:?} after_backoff={after_backoff}"
            );
            let entries = resolver.entries.lock().unwrap();
            assert_eq!(entries.len(), 1);
            assert_eq!(Arc::as_ptr(&entries[0].pending), failed);
            assert!(
                matches!(entries[0].pending.result.get(), Some(Err(cached)) if *cached == failure)
            );
        }
    }
}

// `platform::open_asset` refuses an asset another user can write or a linked
// ancestor; `Worker::start` answers Unavailable
// (`writable_ancestor_is_refused_even_with_a_protected_generation`,
// `closure_rejects_untrusted_writers_before_spawn`).
#[test]
fn reader_permission_refusals_stay_terminal() {
    assert_terminal(Failure::Unavailable);
}

pub(crate) fn run(future: impl std::future::Future<Output = ()>) {
    struct Wake(std::thread::Thread);
    impl std::task::Wake for Wake {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = std::task::Waker::from(Arc::new(Wake(std::thread::current())));
    let mut context = std::task::Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    while future.as_mut().poll(&mut context).is_pending() {
        std::thread::park();
    }
}

#[test]
#[ignore = "the Rust gate's reader phase runs it with DOHC_ENGINE_READER_CONFIG"]
fn real_reader_checks_the_current_witness_and_holds_without_a_runtime() {
    let config =
        serde_json::from_str(&std::env::var("DOHC_ENGINE_READER_CONFIG").unwrap()).unwrap();
    let (conn, key, doc, source, _) = fixture();
    let resolver = ReaderResolver::new(Arc::new(Reader::new(Some(config))));
    run(pending(lookup(&conn, &key, &doc, &resolver)).resolve());
    assert_eq!(
        lookup(&conn, &key, &doc, &resolver).unwrap(),
        Some(source.clone())
    );
    let data: Value = serde_json::from_str(include_str!("../tests/reader-resolver.json")).unwrap();
    let stale = Ydoc::wire();
    stale
        .apply(&STANDARD.decode(data["stale"].as_str().unwrap()).unwrap())
        .unwrap();
    run(pending(lookup(&conn, &key, &stale, &resolver)).resolve());
    assert!(matches!(
        lookup(&conn, &key, &stale, &resolver),
        Err(CollabError::MarkdownReaderUnavailable)
    ));
    let canonical = data["canonicalSource"].as_str().unwrap();
    let sha = crate::hex_sha256(canonical.as_bytes());
    conn.execute(
        "UPDATE blobs SET sha256=?1,text=?2,byte_length=?3",
        params![sha, canonical, canonical.len() as i64],
    )
    .unwrap();
    conn.execute("UPDATE snapshots SET blob_sha256=?1", [&sha])
        .unwrap();
    let stale = Ydoc::wire();
    stale
        .apply(
            &STANDARD
                .decode(data["canonicalStale"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap();
    run(pending(lookup(&conn, &key, &stale, &resolver)).resolve());
    assert!(matches!(
        lookup(&conn, &key, &stale, &resolver),
        Err(CollabError::MarkdownReaderUnavailable)
    ));
    let sha = crate::hex_sha256(source.as_bytes());
    conn.execute(
        "UPDATE blobs SET sha256=?1,text=?2,byte_length=?3",
        params![sha, source, source.len() as i64],
    )
    .unwrap();
    conn.execute("UPDATE snapshots SET blob_sha256=?1", [&sha])
        .unwrap();
    let absent = ReaderResolver::new(Arc::new(Reader::new(None)));
    run(pending(lookup(&conn, &key, &doc, &absent)).resolve());
    assert!(matches!(
        lookup(&conn, &key, &doc, &absent),
        Err(CollabError::MarkdownReaderUnavailable)
    ));
    doc.richdoc_append_paragraph("A body edit expires the retained source");
    run(pending(lookup(&conn, &key, &doc, &resolver)).resolve());
    assert_eq!(lookup(&conn, &key, &doc, &resolver).unwrap(), None);
    let canonical = doc.project(ContentKind::Richdoc).unwrap().content;
    let sha = crate::hex_sha256(canonical.as_bytes());
    conn.execute(
        "UPDATE blobs SET sha256=?1,text=?2,byte_length=?3",
        params![sha, canonical, canonical.len() as i64],
    )
    .unwrap();
    conn.execute("UPDATE snapshots SET blob_sha256=?1", [&sha])
        .unwrap();
    conn.execute("UPDATE ydoc_docs SET last_settled_sha=?1", [&sha])
        .unwrap();
    run(pending(lookup(&conn, &key, &doc, &resolver)).resolve());
    assert_eq!(lookup(&conn, &key, &doc, &resolver).unwrap(), None);
    doc.richdoc_append_paragraph("A second edit after canonical settlement");
    run(pending(lookup(&conn, &key, &doc, &resolver)).resolve());
    assert_eq!(lookup(&conn, &key, &doc, &resolver).unwrap(), None);
    let unavailable = ReaderResolver::new(Arc::new(Reader::new(None)));
    run(pending(lookup(&conn, &key, &doc, &unavailable)).resolve());
    assert!(matches!(
        lookup(&conn, &key, &doc, &unavailable),
        Err(CollabError::MarkdownReaderUnavailable)
    ));
}

pub(crate) fn baseline_with_meta(bytes: &[u8], key: &str) -> Vec<u8> {
    use yrs::{updates::decoder::Decode, Map, ReadTxn, StateVector, Transact};
    let raw = yrs::Doc::new();
    raw.transact_mut()
        .apply_update(yrs::Update::decode_v1(bytes).unwrap())
        .unwrap();
    raw.get_or_insert_map("meta")
        .insert(&mut raw.transact_mut(), key, "unexpected");
    let bytes = raw
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    bytes
}

/// An original imported base has no successor epoch. Keep the resolver fixture intact.
pub(crate) fn original_baseline_case(case: &str) -> (Vec<u8>, String) {
    use yrs::{updates::decoder::Decode, Map, ReadTxn, StateVector, Transact};
    let (bytes, source) = witness_case(case);
    let raw = yrs::Doc::new();
    raw.transact_mut()
        .apply_update(yrs::Update::decode_v1(&bytes).unwrap())
        .unwrap();
    raw.get_or_insert_map("meta")
        .remove(&mut raw.transact_mut(), "dohcLineageEpoch");
    let bytes = raw
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    (bytes, source)
}

#[test]
fn reader_baseline_refuses_lineage_epoch() {
    let (bytes, _) = witness_case("valid");
    let bytes = baseline_with_meta(&bytes, "dohcLineageEpoch");
    let doc = Ydoc::wire();
    doc.apply(&bytes).unwrap();
    assert!(matches!(
        doc.validate_reader_baseline(&bytes),
        Err(CollabError::MalformedUpdate { .. })
    ));
}

/// Each caller applies these wire mutations before selecting its own authority.
pub(crate) fn witness_case(case: &str) -> (Vec<u8>, String) {
    use yrs::{updates::decoder::Decode, Map, ReadTxn, StateVector, Transact};
    let data: Value = serde_json::from_str(include_str!("../tests/reader-resolver.json")).unwrap();
    let bytes = STANDARD
        .decode(
            data[if case == "stale" {
                "stale"
            } else {
                "checkpoint"
            }]
            .as_str()
            .unwrap(),
        )
        .unwrap();
    let mut source = data["source"].as_str().unwrap().to_owned();
    let raw = yrs::Doc::new();
    raw.transact_mut()
        .apply_update(yrs::Update::decode_v1(&bytes).unwrap())
        .unwrap();
    let map = raw.get_or_insert_map("meta");
    match case {
        "forged" => {
            source = "- forged body\n".into();
            let mut tx = raw.transact_mut();
            map.insert(&mut tx, "dohcMarkdownSource", source.as_str());
            map.insert(
                &mut tx,
                "dohcMarkdownSourceSha256",
                crate::hex_sha256(source.as_bytes()),
            );
        }
        "partial" => {
            map.remove(&mut raw.transact_mut(), "dohcMarkdownSourceSha256");
        }
        "valid" | "stale" => {}
        _ => panic!("unknown witness case"),
    }
    let bytes = raw
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    (bytes, source)
}
