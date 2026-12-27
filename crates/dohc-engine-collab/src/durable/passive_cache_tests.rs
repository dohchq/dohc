use super::*;
use dohc_engine_storage::NoFaults;
use dohc_test_scratch::ScratchDir;

fn setup() -> (ScratchDir, EngineStore, DocKey) {
    let scratch = ScratchDir::new_named("passive-transaction-cache").unwrap();
    let mut store = EngineStore::open_passive(&scratch.join("engine.db"), 0, None, None).unwrap();
    let key = DocKey::new("ws", "main", "object-0").unwrap();
    seed_note_parents(&mut store, &key, 0);
    ensure_marker(
        &mut store,
        &key,
        ContentKind::Plaintext,
        Regime::Replicated,
        &NoFaults,
        0,
    )
    .unwrap();
    (scratch, store, key)
}

#[test]
fn dedupe_only_document_rebuilds_and_detects_missing_dependencies() {
    let (_scratch, mut store, key) = setup();
    let doc = Ydoc::wire();
    doc.plaintext_insert(0, "unreceived");
    let pending = doc.plaintext_insert(10, "successor");
    store
        .write_with(&NoFaults, |tx| {
            TransactionDocCache::new(tx).append(&key, &pending, 1)?;
            Ok::<_, CollabError>(())
        })
        .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            let mut cache = TransactionDocCache::new(tx);
            assert!(cache.append(&key, &pending, 1)?.deduped);
            assert!(!cache.docs.contains_for_test(&key));
            assert!(cache.has_missing_updates(&key)?);
            Ok::<_, CollabError>(())
        })
        .unwrap();
}
