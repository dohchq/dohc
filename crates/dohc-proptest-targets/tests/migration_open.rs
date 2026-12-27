//! Fuzz coverage for corrupted database bytes at the open/migration boundary.
//!
//! Plain proptest keeps this target native-Windows compatible. The default is
//! 32 cases per property and can be scaled with `PROPTEST_CASES`.

use dohc_engine_storage::{CorruptionKind, ENGINE_SCHEMA_VERSION, EngineStore, classify};
use dohc_engine_testkit::{
    ScratchDir, engine_db_path,
    harness::{shm_sidecar, wal_sidecar},
};
use proptest::prelude::*;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug)]
enum ValidDbMutation {
    HeaderFlip { offset: usize, mask: u8 },
    Truncate { length: usize },
    OversizeHeader { offset: usize, bytes: Vec<u8> },
}

fn valid_db_mutation() -> impl Strategy<Value = ValidDbMutation> {
    prop_oneof![
        (0usize..16, 1u8..=u8::MAX)
            .prop_map(|(offset, mask)| ValidDbMutation::HeaderFlip { offset, mask }),
        (1usize..100).prop_map(|length| ValidDbMutation::Truncate { length }),
        (0usize..16, prop::collection::vec(any::<u8>(), 1..1024),)
            .prop_map(|(offset, bytes)| ValidDbMutation::OversizeHeader { offset, bytes }),
    ]
}

/// The canonical valid `engine.db` image, built once per test process. What
/// varies across cases is the mutation, not the base bytes, and creating a real
/// store (migration ledger + WAL fsyncs) cost ~87ms — two orders of magnitude
/// more than the case itself, which is what made a large `PROPTEST_CASES`
/// corpus impractical.
fn valid_db_image() -> &'static [u8] {
    static IMAGE: OnceLock<Vec<u8>> = OnceLock::new();
    IMAGE.get_or_init(|| {
        let scratch = ScratchDir::new().expect("scratch");
        let path = engine_db_path(&scratch).expect("db path");
        let store = EngineStore::open(&path, 1_000).expect("create valid engine db");
        drop(store);
        // The main file alone must contain every committed page.
        for sidecar in [wal_sidecar(&path), shm_sidecar(&path)] {
            assert!(
                !sidecar.try_exists().expect("check closed database"),
                "unexpected sidecar: {}",
                sidecar.display()
            );
        }
        std::fs::read(&path).expect("read valid engine db")
    })
}

/// A scratch workspace holding a byte-identical copy of the canonical image.
fn fresh_db() -> (ScratchDir, PathBuf, Vec<u8>) {
    let bytes = valid_db_image().to_vec();
    let scratch = ScratchDir::new().expect("scratch");
    let path = engine_db_path(&scratch).expect("db path");
    std::fs::write(&path, &bytes).expect("seed valid engine db");
    (scratch, path, bytes)
}

fn assert_rejected_as_corruption(path: &Path) {
    match EngineStore::open(path, 2_000) {
        Ok(_) => panic!("corrupted database must not open or migrate"),
        Err(error) => assert_eq!(
            classify(&error),
            CorruptionKind::Corruption,
            "unexpected open error: {}",
            error.code()
        ),
    }
}

fn assert_fingerprint_refused(fingerprint: i32, code: &str, kind: CorruptionKind) {
    let (_scratch, path, mut bytes) = fresh_db();
    bytes[60..64].copy_from_slice(&fingerprint.to_be_bytes());
    std::fs::write(&path, &bytes).expect("write foreign fingerprint");

    let Err(error) = EngineStore::open(&path, 2_000) else {
        panic!("fingerprint {fingerprint} must not open or migrate");
    };
    assert_eq!(error.code(), code);
    assert_eq!(classify(&error), kind);
    let after = std::fs::read(&path).expect("read fenced database");
    assert_eq!(after, bytes, "fingerprint fence must preserve evidence");
}

#[test]
fn zero_fingerprint_on_a_nonempty_database_is_foreign() {
    assert_fingerprint_refused(0, "foreign-database", CorruptionKind::Corruption);
}

proptest! {
    #![proptest_config(crate::store_config())]

    /// Critical-header flips, short truncations, and oversized insertions into
    /// a valid SQLite header are typed corruption, never an implicit rebuild.
    #[test]
    fn corrupted_valid_database_never_opens_or_migrates(mutation in valid_db_mutation()) {
        let (_scratch, path, mut bytes) = fresh_db();
        match mutation {
            ValidDbMutation::HeaderFlip { offset, mask } => bytes[offset] ^= mask,
            ValidDbMutation::Truncate { length } => bytes.truncate(length),
            ValidDbMutation::OversizeHeader { offset, bytes: extra } => {
                bytes.splice(offset..offset, extra);
            }
        }
        std::fs::write(&path, &bytes).expect("write corrupted engine db");

        assert_rejected_as_corruption(&path);
        let after = std::fs::read(&path).expect("read rejected engine db");
        prop_assert_eq!(after, bytes, "open must not repair corrupted evidence");
    }

    #[test]
    fn unsupported_fingerprint_is_refused_before_migration(fingerprint in any::<i32>()) {
        prop_assume!(fingerprint != 0 && i64::from(fingerprint) != ENGINE_SCHEMA_VERSION);
        assert_fingerprint_refused(fingerprint, "unsupported-fingerprint", CorruptionKind::UnsupportedFingerprint);
    }
}
