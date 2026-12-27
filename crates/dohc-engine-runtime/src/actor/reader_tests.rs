use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use dohc_engine_collab::{ContentKind, DocKey, reader_resolver};
use dohc_engine_domain::{VersionedTextStore, WriteText};
use dohc_engine_reader::Reader;
use dohc_engine_storage::NoFaults;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "the Rust gate's reader phase runs it with DOHC_ENGINE_READER_CONFIG"]
async fn first_owner_append_commits_after_proof() {
    let data: serde_json::Value = serde_json::from_str(include_str!(
        "../../../dohc-engine-collab/tests/reader-resolver.json"
    ))
    .unwrap();
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&db, 1).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("w", "main", 1, &NoFaults)
        .unwrap();
    VersionedTextStore::new(&mut store)
        .write_text(
            &WriteText {
                workspace_id: "w".into(),
                version_id: "main".into(),
                object_id: "fixture".into(),
                path: "note.md".into(),
                text: data["source"].as_str().unwrap().into(),
                moment_id: "source".into(),
                metadata_origin: "test".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    store.write_with(&NoFaults, |tx| tx.execute_batch(
        "INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES('w','origin','epoch','stream',1);
         INSERT INTO sync_relay_push_state(workspace_id,origin_id,pushed_seq) VALUES('w','origin',0);"
    ).map_err(dohc_engine_storage::StorageError::persist_public)).unwrap();
    drop(store);
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 3).unwrap().actor;
    let reader = Arc::new(Reader::new(Some(
        serde_json::from_str(&std::env::var("DOHC_ENGINE_READER_CONFIG").unwrap()).unwrap(),
    )));
    actor
        .configure_reader_resolver(Arc::new(reader_resolver::ReaderResolver::new(
            reader.clone(),
        )))
        .await
        .unwrap();
    let result = actor
        .ydoc_record_update(
            DocKey::new("w", "main", "fixture").unwrap(),
            "note.md".into(),
            ContentKind::Richdoc,
            dohc_engine_collab::Regime::Replicated,
            STANDARD
                .decode(data["checkpoint"].as_str().unwrap())
                .unwrap(),
            None,
            None,
            None,
            true,
            Some(dohc_engine_collab::owner_base_source::OwnerSeedSource {
                require_exact: false,
                moment_id: "source".into(),
                blob_sha256: dohc_engine_storage::hex_sha256(
                    data["source"].as_str().unwrap().as_bytes(),
                ),
            }),
            None,
            4,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(reader.dispatch_count(), 1);
    assert_eq!(
        actor
            .run(|store, _| Ok(store.table_row_count("ydoc_docs")?))
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        actor
            .run(|store, _| Ok(store.table_row_count("ydoc_owner_base_sources")?))
            .await
            .unwrap(),
        1
    );
    supervisor.close(&db).unwrap();
}

pub(super) fn fake_reader(scratch: &ScratchDir, mode: &str) -> dohc_engine_reader::Config {
    dohc_engine_reader::test_support::fake_reader(scratch.path(), mode)
}
