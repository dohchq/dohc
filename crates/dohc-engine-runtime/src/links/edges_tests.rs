use super::*;
use crate::{CancellationToken, WorkspaceSupervisor};
use serde_json::{Value, json};

async fn edges(actor: &crate::ActorHandle, cursor: Option<String>) -> Value {
    actor
        .link_edges("ws".into(), cursor, CancellationToken::new())
        .await
        .unwrap()
}
fn bounded(page: &Value) {
    let records: usize = ["files", "entries", "unchecked"]
        .iter()
        .map(|name| page[name].as_array().unwrap().len())
        .sum();
    assert!(records <= 100, "{records}");
    assert!(page.to_string().len() <= 64 * 1024);
}

#[tokio::test]
async fn edges_never_parse_pending_heads_and_refresh_only_after_certification() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = open(&db);
    write(&mut store, "target", "target.md", "", 1);
    write(&mut store, "source", "a.md", "[[target]]", 2);
    drain(&mut store);
    write(&mut store, "source", "a.md", "[[target]] changed", 3);
    write_deferred(&mut store, "new", "new.md", "[[target]]", 4);
    drop(store);
    // Hold link updates before the actor's first idle slot, which otherwise starts the drain.
    let mut hold = None;
    let mut workspace = crate::actor::test_support::spawn_prequeued_actor(&db, |handle| {
        hold = Some(handle.hold_link_drain());
    });
    let actor = workspace.handle();
    let pending = actor
        .run(|s, _| Ok(count(s, "link_pending")))
        .await
        .unwrap();
    let page = edges(&actor, None).await;
    bounded(&page);
    assert_eq!(actor.link_drain_metrics().worker_starts, 0);
    assert_eq!(page["entries"], json!([]));
    assert_eq!(page["unchecked"], json!(["a.md", "new.md"]));
    assert_eq!(page["complete"], false);
    assert_eq!(page["indexBuilding"], true);
    assert_eq!(
        actor
            .run(|s, _| Ok(count(s, "link_pending")))
            .await
            .unwrap(),
        pending
    );
    actor
        .run(|s, _| {
            drain(s);
            Ok(())
        })
        .await
        .unwrap();
    let fresh = edges(&actor, None).await;
    assert_eq!(fresh["entries"].as_array().unwrap().len(), 2);
    assert_eq!(fresh["complete"], true);
    assert_eq!(fresh["indexBuilding"], false);
    workspace.close().unwrap();
    drop(hold);
}

#[tokio::test]
async fn occurrence_work_and_bytes_are_bounded_and_partial_source_changes_reject_the_cursor() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = open(&db);
    write(
        &mut store,
        "source",
        "a.md",
        &format!("{} [[target]]", "[[absent]] ".repeat(600)),
        1,
    );
    write(&mut store, "target", "target.md", "", 2);
    drain(&mut store);
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let _hold = actor.hold_link_drain();
    let first = edges(&actor, None).await;
    bounded(&first);
    assert_eq!(first["entries"], json!([]));
    assert_eq!(first["files"].as_array().unwrap().len(), 1);
    let cursor = first["nextCursor"].as_str().unwrap().to_owned();
    let next = edges(&actor, Some(cursor.clone())).await;
    bounded(&next);
    assert_eq!(next["entries"][0]["ordinal"], 600);
    assert!(
        !next["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == "a.md")
    );
    assert!(
        actor
            .link_edges(
                "other".into(),
                Some(cursor.clone()),
                CancellationToken::new()
            )
            .await
            .is_err()
    );
    let mut tampered = cursor.clone().into_bytes();
    tampered[10] = if tampered[10] == b'A' { b'B' } else { b'A' };
    assert!(
        actor
            .link_edges(
                "ws".into(),
                Some(String::from_utf8(tampered).unwrap()),
                CancellationToken::new()
            )
            .await
            .is_err()
    );
    actor
        .run(|s, _| {
            write(s, "source", "a.md", "[[target]]", 3);
            Ok(())
        })
        .await
        .unwrap();
    assert!(matches!(
        actor
            .link_edges("ws".into(), Some(cursor), CancellationToken::new())
            .await,
        Err(crate::RuntimeError::LinksEdgesSourceChanged)
    ));
}

#[tokio::test]
async fn edges_exclude_self_ambiguous_and_unresolved_literals() {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = open(&db);
    write(
        &mut store,
        "source",
        "source.md",
        "[[source]] [self](source.md) [[shared]] [[absent]] [missing](missing.md) [[target]]",
        1,
    );
    write(&mut store, "a", "a/shared.md", "", 2);
    write(&mut store, "b", "b/shared.md", "", 3);
    write(&mut store, "target", "target.md", "", 4);
    drain(&mut store);
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let _hold = actor.hold_link_drain();
    let page = edges(&actor, None).await;
    bounded(&page);
    assert_eq!(
        page["entries"],
        json!([{"source":"source.md","target":"target.md","kind":"wikilink","ordinal":5}])
    );
    assert_eq!(page["nextCursor"], Value::Null);
}
