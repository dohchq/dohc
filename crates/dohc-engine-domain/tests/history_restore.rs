use dohc_engine_domain::{
    DeleteTextFile, DomainError, NoFaults, RenameTextFile, VersionedTextStore, WriteText,
    replayed_undo_operation_in, undo_request_fingerprint, write_history_text_in_tx,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

fn write(object: &str, moment: &str, text: &str) -> WriteText {
    WriteText {
        metadata_origin: "restore".into(),
        ..super::versioning::write("ws", "main", "response.md", text, moment, object, 1)
    }
}

#[test]
fn undo_replay_checks_the_payload_before_the_request_kind() {
    let dir = ScratchDir::new().unwrap();
    let mut store = EngineStore::open(&engine_db_path(&dir).unwrap(), 1).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            let op = "dohc-operation:move";
            let replay = |id| replayed_undo_operation_in(tx, "ws", op, id, None);
            assert_eq!(replay("undo")?, None);
            tx.execute(
                "INSERT INTO engine_requests(request_id,payload_hash,result_seq,committed_at,kind)
                 VALUES('other','unrelated',0,1,NULL), ('undo',?1,0,2,'history-undo-pending')",
                [undo_request_fingerprint(tx, "ws", op, None)?],
            )
            .unwrap();
            assert!(matches!(
                replay("other"),
                Err(DomainError::IdempotencyKeyReuseMismatch)
            ));
            assert_eq!(replay("undo")?, None);

            tx.execute(
                "INSERT INTO history_undo_plans
                    (request_id,workspace_id,version_id,operation_id,plan_json)
                 VALUES('undo','ws','original',?1,'{}')",
                [op],
            )
            .unwrap();
            tx.execute(
                "UPDATE engine_requests SET kind='history-undo-complete' WHERE request_id='undo'",
                [],
            )
            .unwrap();
            assert_eq!(replay("undo")?, Some(("original".into(), vec![])));
            Ok::<_, DomainError>(())
        })
        .unwrap();
}

#[test]
fn history_restore_cannot_steal_a_live_object_or_a_replacement_path() {
    let dir = ScratchDir::new().unwrap();
    let db = engine_db_path(&dir).unwrap();
    let mut store = EngineStore::open(&db, 1).unwrap();
    {
        let mut files = VersionedTextStore::new(&mut store);
        files
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        files
            .write_text(&write("accepted", "create", "response"), &NoFaults)
            .unwrap();
        files
            .write_text(&write("ignored", "edit", "edited"), &NoFaults)
            .unwrap();
        files
            .rename_text_file(
                &RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: "response.md".into(),
                    to_path: "renamed.md".into(),
                    moment_id: "rename".into(),
                    request_id: None,
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                },
                &NoFaults,
            )
            .unwrap();
    }
    let restore = write("untrusted-object", "restore", "response");
    let refused = store.write_with(&NoFaults, |tx| {
        write_history_text_in_tx(tx, &restore, "edit")
    });
    assert!(matches!(refused, Err(DomainError::InvalidInput { .. })));
    {
        let mut files = VersionedTextStore::new(&mut store);
        assert_eq!(
            files
                .read_text("ws", "main", "renamed.md")
                .unwrap()
                .unwrap()
                .text,
            "edited"
        );
        assert!(
            files
                .read_text("ws", "main", "response.md")
                .unwrap()
                .is_none()
        );
        files
            .delete_text_file(
                &DeleteTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    path: "renamed.md".into(),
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
        files
            .write_text(&write("replacement", "replace", "replacement"), &NoFaults)
            .unwrap();
    }
    let refused = store.write_with(&NoFaults, |tx| {
        write_history_text_in_tx(tx, &restore, "edit")
    });
    assert!(matches!(refused, Err(DomainError::InvalidInput { .. })));
    let replacement = VersionedTextStore::new(&mut store)
        .read_text("ws", "main", "response.md")
        .unwrap()
        .unwrap();
    assert_eq!(replacement.object_id, "replacement");
    assert_eq!(replacement.text, "replacement");
}

#[test]
fn typing_kept_only_as_a_record_is_put_back_as_recorded() {
    let dir = ScratchDir::new().unwrap();
    let db = engine_db_path(&dir).unwrap();
    let mut store = EngineStore::open(&db, 1).unwrap();
    {
        let mut files = VersionedTextStore::new(&mut store);
        files
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        for (moment, text) in [("create", "start"), ("typed", "typed"), ("head", "now")] {
            files
                .write_text(&write("page", moment, text), &NoFaults)
                .unwrap();
        }
    }
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE moments SET sync_record_only=1 WHERE moment_id='typed'",
                [],
            )
            .map_err(|_| DomainError::InvalidInput { reason: "seed" })
        })
        .unwrap();
    let preimage = store.write_with(&NoFaults, |tx| {
        write_history_text_in_tx(tx, &write("page", "refused", "start"), "typed")
    });
    assert!(matches!(preimage, Err(DomainError::InvalidInput { .. })));
    let moved = store.write_with(&NoFaults, |tx| {
        tx.execute(
            "UPDATE moments SET payload_before_path='other.md' WHERE moment_id='typed'",
            [],
        )
        .map_err(|_| DomainError::InvalidInput { reason: "seed" })?;
        write_history_text_in_tx(tx, &write("page", "moved", "typed"), "typed")
    });
    assert!(matches!(
        moved,
        Err(DomainError::InvalidInput {
            reason: "history restore does not match its preimage"
        })
    ));
    store
        .write_with(&NoFaults, |tx| {
            write_history_text_in_tx(tx, &write("page", "restored", "typed"), "typed")
        })
        .unwrap();
    let page = VersionedTextStore::new(&mut store)
        .read_text("ws", "main", "response.md")
        .unwrap()
        .unwrap();
    assert_eq!(
        (page.object_id.as_str(), page.text.as_str()),
        ("page", "typed")
    );
}
