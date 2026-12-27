use super::owner_capture_hold_tests::seed_bound_owner;
use crate::WorkspaceSupervisor;
use dohc_engine_collab::Ydoc;
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::path::Path;

/// Owner-bound pages whose lineage a 167.1 build deleted with their owner rows kept.
fn stranded(db: &Path) {
    let base = Ydoc::wire();
    let _ = base.richdoc_append_paragraph("object");
    let (store, _, _) = seed_bound_owner(
        db,
        "object.md",
        "owned\n",
        "owned-object",
        &base.encode_full_state(),
    );
    store
        .read_with(|conn| {
            conn.execute_batch(
                "DELETE FROM ydoc_updates; DELETE FROM ydoc_snapshots; DELETE FROM ydoc_docs;",
            )
        })
        .unwrap();
}

fn owner_rows(db: &Path) -> (i64, i64) {
    EngineStore::open_read_only(db)
        .unwrap()
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM ydoc_owner_bindings),\
                 (SELECT COUNT(*) FROM owner_ydoc_outboxes WHERE state='quarantined' AND quarantine_reason='retired')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap()
}

#[test]
fn only_a_writable_open_closes_a_stranded_owner_binding() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    stranded(&db);
    assert_eq!(owner_rows(&db), (1, 0));
    let supervisor = WorkspaceSupervisor::new();
    drop(supervisor.open_read_only(&db).unwrap());
    supervisor.close(&db).unwrap();
    assert_eq!(owner_rows(&db), (1, 0), "a read-only open never writes");
    for _ in 0..2 {
        drop(supervisor.open(&db, 50).unwrap());
        supervisor.close(&db).unwrap();
        assert_eq!(owner_rows(&db), (0, 1));
    }
}
