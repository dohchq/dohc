use crate::common;

use common::*;
use dohc_engine_collab::{
    author_coverage, maybe_compact, record_local_update, CollabError, ContentKind, LocalAppend,
    MarkerCreation, Regime, WriterDocCache, Ydoc,
};
use dohc_engine_domain::{ChangeActorKind, ChangeAttribution};
use dohc_engine_storage::{NoFaults, TxnOutcome};

fn author(scope: &str) -> ChangeAttribution {
    ChangeAttribution {
        actor_kind: ChangeActorKind::Agent,
        on_behalf_of: Some(scope.into()),
        depth: 0,
        run: None,
        agent_run_id: None,
    }
}

fn covered_count(
    store: &dohc_engine_storage::EngineStore,
    key: &dohc_engine_collab::DocKey,
) -> usize {
    store
        .read_with(|conn| author_coverage::reserved_in(conn, key))
        .expect("covered identities")
        .len()
}

#[test]
fn compensated_settlement_does_not_inherit_relay_confirmation() {
    let mut ts = fresh_store("compensated-confirmation");
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1);
    let doc = Ydoc::wire();
    record_human(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &doc.plaintext_insert(0, "edit"),
        "recipient",
    )
    .unwrap();
    let moment_id = "moment-ydoc-reserved";
    let confirmed = serde_json::json!([{"kind":"human","humanId":"recipient","humanName":"Recipient","relayConfirmed":true}]);
    ts.store.write_with(&NoFaults, |tx| {
        tx.execute("INSERT OR IGNORE INTO versions(workspace_id,version_id,kind,name,created_at_ms) VALUES (?1,?2,'main','main',1)", rusqlite::params![key.workspace_id, key.version_id])
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
        let sha = dohc_engine_storage::put_binary_blob(tx, b"edit")?;
        tx.execute("INSERT INTO moments(workspace_id,moment_order,moment_id,version_id,object_id,path,recorded_at_ms,operation,after_content_kind,after_binary_sha256,before_present,metadata_origin,author_json) VALUES (?1,1,?2,?3,?4,'authors.txt',3,'write','binary',?5,0,'ydoc',?6)", rusqlite::params![key.workspace_id, moment_id, key.version_id, key.object_id, sha, confirmed.to_string()])
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
        author_coverage::reserve_for_test_in(tx, &key)?;
        tx.execute("UPDATE ydoc_docs SET settle_seq=1 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3", rusqlite::params![key.workspace_id, key.version_id, key.object_id])
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
        Ok::<_, CollabError>(())
    }).unwrap();
    ts.store
        .write_with(&NoFaults, |tx| {
            author_coverage::compensate_in(tx, &key, Some(moment_id), 4)
        })
        .unwrap();
    let pending: String = ts
        .store
        .read_with(|conn| conn.query_row("SELECT pending_authors_json FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3", rusqlite::params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0)))
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&pending).unwrap(),
        serde_json::json!([{"kind":"human","humanId":"recipient","humanName":"Recipient"}])
    );
    let interval = ts
        .store
        .read_with(|conn| author_coverage::interval_in(conn, &key, i64::MAX))
        .unwrap();
    let entries: Vec<serde_json::Value> = serde_json::from_str(&interval.json()).unwrap();
    assert!(entries
        .iter()
        .all(|author| author.get("relayConfirmed").is_none()));
    let retained: String = ts
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT author_json FROM moments WHERE moment_id=?1",
                [moment_id],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&retained).unwrap(),
        confirmed
    );
}

fn record(
    store: &mut dohc_engine_storage::EngineStore,
    cache: &mut WriterDocCache,
    key: &dohc_engine_collab::DocKey,
    update: &[u8],
    id: &str,
    scope: &str,
) -> Result<TxnOutcome<dohc_engine_collab::AppendOutcome>, CollabError> {
    record_local_update(
        store,
        cache,
        key,
        update,
        LocalAppend {
            marker: Some(MarkerCreation {
                path: Some("authors.txt"),
                content_kind: ContentKind::Plaintext,
                regime: Regime::LocalOnly,
            }),
            actor_origin_id: Some(id),
            attribution: Some(&author(scope)),
            ..LocalAppend::default()
        },
        &NoFaults,
        1,
        |_, _, _| Ok(()),
    )
}

