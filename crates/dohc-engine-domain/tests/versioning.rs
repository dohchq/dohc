use dohc_engine_domain::{
    CreateNamedVersion, DeleteTextFile, NoFaults, RenameTextFile, RollbackTextFileMutation,
    VersionKind, VersionedTextStore, WriteText,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const NO_FAULTS: NoFaults = NoFaults;
const WS: &str = "ws-1";

fn write(version: &str, path: &str, text: &str, moment: &str, object: &str, now: i64) -> WriteText {
    WriteText {
        workspace_id: WS.to_owned(),
        version_id: version.to_owned(),
        object_id: object.to_owned(),
        path: path.to_owned(),
        text: text.to_owned(),
        moment_id: moment.to_owned(),
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: now,
        request_id: None,
    }
}

fn bootstrap(store: &mut EngineStore) {
    VersionedTextStore::new(store)
        .ensure_main_version(WS, "main", 1, &NO_FAULTS)
        .expect("ensure main");
}

fn delete(version: &str, path: &str, moment: &str, now: i64) -> DeleteTextFile {
    DeleteTextFile {
        workspace_id: WS.to_owned(),
        version_id: version.to_owned(),
        path: path.to_owned(),
        moment_id: moment.to_owned(),
        request_id: None,
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: now,
    }
}

fn rename(version: &str, from: &str, to: &str, moment: &str, now: i64) -> RenameTextFile {
    RenameTextFile {
        workspace_id: WS.to_owned(),
        version_id: version.to_owned(),
        from_path: from.to_owned(),
        to_path: to.to_owned(),
        moment_id: moment.to_owned(),
        request_id: None,
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: now,
    }
}

fn rollback(version: &str, path: &str, moment: &str) -> RollbackTextFileMutation {
    RollbackTextFileMutation {
        workspace_id: WS.to_owned(),
        version_id: version.to_owned(),
        path: path.to_owned(),
        mutation_moment_id: moment.to_owned(),
        request_id: None,
        metadata_origin: "restore".to_owned(),
        author_json: None,
    }
}

#[test]
fn write_text_directly_at_a_secret_path_is_refused_by_the_secret_floor() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    bootstrap(&mut store);
    let err = VersionedTextStore::new(&mut store)
        .write_text(
            &write("main", "secrets/.env.local", "TOKEN=plain", "m1", "o1", 2),
            &NO_FAULTS,
        )
        .expect_err("secret path must not enter plaintext history");
    assert_eq!(err.code(), "invalid-path");
}

#[test]
fn plaintext_store_door_rejects_reserved_ignored_and_traversal_paths() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    bootstrap(&mut store);
    let mut versions = VersionedTextStore::new(&mut store);
    let rejected = [
        "DOHC~1/x.md",
        "node_modules/p/i.md",
        ".git/config.md",
        "shared-with-me/a.md",
        "%2e%2e/evil.md",
    ];

    for (index, path) in rejected.iter().enumerate() {
        let err = versions
            .write_text(
                &write(
                    "main",
                    path,
                    "unsafe",
                    &format!("write-rejected-{index}"),
                    &format!("object-rejected-{index}"),
                    10 + index as i64,
                ),
                &NO_FAULTS,
            )
            .expect_err("ignored/reserved path must not enter plaintext history");
        assert_eq!(err.code(), "invalid-path", "write path {path}");
    }

    let written = versions
        .write_text(
            &write("main", "./notes/a.md", "safe", "m-normalized", "o1", 30),
            &NO_FAULTS,
        )
        .expect("normalized tracked write");
    assert_eq!(written.snapshot.path, "notes/a.md");

    for (index, path) in rejected.iter().enumerate() {
        let err = versions
            .rename_text_file(
                &rename(
                    "main",
                    "./notes/a.md",
                    path,
                    &format!("rename-rejected-{index}"),
                    40 + index as i64,
                ),
                &NO_FAULTS,
            )
            .expect_err("rename destination must pass the plaintext store door");
        assert_eq!(err.code(), "invalid-path", "rename path {path}");
    }

    let read = versions
        .read_text(WS, "main", "notes/a.md")
        .expect("normalized read")
        .expect("normalized alias present");
    assert_eq!(read.text, "safe");
    versions
        .delete_text_file(
            &delete("main", "notes/a.md", "m-delete-normalized", 60),
            &NO_FAULTS,
        )
        .expect("differently-spelled normalized delete");
    assert!(
        versions
            .read_text(WS, "main", "./notes/a.md")
            .expect("normalized absent read")
            .is_none()
    );
}

