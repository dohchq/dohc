use dohc_engine_domain::{
    EngineStore, NoFaults, RollbackTextFileMutation, VersionedTextStore, WriteBinaryFile,
    WriteText, write_binary_file_in_tx,
};
use dohc_engine_files::{
    DurabilityPolicy, MaterializeOptions, NoBackoff, StdReplacer, run_pending_jobs,
};
use dohc_engine_storage::{Preimage, hex_sha256, put_binary_blob};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "binhead-rev2";

fn open() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db path");
    let mut store = EngineStore::open(&db, 1).expect("open");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .expect("main version");
    (scratch, store)
}

fn write_binary(
    store: &mut EngineStore,
    object_id: &str,
    path: &str,
    bytes: &[u8],
    job: &str,
    now: i64,
) -> String {
    let sha = hex_sha256(bytes);
    store
        .write_with(&NoFaults, |tx| {
            put_binary_blob(tx, bytes).map_err(dohc_engine_domain::DomainError::from)?;
            write_binary_file_in_tx(
                tx,
                &WriteBinaryFile {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: object_id.to_owned(),
                    path: path.to_owned(),
                    binary_sha256: sha.clone(),
                    moment_id: job.to_owned(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    materialize: Some(Preimage::Absent),
                    now_ms: now,
                },
            )
        })
        .expect("write binary head");
    sha
}

#[test]
fn rollback_text_over_binary_restores_the_binary_head() {
    let (_scratch, mut store) = open();
    let binary_sha = write_binary(
        &mut store,
        "obj-doc",
        "doc.md",
        b"\x00original binary\xff",
        "bin-job",
        10,
    );

    VersionedTextStore::new(&mut store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                object_id: "obj-doc".to_owned(),
                path: "doc.md".to_owned(),
                text: "text over binary".to_owned(),
                moment_id: "text-moment".to_owned(),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 20,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("text over binary");

    let (before_kind, before_bin): (String, Option<String>) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT before_content_kind, before_binary_sha256 FROM moments \
                 WHERE moment_id = 'text-moment'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .expect("text moment preimage");
    assert_eq!(before_kind, "binary");
    assert_eq!(before_bin.as_deref(), Some(binary_sha.as_str()));

    VersionedTextStore::new(&mut store)
        .rollback_text_file_mutation(
            &RollbackTextFileMutation {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: "doc.md".to_owned(),
                mutation_moment_id: "text-moment".to_owned(),
                request_id: None,
                metadata_origin: "restore".to_owned(),
                author_json: None,
            },
            &NoFaults,
        )
        .expect("rollback text over binary");

    let (kind, blob_sha, bin_sha): (String, Option<String>, Option<String>) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT content_kind, blob_sha256, binary_sha256 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = 'main' AND path = 'doc.md'",
                [WS],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
        })
        .expect("restored snapshot");
    assert_eq!(kind, "binary", "the restored head must be binary");
    assert_eq!(blob_sha, None, "a binary head has no text blob");
    assert_eq!(bin_sha.as_deref(), Some(binary_sha.as_str()));

    // S1 regression: the text-only read surface must not serve the restored
    // binary head as an empty text document — it fails closed instead, so a
    // caller can never silently overwrite it as if it were blank text.
    let err = VersionedTextStore::new(&mut store)
        .read_text(WS, "main", "doc.md")
        .expect_err("a binary head must not read back as empty text");
    assert_eq!(err.code(), "binary-head-not-text");
}

#[test]
fn rollback_of_completed_binary_overwrite_restores_previous_content_on_disk() {
    let (scratch, mut store) = open();
    let prev_bytes = b"\x00previous binary\xff".as_slice();
    let prev_sha = write_binary(&mut store, "obj-doc", "doc.md", prev_bytes, "bin-job-1", 10);
    // Overwrite with new binary content at the same path/object. A real overwrite
    // carries the previous content as its preimage so the materializer replaces it
    // on disk (rather than conflict-preserving as an unexpected external write).
    let newer_bytes = b"\x00newer binary\xff".as_slice();
    let newer_sha = hex_sha256(newer_bytes);
    store
        .write_with(&NoFaults, |tx| {
            put_binary_blob(tx, newer_bytes).map_err(dohc_engine_domain::DomainError::from)?;
            write_binary_file_in_tx(
                tx,
                &WriteBinaryFile {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "obj-doc".to_owned(),
                    path: "doc.md".to_owned(),
                    binary_sha256: newer_sha,
                    moment_id: "bin-job-2".to_owned(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    materialize: Some(Preimage::Present(prev_sha.clone())),
                    now_ms: 20,
                },
            )
        })
        .expect("overwrite binary head");

    run_pending_jobs(
        &store,
        scratch.path(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 50,
            faults: &NoFaults,
        },
    )
    .expect("drain writes to disk");
    assert_eq!(
        std::fs::read(scratch.path().join("doc.md")).expect("read doc.md"),
        b"\x00newer binary\xff",
        "disk must hold the newer binary before rollback"
    );

    VersionedTextStore::new(&mut store)
        .rollback_text_file_mutation(
            &RollbackTextFileMutation {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: "doc.md".to_owned(),
                mutation_moment_id: "bin-job-2".to_owned(),
                request_id: None,
                metadata_origin: "restore".to_owned(),
                author_json: None,
            },
            &NoFaults,
        )
        .expect("rollback completed binary overwrite");

    run_pending_jobs(
        &store,
        scratch.path(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 60,
            faults: &NoFaults,
        },
    )
    .expect("drain compensating restore");
    assert_eq!(
        std::fs::read(scratch.path().join("doc.md")).expect("read doc.md"),
        prev_bytes,
        "M1: disk must be restored to the previous binary content after rollback"
    );

    let (kind, bin): (String, Option<String>) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT content_kind, binary_sha256 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = 'main' AND path = 'doc.md'",
                [WS],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .expect("restored head");
    assert_eq!(kind, "binary");
    assert_eq!(bin.as_deref(), Some(prev_sha.as_str()));
}
