use dohc_engine_crypto::SecretDataKey;
use dohc_engine_domain::{
    NoFaults, SecretDiskIntent, SecretFileStore, SecretWrite, VersionedTextStore,
    list_secret_files_keyless,
};
use dohc_engine_storage::{EngineStore, Preimage};
use dohc_engine_testkit::harness::open_readonly_keeper;
use dohc_engine_testkit::{EngineDbScan, ScratchDir, decode_hex, engine_db_path};
use rusqlite::params;
use std::path::Path;

const NO_FAULTS: NoFaults = NoFaults;
const WS: &str = "ws-secret";

fn key() -> SecretDataKey {
    SecretDataKey::from_bytes(&[0x11u8; 32]).expect("key")
}

fn seed_version(db: &Path, workspace: &str) {
    let mut store = EngineStore::open(db, 1).expect("open");
    let mut vt = VersionedTextStore::new(&mut store);
    vt.ensure_main_version(workspace, "main", 1, &NO_FAULTS)
        .expect("main");
}

fn write(
    store: &mut EngineStore,
    key: &SecretDataKey,
    path: &str,
    text: &str,
    moment_id: &str,
    now_ms: i64,
) -> dohc_engine_domain::SecretWriteResult {
    let mut secrets = SecretFileStore::new(store, key);
    secrets
        .write_secret_file(
            &SecretWrite {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment_id.to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: Some("Updated .env".to_owned()),
                metadata_correlation_id: None,
                now_ms,
            },
            SecretDiskIntent::Materialize {
                check: &|_, _, _, _| Ok(Some(Preimage::Absent)),
            },
            &NO_FAULTS,
        )
        .expect("write secret")
}

#[test]
fn restoring_before_the_first_write_queues_a_delete_for_the_outgoing_tip() {
    use dohc_engine_domain::{SecretOp, restore_secret_file_verbatim_with_metadata_and_after};
    use dohc_engine_storage::{JobStatus, MaterializationOperation, hex_sha256};

    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let mut store = EngineStore::open(&db, 2).unwrap();
    write(&mut store, &key(), ".env", "first", "initial", 10);
    let original = store
        .load_materialization_job("secret-mat_initial")
        .unwrap()
        .unwrap();
    let preimage = Preimage::Present(hex_sha256(b"first"));
    let result = restore_secret_file_verbatim_with_metadata_and_after(
        &mut store,
        WS,
        ".env",
        "initial",
        "undo",
        "restore",
        None,
        None,
        20,
        &|_, _, _, _| Ok(Some(preimage.clone())),
        &NO_FAULTS,
        |_, _| Ok(()),
    )
    .unwrap();

    assert_eq!(result.restored, "deleted");
    let moment = result.moment.expect("new delete moment");
    assert_eq!(moment.operation, SecretOp::Delete);
    assert!(
        list_secret_files_keyless(&store, WS, "main")
            .unwrap()
            .is_empty()
    );
    let job = store
        .load_materialization_job("secret-mat_undo")
        .unwrap()
        .unwrap();
    assert_eq!(job.status, JobStatus::Pending);
    assert_eq!(job.operation, MaterializationOperation::Delete);
    assert_eq!(job.content_sha256, original.content_sha256);
    assert_eq!(job.preimage, preimage);
    assert_eq!(job.target_generation, moment.moment_order);
    assert!(job.target_generation > original.target_generation);
}

#[test]
fn secret_write_and_delete_refuse_non_secret_paths() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let key = key();
    let mut store = EngineStore::open(&db, 2).unwrap();
    let mut secrets = SecretFileStore::new(&mut store, &key);

    let write_err = secrets
        .write_secret_file(
            &SecretWrite {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: "notes/ordinary.md".to_owned(),
                text: "not a secret route".to_owned(),
                moment_id: "sm-non-secret-write".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 10,
            },
            SecretDiskIntent::Materialize {
                check: &|_, _, _, _| Ok(Some(Preimage::Absent)),
            },
            &NO_FAULTS,
        )
        .expect_err("ordinary path must not enter the secret store");
    assert_eq!(write_err.code(), "not-secret-path");

    let delete_err = secrets
        .delete_secret_file(
            &dohc_engine_domain::SecretDelete {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: "notes/ordinary.md".to_owned(),
                moment_id: "sm-non-secret-delete".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 11,
            },
            &|_, _, _, _| Ok(Some(Preimage::Absent)),
            &NO_FAULTS,
        )
        .expect_err("ordinary path delete must fail at the store door");
    assert_eq!(delete_err.code(), "not-secret-path");
}

