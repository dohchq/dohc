//! On the owner's own computer a shared note is live through its owner
//! binding, with no relay activation. Capture holds a file that changed
//! outside dohc there, as it does on a relay host, and never holds the text
//! dohc itself puts in the file (#4003, #2756).
use super::*;
use crate::{CaptureLineage, admit_capture_in_tx, prepare_local_ydoc_lineage_in_tx};

const OUTSIDE: &str = "Changed outside dohc.\n";

/// The owner's durable rows, which capture's decision must leave alone.
fn owner_rows(store: &EngineStore) -> Vec<String> {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT json_array(o.outbox_id,o.state,o.pending_bytes,o.quarantine_reason,b.binding_revision,b.accepted_cursor) \
                 FROM ydoc_owner_bindings b LEFT JOIN owner_ydoc_outboxes o ON o.workspace_id=b.workspace_id \
                 AND o.main_version_id=b.main_version_id AND o.object_id=b.object_id ORDER BY 1",
            )?
            .query_map([], |row| row.get(0))?
            .collect()
        })
        .unwrap()
}

/// What capture decides for `text` at `owner.md`. Deciding writes nothing.
fn admission(store: &mut EngineStore, text: &str) -> CaptureLineage {
    let key = DocKey::new("ws", "main", "object").unwrap();
    let before = owner_rows(store);
    let dohc_engine_storage::TxnOutcome::Committed(outcome) = store
        .write_with(&NoFaults, |tx| {
            let prepared = prepare_local_ydoc_lineage_in_tx(tx, &key)?;
            admit_capture_in_tx(tx, &prepared, "owner.md", text)
        })
        .unwrap()
    else {
        panic!("the decision must complete")
    };
    assert_eq!(owner_rows(store), before, "deciding writes no owner row");
    outcome
}

fn no_activation(store: &EngineStore) {
    let activations: i64 = store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM live_owner_activations", [], |row| {
                row.get(0)
            })
        })
        .unwrap();
    assert_eq!(activations, 0, "the desktop's shape has no activation");
}

/// The owner's binding with nothing pending: its own text is not held, and
/// bytes from outside are.
#[test]
fn a_bound_note_holds_an_outside_change_and_not_its_own_text() {
    let mut owner = restore_owner();
    no_activation(&owner.store);
    let initial = owner.initial_text.clone();
    assert_ne!(
        admission(&mut owner.store, &initial),
        CaptureLineage::HeldOutside
    );
    assert_eq!(
        admission(&mut owner.store, OUTSIDE),
        CaptureLineage::HeldOutside
    );
}
