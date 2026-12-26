use dohc_engine_domain::{
    ConflictChoice, ConflictFileState, ConflictMetadata, ConflictStatus, DeleteTextFile,
    DomainError, NoFaults, ResolveConflictKind, ResolveTextConflict, TextConflict,
    VersionedTextStore, WriteText, insert_text_conflict_if_absent, write_history_text_in_tx,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

fn write(moment: &str, text: &str) -> WriteText {
    WriteText {
        metadata_origin: "restore".into(),
        ..super::versioning::write("ws", "main", "trip.md", text, moment, "note", 1)
    }
}

fn keep_synced_deletion(store: &mut EngineStore) {
    let mut files = VersionedTextStore::new(store);
    files
        .ensure_main_version("ws", "main", 1, &NoFaults)
        .unwrap();
    files
        .write_text(&write("create", "Paris"), &NoFaults)
        .unwrap();
    files
        .write_text(&write("edit", "Tokyo"), &NoFaults)
        .unwrap();
    let present =
        ConflictFileState::text("trip.md", files.read_text("ws", "main", "trip.md").unwrap());
    delete(&mut files);
    let conflict = TextConflict {
        conflict_id: "conflict".into(),
        workspace_id: "ws".into(),
        path: "trip.md".into(),
        target_version_id: "main".into(),
        source_version_id: "main".into(),
        created_at_ms: 2,
        updated_at_ms: 2,
        status: ConflictStatus::Open,
        chosen_from: ConflictChoice::Current,
        resolution: None,
        metadata: ConflictMetadata::origin("sync"),
        base: present.clone(),
        current: ConflictFileState::text("trip.md", None),
        incoming: present,
    };
    store
        .write_with(&NoFaults, |tx| {
            insert_text_conflict_if_absent(tx, &conflict)
        })
        .unwrap();
    VersionedTextStore::new(store)
        .resolve_text_conflict_with(
            &keep_current(),
            &NoFaults,
            |_, _, _| Ok(()),
            |_, _, _| Ok(()),
        )
        .unwrap();
}

fn delete(files: &mut VersionedTextStore<'_>) {
    files
        .delete_text_file(
            &DeleteTextFile {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                path: "trip.md".into(),
                moment_id: "delete".into(),
                request_id: None,
                metadata_origin: "user".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 3,
            },
            &NoFaults,
        )
        .unwrap();
}

fn keep_current() -> ResolveTextConflict {
    ResolveTextConflict {
        workspace_id: "ws".into(),
        conflict_id: "conflict".into(),
        resolution: ResolveConflictKind::KeepCurrent,
        object_id: "fresh".into(),
        write_moment_id: "choice-write".into(),
        delete_moment_id: "choice-delete".into(),
        metadata_origin: "user".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 4,
        request_id: Some("choice-request".into()),
        conflict_answer_budget_bytes: usize::MAX,
    }
}

fn counts(store: &EngineStore) -> [i64; 4] {
    [
        "moments",
        "engine_requests",
        "blobs",
        "materialization_jobs",
    ]
    .map(|table| store.table_row_count(table).unwrap())
}

#[test]
fn synced_deletion_restore_after_keeping_absent_current() {
    let dir = ScratchDir::new().unwrap();
    let db = engine_db_path(&dir).unwrap();
    let mut store = EngineStore::open(&db, 1).unwrap();
    keep_synced_deletion(&mut store);
    drop(store);
    let mut store = EngineStore::open(&db, 5).unwrap();
    let before = counts(&store);
    let mut input = write("restore", "Tokyo");
    input.request_id = Some("restore-request".into());
    let result = store.write_with(&NoFaults, |tx| {
        write_history_text_in_tx(tx, &input, "delete")
    });
    assert_eq!(
        result.unwrap_err().code(),
        "synced-deletion-revival-refused"
    );
    assert_eq!(
        counts(&store),
        before,
        "refusal must leave no write, blob, job, or receipt"
    );
    assert!(
        VersionedTextStore::new(&mut store)
            .read_text("ws", "main", "trip.md")
            .unwrap()
            .is_none()
    );

    let mut new_note = write("new-note", "Tokyo");
    new_note.object_id = "new-object".into();
    new_note.metadata_origin = "user".into();
    assert_eq!(
        VersionedTextStore::new(&mut store)
            .write_text(&new_note, &NoFaults)
            .unwrap()
            .object
            .object_id,
        "new-object"
    );
}

#[test]
fn deletion_evidence_is_scoped_to_sync_version_and_object() {
    for change in [
        "metadata_origin='merge'",
        "target_version_id='other'",
        "incoming_object_id='other'",
    ] {
        let dir = ScratchDir::new().unwrap();
        let mut store = EngineStore::open(&engine_db_path(&dir).unwrap(), 1).unwrap();
        keep_synced_deletion(&mut store);
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(&format!("UPDATE conflicts SET {change}"), [])
                    .unwrap();
                Ok::<_, DomainError>(())
            })
            .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                write_history_text_in_tx(tx, &write("restore", "Tokyo"), "delete")
            })
            .unwrap();
    }
}