#[test]
fn secret_write_debug_redacts_cleartext() {
    let w = SecretWrite {
        workspace_id: WS.to_owned(),
        version_id: "main".to_owned(),
        path: ".env".to_owned(),
        text: "PASSWORD=hunter2".to_owned(),
        moment_id: "sm1".to_owned(),
        metadata_origin: "api".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms: 1,
    };
    let rendered = format!("{w:?}");
    assert!(
        !rendered.contains("hunter2"),
        "Debug must not leak cleartext"
    );
    assert!(rendered.contains("<redacted, 16 bytes>"));
    assert!(rendered.contains(".env"));
}

#[test]
fn plaintext_never_leaks_into_engine_db_or_wal() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let key = key();

    // A highly distinctive marker so any leak is unmistakable in a byte scan.
    let marker = "MARKER_2f9c1e7b_TOP_SECRET_VALUE";
    let text = format!("PASSWORD={marker}\nTOKEN={marker}-2\n");

    let keeper = {
        let mut store = EngineStore::open(&db, 2).unwrap();
        write(&mut store, &key, ".env", &text, "sm1", 10);
        let stats = list_secret_files_keyless(&store, WS, "main").unwrap();
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].byte_length, text.len() as i64);
        let secrets = SecretFileStore::new(&mut store, &key);
        let moments = secrets.list_secret_moments(WS, Some("main"), None).unwrap();
        assert_eq!(moments.len(), 1);
        // Snapshotted while the store is still open and held past the scan below:
        // closing the last connection checkpoints the WAL into the main file and
        // normally deletes it, so plaintext that reached a WAL page and was later
        // overwritten would be erased before this test could look for it, and the
        // absence assertion would pass over destroyed evidence.
        let keeper = open_readonly_keeper(&db).expect("wal keeper");
        drop(store);
        keeper
    };

    let scan = EngineDbScan::read(&db);
    scan.assert_absent_in_every_form("plaintext marker", marker);
    // The whole plaintext, in both forms: raw bytes, and the base64 that
    // ciphertext is stored as. A write site that base64-encoded the plaintext
    // on the way in would slip past the raw-marker scan alone.
    scan.assert_secret_plaintext_absent(&text);
    scan.assert_stored_ciphertext_scanned(&db);
    // ...and the WAL really survived the writer's close, so the absence above
    // covers the bytes a leak would have written there.
    scan.assert_scanned_wal();

    let store = EngineStore::open(&db, 3).unwrap();
    let ct_present: i64 = store
        .read_with(|conn| conn.query_row("SELECT COUNT(*) FROM secret_files", [], |r| r.get(0)))
        .unwrap();
    assert_eq!(ct_present, 1, "the encrypted tip must be stored");
    assert_eq!(
        store.table_row_count("snapshots").unwrap(),
        0,
        "a secret write must not create a plaintext snapshot row"
    );
    drop(keeper);
}

