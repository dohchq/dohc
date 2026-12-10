use super::*;
use crate::{ActorHandle, CancellationToken, WorkspaceSupervisor};
use dohc_engine_domain::FileResolveTarget;
use serde_json::{Value, json};

async fn page(actor: &ActorHandle, path: &str, cursor: Option<String>) -> Value {
    actor
        .incoming_links(
            "ws".into(),
            FileResolveTarget::Path(path.into()),
            cursor,
            CancellationToken::new(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn link_queries_on_read_only_handles_do_not_publish_or_drain() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = open(&db);
    write(&mut store, "target", "target.md", "", 1);
    write(&mut store, "source", "source.md", "[[target]]", 2);
    let pending = count(&store, "link_pending");
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open_read_only(&db).unwrap().actor;
    let result = page(&actor, "target.md", None).await;
    assert_eq!(result["entries"][0]["source"], "source.md");
    assert_eq!(result["complete"], false);
    assert_eq!(
        actor
            .run(move |store, _| Ok(count(store, "link_pending")))
            .await
            .unwrap(),
        pending
    );
    let resolved = actor
        .resolve_links(
            "ws".into(),
            "source.md".into(),
            vec![("wikilink".into(), "target".into())],
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(resolved["results"][0]["path"], "target.md");
    assert_eq!(actor.link_drain_metrics().actor_batches, 0);
}

#[tokio::test]
async fn secret_floor_writes_never_become_incoming_sources() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = open(&db);
    write(&mut store, "target", "target.md", "", 1);
    write(&mut store, "public", "public.md", "[[target]]", 2);
    let input = WriteText {
        workspace_id: "ws".into(),
        version_id: "main".into(),
        object_id: "secret".into(),
        path: "secrets/.env.local".into(),
        text: "TOKEN=private [[target]]".into(),
        moment_id: "secret-write".into(),
        metadata_origin: "test".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 3,
        request_id: None,
    };
    assert!(
        VersionedTextStore::new(&mut store)
            .write_text(&input, &NoFaults)
            .is_err()
    );
    drain(&mut store);
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let result = page(&actor, "target.md", None).await;
    assert_eq!(result["entries"].as_array().unwrap().len(), 1);
    assert_eq!(result["entries"][0]["source"], "public.md");
    assert!(!result.to_string().contains("private"));
    assert!(!result.to_string().contains(".env"));
    assert_eq!(result["unchecked"], json!([]));
}
