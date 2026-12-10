use dohc_engine_crypto::{SecretDataKey, aead};
use dohc_engine_domain::{
    ApplySecretFileFromVersion, NoFaults, SecretDiskIntent, SecretFileStore, SecretWrite,
    VersionedTextStore, apply_secret_file_from_version_with, list_secret_files_keyless,
};
use dohc_engine_storage::{EngineStore, FaultPoint, Preimage};
use dohc_engine_testkit::harness::open_readonly_keeper;
use dohc_engine_testkit::{EngineDbScan, ScratchDir, ScriptedFaults, decode_hex, engine_db_path};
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
                check: &|_, _, _, _| Ok(Preimage::Absent),
            },
            &NO_FAULTS,
        )
        .expect("write secret")
}

fn write_version(
    store: &mut EngineStore,
    key: &SecretDataKey,
    version_id: &str,
    path: &str,
    text: &str,
    moment_id: &str,
    now_ms: i64,
) -> dohc_engine_domain::SecretWriteResult {
    SecretFileStore::new(store, key)
        .write_secret_file(
            &SecretWrite {
                workspace_id: WS.to_owned(),
                version_id: version_id.to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment_id.to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms,
            },
            SecretDiskIntent::Materialize {
                check: &|_, _, _, _| Ok(Preimage::Absent),
            },
            &NO_FAULTS,
        )
        .expect("write secret version")
}

fn create_feature(store: &mut EngineStore) {
    VersionedTextStore::new(store)
        .create_named_version(
            &dohc_engine_domain::CreateNamedVersion {
                workspace_id: WS.to_owned(),
                new_version_id: "feat".to_owned(),
                name: "feature".to_owned(),
                from_version_id: "main".to_owned(),
                now_ms: 2,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("feature");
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
                check: &|_, _, _, _| Ok(Preimage::Absent),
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
            &|_, _, _, _| Ok(Preimage::Absent),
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
fn every_secret_write_seals_under_a_fresh_iv() {
    // The store-level half of the nonce-freshness proof (the primitive half is
    // `aead::tests::seal_draws_a_fresh_iv_for_identical_plaintext`). Three real
    // content changes, where the first and third carry the same plaintext: a
    // constant or plaintext-derived IV makes rows 1 and 3 identical.
    //
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let key = key();
    let mut store = EngineStore::open(&db, 2).unwrap();

    let repeated = "TOKEN=repeated-value";
    write(&mut store, &key, ".env", repeated, "iv-1", 10);
    // An interposed different value, because a write whose text equals the tip is
    // a deliberate no-op and would never reach `seal` a second time.
    write(&mut store, &key, ".env", "TOKEN=interposed", "iv-2", 11);
    write(&mut store, &key, ".env", repeated, "iv-3", 12);

    let rows: Vec<(String, String, String)> = store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT moment_id, after_iv_base64, after_ciphertext_base64 \
                 FROM secret_moments WHERE workspace_id = ?1 AND path = '.env' \
                 ORDER BY moment_order",
            )?;
            let rows = stmt
                .query_map([WS], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, rusqlite::Error>(rows)
        })
        .unwrap();
    assert_eq!(rows.len(), 3, "three real content changes -> three moments");
    assert_eq!(rows[0].0, "iv-1");
    assert_eq!(rows[2].0, "iv-3");
    assert_ne!(
        rows[0].1, rows[2].1,
        "sealing the same plaintext twice must not reuse the IV"
    );
    assert_ne!(
        rows[0].2, rows[2].2,
        "a reused IV would also make the stored ciphertext identical"
    );

    let plaintexts: Vec<String> = ["iv-1", "iv-3"]
        .iter()
        .map(|moment_id| {
            let (iv, tag, ct, len): (String, String, String, i64) = store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT after_iv_base64, after_auth_tag_base64, \
                         after_ciphertext_base64, after_byte_length \
                         FROM secret_moments WHERE moment_id = ?1",
                        [moment_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                })
                .unwrap();
            let sealed =
                aead::SealedSecret::from_base64(&iv, &tag, &ct, usize::try_from(len).unwrap())
                    .unwrap();
            aead::open(&key, WS, ".env", &sealed)
                .unwrap()
                .into_utf8()
                .unwrap()
        })
        .collect();
    assert_eq!(plaintexts, vec![repeated.to_owned(), repeated.to_owned()]);
}