#[test]
fn ciphertext_spliced_from_another_secret_path_fails_closed() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let key = key();

    // EQUAL-LENGTH plaintexts, and the splice below copies `byte_length` too.
    // `SealedSecret::from_base64` prechecks the encoded ciphertext length against
    // the declared `byte_length` before decoding, so a length mismatch would be
    // rejected as `invalid-base64` and this test would pass for the wrong reason.
    // Keeping the row internally consistent leaves the AAD path binding as the
    // only thing that can reject it.
    let dot_env = "SECRET=aaaaaaaa";
    let prod_env = "SECRET=bbbbbbbb";
    assert_eq!(dot_env.len(), prod_env.len());
    {
        let mut store = EngineStore::open(&db, 2).unwrap();
        write(&mut store, &key, ".env", dot_env, "sm-dot-env", 10);
        write(&mut store, &key, "prod.env", prod_env, "sm-prod-env", 11);
    }

    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let spliced = conn
            .execute(
                "UPDATE secret_files SET \
                   iv_base64 = (SELECT iv_base64 FROM secret_files WHERE path = '.env'), \
                   auth_tag_base64 = \
                     (SELECT auth_tag_base64 FROM secret_files WHERE path = '.env'), \
                   ciphertext_base64 = \
                     (SELECT ciphertext_base64 FROM secret_files WHERE path = '.env'), \
                   byte_length = (SELECT byte_length FROM secret_files WHERE path = '.env') \
                 WHERE path = 'prod.env'",
                [],
            )
            .unwrap();
        assert_eq!(spliced, 1, "the splice must hit exactly the prod.env row");
        let (spliced_iv, source_iv): (String, String) = conn
            .query_row(
                "SELECT (SELECT iv_base64 FROM secret_files WHERE path = 'prod.env'), \
                        (SELECT iv_base64 FROM secret_files WHERE path = '.env')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(spliced_iv, source_iv, "the splice really landed");
    }

    let mut store = EngineStore::open(&db, 3).unwrap();
    let secrets = SecretFileStore::new(&mut store, &key);
    assert_eq!(
        secrets
            .materialize_secret_file(WS, "main", ".env")
            .unwrap()
            .unwrap()
            .into_utf8()
            .unwrap(),
        dot_env
    );
    let err = secrets
        .materialize_secret_file(WS, "main", "prod.env")
        .unwrap_err();
    assert_eq!(
        err.code(),
        "decrypt-failed",
        "ciphertext sealed for .env must not open under prod.env"
    );
    let inband_err = secrets
        .materialize_secret_file_inband(WS, "main", "prod.env", 1024)
        .unwrap_err();
    assert_eq!(inband_err.code(), "decrypt-failed");
}

#[test]
fn ts_written_ciphertext_decrypts_in_the_rust_store() {
    let fixture_path = format!(
        "{}/../dohc-engine-crypto/tests/fixtures/ts_secret_ciphertext.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let raw = std::fs::read_to_string(&fixture_path).expect("read fixture");
    let fixture: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let entry = &fixture["entries"][0]; // path ".env"
    let ts_ws = entry["workspaceId"].as_str().unwrap();
    let ts_path = entry["path"].as_str().unwrap();
    let plaintext = entry["plaintext"].as_str().unwrap();
    let iv_b64 = entry["ivBase64"].as_str().unwrap();
    let tag_b64 = entry["authTagBase64"].as_str().unwrap();
    let ct_b64 = entry["ciphertextBase64"].as_str().unwrap();
    let byte_length = entry["byteLength"].as_u64().unwrap() as i64;
    let key =
        SecretDataKey::from_bytes(&decode_hex(entry["dataKeyHex"].as_str().unwrap())).unwrap();

    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, ts_ws);

    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute("PRAGMA foreign_keys = ON", []).unwrap();
        conn.execute(
            "INSERT INTO secret_files (workspace_id, version_id, path, iv_base64, auth_tag_base64, \
             ciphertext_base64, byte_length, updated_at_ms, latest_moment_id) \
             VALUES (?1, 'main', ?2, ?3, ?4, ?5, ?6, 100, 'ts-moment')",
            params![ts_ws, ts_path, iv_b64, tag_b64, ct_b64, byte_length],
        )
        .unwrap();
    }

    let mut store = EngineStore::open(&db, 2).unwrap();
    let secrets = SecretFileStore::new(&mut store, &key);
    let materialized = secrets
        .materialize_secret_file(ts_ws, "main", ts_path)
        .unwrap()
        .expect("present");
    assert_eq!(
        materialized.into_utf8().unwrap(),
        plaintext,
        "a TS-written secret must decrypt byte-exact in the Rust store"
    );
}

