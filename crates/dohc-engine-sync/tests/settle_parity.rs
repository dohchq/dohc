use base64::{Engine as _, engine::general_purpose::STANDARD};
use dohc_engine_collab::{ContentKind, DocKey, Ydoc};
use dohc_engine_sync::{UpdateProjectionError, project_ydoc_updates, project_ydoc_with_store};
use rusqlite::Connection;
use serde::Deserialize;
use std::path::PathBuf;
#[derive(Deserialize)]
struct Vector {
    name: String,
    updates: Vec<String>,
    markdown: String,
}
fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/settle-parity")
        .join(name)
}
fn decode(vector: &Vector) -> Vec<Vec<u8>> {
    vector
        .updates
        .iter()
        .map(|u| STANDARD.decode(u).unwrap())
        .collect()
}
fn store() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE snapshots (workspace_id TEXT, version_id TEXT, object_id TEXT, content_kind TEXT, blob_sha256 TEXT); CREATE TABLE blobs (sha256 TEXT, text TEXT);").unwrap();
    db
}
fn key() -> DocKey {
    DocKey::new("workspace", "main", "object").unwrap()
}
fn assert_owner_parity(updates: &[Vec<u8>], label: &str) -> String {
    let doc = Ydoc::wire();
    for update in updates {
        doc.apply(update).unwrap();
    }
    let owner = project_ydoc_with_store(&store(), &key(), &doc, ContentKind::Richdoc).unwrap();
    let relay = project_ydoc_updates(updates.iter().map(Vec::as_slice), ContentKind::Richdoc)
        .unwrap_or_else(|error| panic!("{label}: {error:?}"));
    assert_eq!(relay, owner);
    relay.content
}
#[test]
fn every_retained_vector_matches_current_owner_settlement_without_a_snapshot() {
    for file in ["yjs.json", "yrs.json"] {
        let vectors: Vec<Vector> =
            serde_json::from_slice(&std::fs::read(fixture(file)).unwrap()).unwrap();
        for vector in &vectors {
            let current = assert_owner_parity(&decode(vector), &format!("{file}: {}", vector.name));
            assert_eq!(current, vector.markdown, "{} {}", file, vector.name);
        }
    }
}
#[test]
fn forged_source_is_never_projected() {
    let vectors: Vec<Vector> =
        serde_json::from_slice(&std::fs::read(fixture("yjs.json")).unwrap()).unwrap();
    for vector in vectors
        .iter()
        .filter(|v| v.name == "source-forged-active" || v.name == "source-forged-stale")
    {
        let content = assert_owner_parity(&decode(vector), &vector.name);
        assert!(!content.contains("Foreign"));
    }
}
#[test]
fn reader_output_waits_for_an_authoritative_snapshot() {
    let data: serde_json::Value = serde_json::from_str(include_str!(
        "../../dohc-engine-collab/tests/reader-resolver.json"
    ))
    .unwrap();
    let checkpoint = STANDARD
        .decode(data["checkpoint"].as_str().unwrap())
        .unwrap();
    assert!(matches!(
        project_ydoc_updates([checkpoint.as_slice()], ContentKind::Richdoc),
        Err(UpdateProjectionError::Invalid(
            "Markdown reader output requires an authoritative snapshot"
        ))
    ));
}
#[test]
fn incomplete_malformed_and_scene_input_is_refused() {
    for (kind, updates) in [
        (ContentKind::Richdoc, vec![]),
        (ContentKind::Richdoc, vec![vec![255]]),
        (ContentKind::Scene, vec![vec![0, 0]]),
    ] {
        assert!(matches!(
            project_ydoc_updates(updates.iter().map(Vec::as_slice), kind),
            Err(UpdateProjectionError::Invalid(_))
        ));
    }
    let base = Ydoc::wire();
    base.richdoc_append_paragraph("base");
    let delta = base.richdoc_append_paragraph("later");
    assert!(matches!(
        project_ydoc_updates([delta.as_slice()], ContentKind::Richdoc),
        Err(UpdateProjectionError::Invalid(_))
    ));
}
