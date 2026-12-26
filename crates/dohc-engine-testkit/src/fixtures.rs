//! Shared scratch stores and byte fixtures for engine tests.

use std::path::PathBuf;

use dohc_engine_domain::{NoFaults, VersionedTextStore};
use dohc_engine_storage::EngineStore;

use crate::scratch::{ScratchDir, engine_db_path};

/// An empty engine store under a scratch workspace, opened at `now_ms = 1_000`.
/// The path is returned so a test can reopen the same database.
/// The runner's closed schema image is used when configured; see [`crate::open_empty_store`].
pub fn open_store() -> (ScratchDir, PathBuf, EngineStore) {
    open_store_at(1_000)
}

/// An isolated store with the workspace's main version ready at `now_ms`.
pub fn open_main_store(workspace_id: &str, now_ms: i64) -> (ScratchDir, PathBuf, EngineStore) {
    let (scratch, path, mut store) = open_store_at(now_ms);
    VersionedTextStore::new(&mut store)
        .ensure_main_version(workspace_id, "main", now_ms, &NoFaults)
        .expect("main version");
    (scratch, path, store)
}

fn open_store_at(now_ms: i64) -> (ScratchDir, PathBuf, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let path = engine_db_path(&scratch).expect("db path");
    let store = crate::open_empty_store(&path, now_ms);
    (scratch, path, store)
}

/// Decode a lowercase-hex fixture into bytes.
pub fn decode_hex(encoded: &str) -> Vec<u8> {
    assert_eq!(encoded.len() % 2, 0, "hex fixture must have complete bytes");
    encoded
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let pair = std::str::from_utf8(pair).expect("hex utf8");
            u8::from_str_radix(pair, 16).expect("hex byte")
        })
        .collect()
}

/// Replace the unique occurrence of a byte in a fixture.
pub fn flip_byte(update: &[u8], from: u8, to: u8) -> Vec<u8> {
    let positions: Vec<usize> = update
        .iter()
        .enumerate()
        .filter_map(|(index, byte)| (*byte == from).then_some(index))
        .collect();
    assert_eq!(
        positions.len(),
        1,
        "payload byte must be unambiguous in the wire bytes"
    );
    let mut hostile = update.to_vec();
    hostile[positions[0]] = to;
    hostile
}