#[test]
fn capture_secret_ownership_is_enforced_in_both_directions() {
    use dohc_engine_domain::{CaptureSecret, CaptureSecretRetire, capture_secret_retire_with};

    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    seed_version(&db, WS);
    let mut store = EngineStore::open(&db, 1).expect("open");
    let key = key();

    // The write carries the same origin as capture, but has no disk ownership marker.
    write(&mut store, &key, ".env", "TOKEN=from-api", "sm-api", 10);

    let refused = SecretFileStore::new(&mut store, &key).capture_secret(
        &CaptureSecret {
            workspace_id: WS.to_owned(),
            version_id: "main".to_owned(),
            path: ".env".to_owned(),
            text: "TOKEN=from-disk".to_owned(),
            metadata_origin: "local-file".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            now_ms: 20,
            claim_foreign_head: false,
        },
        &NO_FAULTS,
    );
    assert!(
        matches!(
            refused,
            Err(dohc_engine_domain::DomainError::CaptureNotOwned)
        ),
        "first sight must not claim a foreign secret tip"
    );

    // Retire must refuse too — the plaintext may never have been on disk.
    let retired = capture_secret_retire_with(
        &mut store,
        &CaptureSecretRetire {
            workspace_id: WS.to_owned(),
            version_id: "main".to_owned(),
            path: ".env".to_owned(),
            metadata_origin: "local-file".to_owned(),
            metadata_correlation_id: None,
            now_ms: 30,
            only_if_own_origin: true,
        },
        &NO_FAULTS,
        |_, _| Ok(()),
    )
    .expect("keyless retire");
    assert!(
        retired.is_none(),
        "a foreign secret tip must never be retired by a disk-driven pass"
    );

    let plaintext = SecretFileStore::new(&mut store, &key)
        .materialize_secret_file(WS, "main", ".env")
        .expect("materialize")
        .expect("tip present");
    assert_eq!(plaintext.into_utf8().expect("utf8"), "TOKEN=from-api");

    let claimed = SecretFileStore::new(&mut store, &key)
        .capture_secret(
            &CaptureSecret {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: "TOKEN=user-edited".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 40,
                claim_foreign_head: true,
            },
            &NO_FAULTS,
        )
        .expect("an observed edit is authoritative");
    assert!(claimed.changed);
    let plaintext = SecretFileStore::new(&mut store, &key)
        .materialize_secret_file(WS, "main", ".env")
        .expect("materialize")
        .expect("tip present");
    assert_eq!(plaintext.into_utf8().expect("utf8"), "TOKEN=user-edited");

    let retired = capture_secret_retire_with(
        &mut store,
        &CaptureSecretRetire {
            workspace_id: WS.to_owned(),
            version_id: "main".to_owned(),
            path: ".env".to_owned(),
            metadata_origin: "local-file".to_owned(),
            metadata_correlation_id: None,
            now_ms: 50,
            only_if_own_origin: true,
        },
        &NO_FAULTS,
        |_, _| Ok(()),
    )
    .expect("keyless retire");
    assert!(retired.is_some(), "capture retires the tip it owns");
}

