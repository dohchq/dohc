#![cfg(unix)]
use crate::common::materialize::{options, queue};
use dohc_engine_files::{JobOutcome, materialize_one};
use dohc_engine_storage::{EngineStore, MaterializationJob, Preimage};
use dohc_test_scratch::ScratchDir;

use std::os::unix::fs::MetadataExt;

fn job(store: &mut EngineStore, path: &str) -> MaterializationJob {
    let before = store.put_binary_blob(b"before").unwrap();
    queue(store, "settle", path, b"after", Preimage::Present(before))
}

#[test]
fn p0_main_proof_held_descriptor_stays_reachable() {
    let scratch = ScratchDir::new_named("p0-main-descriptor").unwrap();
    let root = scratch.path();
    let mut store = EngineStore::open(&root.join("engine.db"), 0).unwrap();
    let target = root.join("notes.md");
    std::fs::write(&target, b"before").unwrap();
    let writer = std::fs::OpenOptions::new()
        .write(true)
        .open(&target)
        .unwrap();
    let j = job(&mut store, "notes.md");
    assert_eq!(
        materialize_one(&store, root, &j, &options()).unwrap(),
        JobOutcome::Completed
    );
    assert!(
        writer.metadata().unwrap().nlink() > 0,
        "main unlinks an inode still open for writing"
    );
}