#[test]
fn create_named_version_forks_and_isolates() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    bootstrap(&mut store);
    let mut vt = VersionedTextStore::new(&mut store);

    vt.write_text(&write("main", "a.md", "v1", "m1", "o1", 10), &NO_FAULTS)
        .expect("write main");
    let _ = vt;
    store
        .read_with(|conn| {
            conn.execute(
                "UPDATE snapshots \
                 SET metadata_summary='imported summary', \
                     metadata_correlation_id='imported correlation' \
                 WHERE workspace_id=?1 AND version_id='main' AND object_id='o1'",
                [WS],
            )
        })
        .expect("seed complete source metadata");
    let mut vt = VersionedTextStore::new(&mut store);

    let fork = vt
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.to_owned(),
                new_version_id: "feat".to_owned(),
                name: "feature".to_owned(),
                from_version_id: "main".to_owned(),
                now_ms: 20,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("fork");
    assert_eq!(fork.kind, VersionKind::Named);
    assert_eq!(fork.fork_version_id.as_deref(), Some("main"));
    assert_eq!(fork.fork_moment_id.as_deref(), Some("m1"));

    assert_eq!(
        vt.read_text(WS, "feat", "a.md").unwrap().unwrap().text,
        "v1"
    );
    let snaps = vt.list_snapshots(WS, "feat").expect("snaps");
    assert_eq!(snaps.len(), 1);
    assert_eq!(snaps[0].object_id, "o1");
    let _ = vt;
    let copied_metadata = store
        .read_with(|conn| {
            let read = |table: &str| {
                conn.query_row(
                    &format!(
                        "SELECT metadata_origin,metadata_summary,metadata_correlation_id \
                         FROM {table} \
                         WHERE workspace_id=?1 AND version_id='feat' AND object_id='o1'"
                    ),
                    [WS],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, Option<String>>(2)?,
                        ))
                    },
                )
            };
            Ok::<_, rusqlite::Error>((read("snapshots")?, read("fork_base_snapshots")?))
        })
        .expect("copied metadata");
    let expected_metadata = (
        "user".to_owned(),
        Some("imported summary".to_owned()),
        Some("imported correlation".to_owned()),
    );
    assert_eq!(
        copied_metadata,
        (expected_metadata.clone(), expected_metadata),
        "omitting either ordinal-18 column from either INSERT...SELECT loses provenance from the live fork or its frozen comparison base.",
    );
    let mut vt = VersionedTextStore::new(&mut store);

    vt.write_text(&write("feat", "a.md", "v2", "m2", "o1", 30), &NO_FAULTS)
        .expect("write feat");
    assert_eq!(
        vt.read_text(WS, "feat", "a.md").unwrap().unwrap().text,
        "v2"
    );
    assert_eq!(
        vt.read_text(WS, "main", "a.md").unwrap().unwrap().text,
        "v1"
    );

    let err = vt
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.to_owned(),
                new_version_id: "feat2".to_owned(),
                name: "feature".to_owned(),
                from_version_id: "main".to_owned(),
                now_ms: 40,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect_err("name conflict");
    assert_eq!(err.code(), "version-name-conflict");
}