fn record_human(
    store: &mut dohc_engine_storage::EngineStore,
    cache: &mut WriterDocCache,
    key: &dohc_engine_collab::DocKey,
    update: &[u8],
    person: &str,
) -> Result<TxnOutcome<dohc_engine_collab::AppendOutcome>, CollabError> {
    let attribution = ChangeAttribution {
        actor_kind: ChangeActorKind::Human,
        on_behalf_of: Some(person.into()),
        depth: 0,
        run: None,
        agent_run_id: None,
    };
    record_local_update(
        store,
        cache,
        key,
        update,
        LocalAppend {
            marker: Some(MarkerCreation {
                path: Some("authors.txt"),
                content_kind: ContentKind::Plaintext,
                regime: Regime::LocalOnly,
            }),
            actor_origin_id: Some(person),
            attribution: Some(&attribution),
            ..LocalAppend::default()
        },
        &NoFaults,
        2,
        |_, _, _| Ok(()),
    )
}

#[test]
fn compacted_human_coverage_enforces_capacity_without_refusing_known_authors_or_retries() {
    let mut ts = fresh_store("human-author-capacity");
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1);
    dohc_engine_collab::ensure_marker(
        &mut ts.store,
        &key,
        ContentKind::Plaintext,
        Regime::LocalOnly,
        &NoFaults,
        1,
    )
    .expect("marker");
    let folded: Vec<_> = (0..author_coverage::MAX_INTERVAL_AUTHORS)
        .map(|index| {
            let person = format!("person-{index}");
            serde_json::json!({"kind":"human","humanId":person,"onBehalfOf":person})
        })
        .collect();
    let json = serde_json::to_string(&folded).unwrap();
    ts.store.write_with(&NoFaults, |tx| {
        tx.execute("UPDATE ydoc_docs SET pending_authors_json=?4 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            rusqlite::params![key.workspace_id,key.version_id,key.object_id,json]).map_err(dohc_engine_storage::StorageError::persist_public)?;
        Ok::<_, CollabError>(())
    }).expect("coverage retained by compaction");
    let doc = Ydoc::wire();
    let first = doc.plaintext_insert(0, "x");
    let admitted = record_human(&mut ts.store, &mut ts.cache, &key, &first, "person-0")
        .expect("known person enters");
    assert!(matches!(admitted, TxnOutcome::Committed(outcome) if outcome.settlement_requested));
    let before = dohc_engine_collab::read_marker(&ts.store, &key)
        .unwrap()
        .unwrap();
    let refused = record_human(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &doc.plaintext_insert(1, "y"),
        "new-person",
    );
    assert!(matches!(refused, Err(CollabError::AuthorCapacity)));
    assert_eq!(
        dohc_engine_collab::read_marker(&ts.store, &key)
            .unwrap()
            .unwrap()
            .head_update_seq,
        before.head_update_seq
    );
    let duplicate = record_human(&mut ts.store, &mut ts.cache, &key, &first, "another-person")
        .expect("retry at capacity");
    assert!(matches!(duplicate, TxnOutcome::Committed(outcome) if outcome.deduped));
    let peer = dohc_engine_collab::load_persisted(&ts.store, &key)
        .unwrap()
        .unwrap()
        .doc;
    assert_eq!(
        peer.plaintext_string(),
        "x",
        "the refused update did not reach the document"
    );
    record_human(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &peer.plaintext_insert(1, "z"),
        "person-0",
    )
    .expect("known person still enters");
    maybe_compact(&mut ts.store, &key, 0, &NoFaults, 3).expect("fold at capacity");
    assert_eq!(
        covered_count(&ts.store, &key),
        author_coverage::MAX_INTERVAL_AUTHORS
    );
}

#[test]
fn control_character_author_fields_are_refused_before_admission() {
    let mut ts = fresh_store("author-control-refusal");
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1);
    let doc = Ydoc::wire();
    for (id, scope) in [
        ("agent\n", "person"),
        ("agent\u{0085}", "person"),
        ("agent", "person\u{0085}"),
    ] {
        assert!(matches!(
            record(
                &mut ts.store,
                &mut ts.cache,
                &key,
                &doc.plaintext_insert(0, "x"),
                id,
                scope
            ),
            Err(CollabError::InvalidIdentifier { .. })
        ));
    }
    assert!(dohc_engine_collab::read_marker(&ts.store, &key)
        .expect("marker query")
        .is_none());
}
