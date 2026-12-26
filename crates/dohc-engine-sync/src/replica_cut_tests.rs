use super::*;
use dohc_engine_storage::{NoFaults, StorageError};
use dohc_engine_testkit::ScratchDir;

fn fixture(count: usize) -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().unwrap();
    let mut store =
        EngineStore::open_passive(&scratch.path().join("replica.db"), 0, None, None).unwrap();
    store.write_with(&NoFaults, |tx| {
        tx.execute_batch("INSERT INTO versioned_workspaces VALUES('ws','main'); INSERT INTO versions(workspace_id,version_id,kind,name,created_at_ms) VALUES('ws','main','main','Main',0);").map_err(StorageError::persist_public)?;
        let sha = hex_sha256(b"");
        tx.execute("INSERT INTO blobs VALUES(?1,0,'')", [&sha]).map_err(StorageError::persist_public)?;
        for i in 0..count {
            let object = format!("o{i:06}"); let path = format!("docs/{i:06}.md");
            tx.execute("INSERT INTO file_objects VALUES('ws',?1,0)", [&object]).map_err(StorageError::persist_public)?;
            tx.execute("INSERT INTO path_aliases VALUES('ws','main',?1,?2)", params![path,object]).map_err(StorageError::persist_public)?;
            tx.execute("INSERT INTO snapshots(workspace_id,version_id,object_id,path,blob_sha256,updated_at_ms,latest_moment_id,metadata_origin) VALUES('ws','main',?1,?2,?3,0,'m','test')",params![object,path,sha]).map_err(StorageError::persist_public)?;
        }
        dohc_engine_storage::replica::advance_frontiers(tx,"ws",1,0)
    }).unwrap();
    (scratch, store)
}
fn request() -> CurrentViewRequest {
    serde_json::from_value(
        serde_json::json!({"selectors":[{"versionId":"main","paths":[]}],"incarnation":"one"}),
    )
    .unwrap()
}
fn position(view: &ReplicaCurrentView) -> CurrentViewPosition {
    CurrentViewPosition {
        revision: view.revision,
        log_cursor: view.log_cursor,
        journal_cursor: view.journal_cursor,
    }
}
fn edit(store: &mut EngineStore, cursor: i64) {
    store
        .write_with(&NoFaults, |tx| {
            let text = cursor.to_string();
            let sha = hex_sha256(text.as_bytes());
            tx.execute(
                "INSERT INTO blobs VALUES(?1,?2,?3)",
                params![sha, text.len() as i64, text],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "UPDATE snapshots SET blob_sha256=?1 WHERE object_id='o000000'",
                [sha],
            )
            .map_err(StorageError::persist_public)?;
            dohc_engine_storage::replica::advance_frontiers(tx, "ws", cursor, 0)
        })
        .unwrap();
}
fn complete(
    store: &EngineStore,
    request: &mut CurrentViewRequest,
    cache: &mut CurrentViewCache,
) -> ReplicaCurrentView {
    let mut page = collect_current_view_cached(store, "ws", request, cache).unwrap();
    while let Some(cursor) = page.next_cursor.clone() {
        request.position = Some(position(&page));
        request.cursor = Some(cursor);
        let next = collect_current_view_cached(store, "ws", request, cache).unwrap();
        assert!(!next.moved);
        page.files.extend(next.files);
        page.removed.extend(next.removed);
        page.next_cursor = next.next_cursor;
    }
    request.position = None;
    request.cursor = None;
    page
}
#[test]
fn replica_delta_pagination_rejects_movement_and_tracks_removals() {
    let (_scratch, mut store) = fixture(16_002);
    let mut cache = CurrentViewCache::default();
    let mut request = request();
    let first = collect_current_view_cached(&store, "ws", &request, &mut cache).unwrap();
    assert!(first.next_cursor.is_some());
    request.position = Some(position(&first));
    request.cursor = first.next_cursor;
    edit(&mut store, 2);
    let moved = collect_current_view_cached(&store, "ws", &request, &mut cache).unwrap();
    assert!(moved.moved);
    assert!(moved.files.is_empty());
    request.position = None;
    request.cursor = None;
    let full = complete(&store, &mut request, &mut cache);
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM path_aliases WHERE object_id='o000000'", [])
                .map_err(StorageError::persist_public)?;
            dohc_engine_storage::replica::advance_frontiers(tx, "ws", 3, 0)
        })
        .unwrap();
    request.since = Some(position(&full));
    let removed = complete(&store, &mut request, &mut cache);
    assert!(removed.delta);
    assert_eq!(removed.removed.len(), 1);
    assert!(removed.files.is_empty());
    request.since = Some(position(&removed));
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM path_aliases", [])
                .map_err(StorageError::persist_public)?;
            dohc_engine_storage::replica::advance_frontiers(tx, "ws", 4, 0)
        })
        .unwrap();
    let removed = complete(&store, &mut request, &mut cache);
    assert_eq!(removed.removed.len(), 16_001);
    assert!(cache.manifest.is_empty());
}

#[test]
fn a_lost_final_delta_page_requires_a_restart() {
    retry_final_delta_page(false);
}

#[test]
fn a_failed_final_delta_page_can_be_retried() {
    retry_final_delta_page(true);
}

fn retry_final_delta_page(fail_once: bool) {
    let (_scratch, mut store) = fixture(16_001);
    let mut cache = CurrentViewCache::default();
    let mut request = request();
    let baseline = complete(&store, &mut request, &mut cache);
    request.since = Some(position(&baseline));

    let sha = hex_sha256(b"changed");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO blobs VALUES(?1,7,'changed')", [&sha])
                .map_err(StorageError::persist_public)?;
            tx.execute("UPDATE snapshots SET blob_sha256=?1", [&sha])
                .map_err(StorageError::persist_public)?;
            dohc_engine_storage::replica::advance_frontiers(tx, "ws", 2, 0)
        })
        .unwrap();

    let first = collect_current_view_cached(&store, "ws", &request, &mut cache).unwrap();
    assert!(first.delta && !first.moved);
    request.position = Some(position(&first));
    request.cursor = Some(first.next_cursor.expect("multi-page delta"));
    if fail_once {
        store
            .read_with(|conn| {
                conn.execute_batch(
                    "CREATE TEMP TRIGGER fail_final_page BEFORE DELETE ON replica_cut_collecting
             BEGIN SELECT RAISE(ABORT, 'test finalization failed'); END;",
                )
            })
            .unwrap();
        assert!(collect_current_view_cached(&store, "ws", &request, &mut cache).is_err());
        store
            .read_with(|conn| conn.execute_batch("DROP TRIGGER fail_final_page"))
            .unwrap();
    }
    let last = collect_current_view_cached(&store, "ws", &request, &mut cache).unwrap();
    assert!(last.delta && !last.moved && last.next_cursor.is_none());
    assert!(!last.files.is_empty());
    assert_eq!(first.files.len() + last.files.len(), 16_001);

    // The caller lost that reply and still has the previous cursor.
    let retry = collect_current_view_cached(&store, "ws", &request, &mut cache).unwrap();
    assert!(
        retry.moved,
        "a consumed cursor returned {} files as a complete delta",
        retry.files.len()
    );

    request.position = None;
    request.cursor = None;
    let recovered = complete(&store, &mut request, &mut cache);
    assert!(!recovered.delta && !recovered.moved);
    assert_eq!(recovered.files.len(), 16_001);
    assert!(recovered.files.iter().all(|file| file.sha256 == sha));
    request.since = Some(position(&recovered));
    let unchanged = complete(&store, &mut request, &mut cache);
    assert!(unchanged.delta && unchanged.files.is_empty());
}