#[test]
fn rollback_delete_restores_deleted_content() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    bootstrap(&mut store);
    let mut vt = VersionedTextStore::new(&mut store);
    vt.write_text(&write("main", "a.md", "one", "m1", "o1", 10), &NO_FAULTS)
        .expect("write");
    vt.delete_text_file(&delete("main", "a.md", "m2", 20), &NO_FAULTS)
        .expect("delete");
    vt.rollback_text_file_mutation(&rollback("main", "a.md", "m2"), &NO_FAULTS)
        .expect("rollback");
    assert_eq!(
        vt.read_text(WS, "main", "a.md").unwrap().unwrap().text,
        "one"
    );
}

/// Moment PAYLOAD provenance is what the OPERATION carried; the `before_*`
/// columns are what this store can roll back to. They coincide for every
/// locally authored operation except rename, where the payload moved from one
/// path to another — so a writer that just mirrors the row's own path silently
/// loses the source. Pins what each writer stores.
#[test]
fn every_moment_writer_records_payload_provenance() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    bootstrap(&mut store);
    {
        let mut vt = VersionedTextStore::new(&mut store);
        vt.write_text(&write("main", "a.md", "one", "m1", "o1", 10), &NO_FAULTS)
            .expect("first write");
        vt.write_text(&write("main", "a.md", "two", "m2", "o1", 20), &NO_FAULTS)
            .expect("overwrite");
        vt.rename_text_file(&rename("main", "a.md", "b.md", "m3", 30), &NO_FAULTS)
            .expect("rename");
        vt.delete_text_file(&delete("main", "b.md", "m4", 40), &NO_FAULTS)
            .expect("delete");
    }

    type Provenance = (Option<String>, Option<String>, Option<String>, String);
    let provenance = |moment_id: &str| -> Provenance {
        let id = moment_id.to_owned();
        store
            .read_with(move |conn| {
                Ok::<Provenance, dohc_engine_domain::DomainError>(
                    conn.query_row(
                        "SELECT payload_before_path, payload_before_content_kind, \
                         payload_before_blob_sha256, \
                         payload_after_path FROM moments WHERE moment_id = ?1",
                        rusqlite::params![id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .expect("provenance columns"),
                )
            })
            .expect("read provenance")
    };
    let blob_of = |moment_id: &str| -> Option<String> {
        let id = moment_id.to_owned();
        store
            .read_with(move |conn| {
                Ok::<_, dohc_engine_domain::DomainError>(
                    conn.query_row(
                        "SELECT after_blob_sha256 FROM moments WHERE moment_id = ?1",
                        rusqlite::params![id],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .expect("after digest"),
                )
            })
            .expect("read after digest")
    };

    let first = provenance("m1");
    assert_eq!(first.0, None, "a first write has no payload-before path");
    assert_eq!(first.1, None, "a first write has no payload-before kind");
    assert_eq!(first.2, None, "a first write has no payload-before digest");
    assert_eq!(first.3, "a.md", "payload-after path is where it landed");

    let overwrite = provenance("m2");
    assert_eq!(overwrite.0.as_deref(), Some("a.md"));
    assert_eq!(overwrite.1.as_deref(), Some("text"));
    assert_eq!(
        overwrite.2,
        blob_of("m1"),
        "an overwrite's payload-before is the content it replaced"
    );
    assert_eq!(overwrite.3, "a.md");

    let renamed = provenance("m3");
    assert_eq!(
        renamed.0.as_deref(),
        Some("a.md"),
        "a rename's payload came FROM the source path"
    );
    assert_eq!(
        renamed.3, "b.md",
        "a rename's payload landed at the destination"
    );
    assert_eq!(
        renamed.2,
        blob_of("m2"),
        "a rename carries unchanged content"
    );

    let deleted = provenance("m4");
    assert_eq!(deleted.0.as_deref(), Some("b.md"));
    assert_eq!(deleted.3, "b.md");
    assert_eq!(
        deleted.2,
        blob_of("m4"),
        "a delete's payload-before is the content it removed"
    );
}
