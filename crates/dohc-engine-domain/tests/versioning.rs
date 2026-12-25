use dohc_engine_domain::{
    CreateNamedVersion, DeleteTextFile, NoFaults, RenameTextFile, VersionKind, VersionedTextStore,
    WriteText,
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
        "secrets/.env.local",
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