/// The folder has the file once its own text is found there, whoever wrote it.
#[test]
fn finding_a_protected_file_that_was_set_aside_ends_that_with_the_capture() {
    use dohc_engine_domain::{CaptureSecret, is_set_aside_in, set_aside_in_tx};

    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    seed_version(&db, WS);
    let mut store = EngineStore::open(&db, 1).expect("open");
    let key = key();
    write(&mut store, &key, ".env", "TOKEN=synced", "sm-synced", 10);
    store
        .write_with(&NO_FAULTS, |tx| {
            tx.execute("UPDATE secret_moments SET metadata_origin = 'sync'", [])
                .expect("mark the tip foreign");
            set_aside_in_tx(tx, WS, "main", ".env", "name")
        })
        .expect("set aside");
    let mut find = |text: &str| {
        let found = SecretFileStore::new(&mut store, &key).capture_secret(
            &CaptureSecret {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: text.to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 20,
                claim_foreign_head: false,
            },
            &NO_FAULTS,
        );
        let aside = store
            .read_with(|conn| is_set_aside_in(conn, WS, "main", ".env"))
            .expect("read");
        (found, aside)
    };

    let (found, aside) = find("TOKEN=mine");
    assert_eq!(
        found.expect_err("the person's own").code(),
        "capture-not-owned"
    );
    assert!(aside);
    let (found, aside) = find("TOKEN=synced");
    assert!(!found.expect("the file's own text").changed);
    assert!(!aside);
    let (found, _) = find("TOKEN=edited");
    assert!(found.expect("a file like any other").changed);
}

/// `secret_moments` is keyed by `(workspace_id, moment_id)`, so a same-named
/// moment can exist in another workspace — replication inserts secret moments
/// with ids chosen elsewhere and enqueues no materialization job, so nothing
/// makes those ids unique across workspaces. Stamping disk ownership by bare
/// moment id would hand capture a foreign workspace's secret, and capture
/// retires what it owns once the file disappears.
#[test]
fn capture_ownership_never_crosses_a_workspace_boundary() {
    use dohc_engine_domain::CaptureSecret;

    const OTHER_WS: &str = "ws-other";
    const COLLIDE: &str = "shared-moment-id";

    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    seed_version(&db, WS);
    seed_version(&db, OTHER_WS);
    let mut store = EngineStore::open(&db, 1).expect("open");
    let key = key();

    write(&mut store, &key, ".env", "TOKEN=mine", COLLIDE, 10);

    // A replicated tip in another workspace carrying the same moment id: no
    // materialization job, because its plaintext never reaches local disk.
    store
        .write_with(&NO_FAULTS, |tx| {
            tx.execute(
                "INSERT INTO secret_moments (workspace_id, moment_order, moment_id, version_id, \
                 path, recorded_at_ms, operation, metadata_origin, after_present, \
                 after_iv_base64, after_auth_tag_base64, after_ciphertext_base64, \
                 after_byte_length, capture_owned) \
                 VALUES (?1, 0, ?2, 'main', '.env', 5, 'write', 'sync', 1, 'iv', 'tag', 'ct', 3, 0)",
                params![OTHER_WS, COLLIDE],
            )
            .expect("replicated moment");
            tx.execute(
                "INSERT INTO secret_files (workspace_id, version_id, path, iv_base64, \
                 auth_tag_base64, ciphertext_base64, byte_length, updated_at_ms, \
                 latest_moment_id) \
                 VALUES (?1, 'main', '.env', 'iv', 'tag', 'ct', 3, 5, ?2)",
                params![OTHER_WS, COLLIDE],
            )
            .expect("replicated tip");
            Ok::<_, dohc_engine_domain::DomainError>(())
        })
        .expect("seed the replicated tip");

    SecretFileStore::new(&mut store, &key)
        .capture_secret(
            &CaptureSecret {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: "TOKEN=mine".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 20,
                claim_foreign_head: true,
            },
            &NO_FAULTS,
        )
        .expect("verified dedupe");

    let owned = |store: &EngineStore, workspace: &str| -> i64 {
        let ws = workspace.to_owned();
        store
            .read_with(move |conn| {
                Ok::<_, dohc_engine_domain::DomainError>(
                    conn.query_row(
                        "SELECT capture_owned FROM secret_moments \
                         WHERE workspace_id = ?1 AND moment_id = ?2",
                        params![ws, COLLIDE],
                        |row| row.get::<_, i64>(0),
                    )
                    .expect("capture_owned"),
                )
            })
            .expect("read capture_owned")
    };
    assert_eq!(owned(&store, WS), 1, "capture owns the tip it verified");
    assert_eq!(
        owned(&store, OTHER_WS),
        0,
        "another workspace's same-named moment must be untouched"
    );
}