#[test]
fn crash_after_commit_is_durable() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let key = key();

    {
        let mut store = EngineStore::open(&db, 2).unwrap();
        let faults = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
        let mut secrets = SecretFileStore::new(&mut store, &key);
        let _ = secrets.write_secret_file(
            &SecretWrite {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: "SECRET=durable".to_owned(),
                moment_id: "sm1".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 10,
            },
            SecretDiskIntent::Materialize {
                check: &|_, _, _, _| Ok(Preimage::Absent),
            },
            faults.as_ref(),
        );
        assert!(faults.fired());
    }

    let mut store = EngineStore::open(&db, 3).unwrap();
    assert_eq!(store.table_row_count("secret_files").unwrap(), 1);
    assert_eq!(store.pending_materialization_count().unwrap(), 1);
    let secrets = SecretFileStore::new(&mut store, &key);
    let text = secrets
        .materialize_secret_file(WS, "main", ".env")
        .unwrap()
        .unwrap();
    assert_eq!(text.into_utf8().unwrap(), "SECRET=durable");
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

    write(&mut store, &key, ".env", "TOKEN=from-api", "sm-api", 10);
    store
        .write_with(&NO_FAULTS, |tx| {
            tx.execute(
                "UPDATE secret_moments SET metadata_origin = 'api' WHERE moment_id = 'sm-api'",
                [],
            )
            .expect("mark the tip foreign");
            Ok::<_, dohc_engine_domain::DomainError>(())
        })
        .expect("mark the tip foreign");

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

/// `metadata_origin == "local-file"` is a member of the closed origin set an
/// RPC caller or a replication peer may supply, so capture ownership must not
/// key on it: a remote writer could claim disk ownership it never had.
/// Ownership rides the engine-stamped `capture_owned` column. The `write()`
/// helper here writes exactly the spoof shape: origin `local-file` with
/// `SecretDiskIntent::Materialize` (plaintext not observed on disk).
#[test]
fn capture_ownership_does_not_follow_from_the_caller_supplied_origin() {
    use dohc_engine_domain::{CaptureSecret, CaptureSecretRetire, capture_secret_retire_with};

    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    seed_version(&db, WS);
    let mut store = EngineStore::open(&db, 1).expect("open");
    let key = key();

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
        "a matching origin string must not make an API-written tip capture-owned"
    );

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
        "a matching origin string must not let a disk-driven retire destroy an \
         API-written tip"
    );

    let plaintext = SecretFileStore::new(&mut store, &key)
        .materialize_secret_file(WS, "main", ".env")
        .expect("materialize")
        .expect("tip present");
    assert_eq!(plaintext.into_utf8().expect("utf8"), "TOKEN=from-api");

    SecretFileStore::new(&mut store, &key)
        .capture_secret(
            &CaptureSecret {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env.local".to_owned(),
                text: "TOKEN=observed".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 40,
                claim_foreign_head: true,
            },
            &NO_FAULTS,
        )
        .expect("first capture");
    SecretFileStore::new(&mut store, &key)
        .capture_secret(
            &CaptureSecret {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env.local".to_owned(),
                text: "TOKEN=observed-again".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 50,
                claim_foreign_head: false,
            },
            &NO_FAULTS,
        )
        .expect("capture must still claim a tip it put on disk itself");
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

    SecretFileStore::new(&mut store, &key)
        .write_secret_file(
            &SecretWrite {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: "TOKEN=mine".to_owned(),
                moment_id: COLLIDE.to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 10,
            },
            SecretDiskIntent::Materialize {
                check: &|_, _, _, _| Ok(Preimage::Absent),
            },
            &NO_FAULTS,
        )
        .expect("own workspace write");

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

fn forked_secret(store: &mut EngineStore, key: &SecretDataKey, base: &str) {
    write_version(store, key, "main", ".env", base, "sm-fork-base", 10);
    create_feature(store);
}

#[test]
fn secret_apply_refuses_archived_versions_in_both_directions() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    seed_version(&db, WS);
    let key = key();
    let mut store = EngineStore::open(&db, 2).unwrap();
    forked_secret(&mut store, &key, "A=1\n");
    write_version(&mut store, &key, "feat", ".env", "A=2\n", "sm-feat", 11);
    VersionedTextStore::new(&mut store)
        .set_version_archived(WS, "feat", Some(500), &NO_FAULTS)
        .unwrap();

    for (from, to, id) in [("feat", "main", "sm-m"), ("main", "feat", "sm-u")] {
        let err = apply_secret_file_from_version_with(
            &mut store,
            &key,
            &ApplySecretFileFromVersion {
                workspace_id: WS.to_owned(),
                path: ".env".to_owned(),
                from_version_id: from.to_owned(),
                to_version_id: to.to_owned(),
                moment_id: id.to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 600,
            },
            &|_, _, _, _| Ok(Preimage::Absent),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect_err("archived version must be refused");
        assert!(matches!(
            err,
            dohc_engine_domain::DomainError::InvalidInput {
                reason: "version-archived"
            }
        ));
    }

    for origin in ["restore", "sync"] {
        let restore_err =
            dohc_engine_domain::secrets::restore_secret_file_verbatim_with_metadata_and_after(
                &mut store,
                WS,
                ".env",
                "sm-feat",
                &format!("sm-restore-{origin}"),
                origin,
                None,
                None,
                601,
                &|_, _, _, _| Ok(Preimage::Absent),
                &NO_FAULTS,
                |_, _| Ok(()),
            )
            .expect_err("restoring protected history in an archived version must fail");
        assert!(matches!(
            restore_err,
            dohc_engine_domain::DomainError::InvalidInput {
                reason: "version-archived"
            }
        ));
    }
}
