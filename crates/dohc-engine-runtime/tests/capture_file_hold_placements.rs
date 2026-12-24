use dohc_engine_collab::{
    ContentKind, DocKey, LeaseRegistry, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
};
use dohc_engine_domain::{CaptureIngest, VersionedTextStore};
use dohc_engine_runtime::{ActorHandle, CancellationToken, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, NoFaults};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::collections::HashMap;
use std::sync::Arc;

const WS: &str = "held-placement";
const FILE: &str = "held.md";

fn captured(text: &str) -> CaptureIngest {
    CaptureIngest {
        workspace_id: WS.into(),
        version_id: "main".into(),
        path: FILE.into(),
        text: text.into(),
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 2,
        request_id: None,
        claim_foreign_head: false,
    }
}

fn seed_desktop_entity_row(scratch: &ScratchDir) -> (DocKey, String) {
    use base64::Engine;
    let rows: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../tools/rust-engine-program/nested1b-desktop-folds.json"
    ))
    .unwrap();
    let initial = rows[7]["source"].as_str().unwrap().to_owned();
    let mut store = EngineStore::open(&engine_db_path(scratch).unwrap(), 1).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    let head = VersionedTextStore::new(&mut store)
        .capture_ingest(&captured(&initial), &NoFaults)
        .unwrap()
        .snapshot;
    let key = DocKey::new(WS, "main", &head.object_id).unwrap();
    let doc = Ydoc::wire();
    let base = base64::engine::general_purpose::STANDARD
        .decode(rows[7]["desktopBase64"].as_str().unwrap())
        .unwrap();
    doc.apply(&base).unwrap();
    // The desktop keeps the file as source because its writer adds the newline.
    doc.preserve_folded_markdown_source(&initial).unwrap();
    dohc_engine_collab::record_local_update(
        &mut store,
        &mut WriterDocCache::new(),
        &key,
        &doc.encode_full_state(),
        LocalAppend {
            marker: Some(MarkerCreation {
                path: Some(FILE),
                content_kind: ContentKind::Richdoc,
                regime: Regime::LocalOnly,
            }),
            is_seed: true,
            seed_source_sha256: Some(&head.blob_sha256),
            ..Default::default()
        },
        &NoFaults,
        3,
        |_tx, _outcome, _sha| Ok(()),
    )
    .unwrap();
    std::fs::write(scratch.path().join(FILE), &initial).unwrap();
    (key, initial)
}

async fn capture_outside(
    actor: &ActorHandle,
    scratch: &ScratchDir,
    text: &str,
    now_ms: i64,
) -> Result<(), &'static str> {
    std::fs::write(scratch.path().join(FILE), text).unwrap();
    actor
        .capture_ingest(
            CaptureIngest {
                now_ms,
                ..captured(text)
            },
            LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .map(|_| ())
        .map_err(|error| error.code())
}

fn file(scratch: &ScratchDir) -> String {
    std::fs::read_to_string(scratch.path().join(FILE)).unwrap()
}

#[tokio::test]
async fn a_held_outside_edit_survives_a_dohc_edit_and_restart() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let (key, initial) = seed_desktop_entity_row(&scratch);
    let outside = format!("{initial}\n\n{}Outside edit.", "> ".repeat(121));
    let store = EngineStore::open(&db, 4).unwrap();
    let loaded = dohc_engine_collab::load_persisted(&store, &key)
        .unwrap()
        .unwrap();
    let claim = dohc_engine_collab::read_marker(&store, &key)
        .unwrap()
        .unwrap()
        .lineage_claim_id;
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 5).unwrap().actor;
    assert_eq!(
        capture_outside(&actor, &scratch, &outside, 6).await,
        Err("capture-file-held")
    );
    // Only a new capture layer is told of the file on disk.
    let known = HashMap::from([(
        FILE.into(),
        dohc_engine_storage::hex_sha256(initial.as_bytes()),
    )]);
    let compared = actor.between_writes_knowing(WS.into(), known, |_| Some(()));
    assert_eq!(compared.await.unwrap(), None);
    // Opening the note is refused, so a person can't make this edit in dohc.
    // Forced in the store, its settle is refused as stale, keeping the file.
    actor
        .ydoc_record_update(
            key.clone(),
            FILE.into(),
            ContentKind::Richdoc,
            Regime::LocalOnly,
            loaded.doc.richdoc_append_paragraph("Edited in dohc"),
            None,
            None,
            claim.clone(),
            false,
            None,
            None,
            7,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .unwrap();
    let settled = actor
        .ydoc_settle(
            scratch.path().into(),
            key.clone(),
            FILE.into(),
            ContentKind::Richdoc,
            claim,
            Some(dohc_engine_storage::hex_sha256(initial.as_bytes())),
            "dohc-edit".into(),
            Arc::new(()),
            8,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await;
    let refused = settled.err().map(|error| error.code());
    assert_eq!(refused, Some("conflict-stale-target"));
    assert_eq!(file(&scratch), outside);
    supervisor.close(&db).unwrap();
    let actor = supervisor.open(&db, 9).unwrap().actor;
    actor
        .materialize_replay_pending(scratch.path().into(), WS.into(), 10)
        .await
        .unwrap();
    assert_eq!(file(&scratch), outside);
    assert_eq!(actor.capture_file_holds(WS.into()).await.unwrap().len(), 1);
    supervisor.close(&db).unwrap();
}
