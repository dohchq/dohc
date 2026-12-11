use super::*;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

/// A settle refuses a fenced or owner-bound note by the refusal's own name,
/// which is the name readers match on, and not as bad input.
#[test]
fn a_settle_refuses_a_fenced_or_owner_bound_note_by_name() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&engine_db_path(scratch.path()).unwrap(), 1_000).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    let claim = store.put_binary_blob(b"lineage").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO live_restore_fences(workspace_id,main_version_id,object_id,relay_database_namespace,operation_id,input_json,receipt_json) VALUES('ws','main','fenced','relay','restore','{}','{}')",
                [],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "INSERT INTO ydoc_owner_bindings VALUES('ws','main','owned',?1,'{}','relay',1,0,0,?1,100,100)",
                params![claim],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .unwrap();
    for (object, code) in [
        ("fenced", "restore-fenced"),
        ("owned", "owner-outbox-frozen"),
    ] {
        let key = DocKey::new("ws", "main", object).unwrap();
        let error = store
            .write_with(&NoFaults, |tx| require_ordinary_settle(tx, &key, None))
            .unwrap_err();
        assert_eq!(error.code(), code, "{object}: {error:?}");
    }
}
