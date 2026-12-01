use super::*;
use dohc_engine_collab::ydoc::{reading_body_sequence_here, seed_for_test};
use dohc_engine_collab::{
    ContentKind, DocKey, LocalAppend, MarkerCreation, Regime, WriterDocCache, seed_client_id,
};
use dohc_engine_domain::WriteText;
use dohc_engine_storage::hex_sha256;

const TEXT: &str = "From a file.\n";

/// A note seeded under `client` and edited before its workspace synced, with
/// its log folded, and then the workspace's sync enrolment.
fn enrolled(
    client: impl Fn(&DocKey, &str) -> u32,
    schema_version: u8,
) -> (dohc_engine_testkit::ScratchDir, EngineStore) {
    let (scratch, _path, mut store) = open_store();
    reading_body_sequence_here(|| {
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    object_id: "doc".into(),
                    moment_id: "seed-moment".into(),
                    path: "doc.md".into(),
                    text: TEXT.into(),
                    metadata_origin: "sync".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        let key = DocKey::new("ws", "main", "doc").unwrap();
        let sha = hex_sha256(TEXT.as_bytes());
        let append = |store: &mut EngineStore, update: &[u8], append: LocalAppend<'_>| {
            dohc_engine_collab::record_local_update(
                store,
                &mut WriterDocCache::new(),
                &key,
                update,
                append,
                &NoFaults,
                20,
                |_, _, _| Ok(()),
            )
            .unwrap();
        };
        append(
            &mut store,
            &seed_for_test(client(&key, &sha), schema_version, TEXT),
            LocalAppend {
                marker: Some(MarkerCreation {
                    path: Some("doc.md"),
                    content_kind: ContentKind::Richdoc,
                    regime: Regime::LocalOnly,
                }),
                is_seed: true,
                seed_source_sha256: Some(&sha),
                require_empty_lineage: true,
                ..Default::default()
            },
        );
        let doc = dohc_engine_collab::load_persisted(&store, &key)
            .unwrap()
            .unwrap()
            .doc;
        let edit = doc
            .rewrite_content_to_markdown(ContentKind::Richdoc, "From a file.\n\nEdited.\n")
            .unwrap();
        append(&mut store, &edit, LocalAppend::default());
        dohc_engine_collab::maybe_compact(&mut store, &key, 0, &NoFaults, 30).unwrap();
        assert_eq!(
            store
                .read_with(|conn| conn.query_row(
                    "SELECT COUNT(*) FROM ydoc_updates WHERE seq=1",
                    [],
                    |row| row.get::<_, i64>(0)
                ))
                .unwrap(),
            0,
            "the fold removed the seed update"
        );
        adopt_join_identity(
            &mut store, "ws", "local", "epoch-1", "stream-1", 1, &NoFaults,
        )
        .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO sync_relay_push_state VALUES ('ws','local',-1)",
                    [],
                )
                .map_err(SyncError::persist)?;
                crate::enrolment::originate_unclaimed_ydoc_bases_in_tx(tx, "ws", &NoLiveLeases, 40)
            })
            .unwrap();
    });
    (scratch, store)
}

fn base_payload(store: &EngineStore) -> serde_json::Value {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT payload_json FROM replication_log WHERE op_kind='ydoc.update'",
                [],
                |row| row.get::<_, String>(0),
            )
        })
        .map(|payload| serde_json::from_str(&payload).unwrap())
        .unwrap()
}

fn enrolled_base(client: impl Fn(&DocKey, &str) -> u32, schema_version: u8) -> serde_json::Value {
    base_payload(&enrolled(client, schema_version).1)
}

fn engine_seed(schema_version: u8) -> impl Fn(&DocKey, &str) -> u32 {
    move |key, sha| {
        seed_client_id(
            key,
            ContentKind::Richdoc,
            schema_version,
            "seed-moment",
            sha,
        )
    }
}

/// As an engine before bases named their seed journaled it, and once the
/// relay has the base.
fn landed_without_seed_name(store: &mut EngineStore) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "UPDATE replication_log SET payload_json=json_remove(payload_json,'$.seedMomentId','$.seedBlobSha256')
                   WHERE op_kind='ydoc.update';
                 UPDATE ydoc_docs SET base_relay_seq=1;",
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
}

fn push(client: &RelaySyncClient<FakeRelay>, store: &mut EngineStore, now_ms: i64) {
    client
        .push_workspace(store, "ws", &NoFaults, &NoLiveLeases, now_ms, 0)
        .unwrap();
}

#[test]
fn enrolment_names_the_seed_of_a_note_seeded_and_edited_before_sync_in_both_formats() {
    for schema_version in [1, 2] {
        let base = enrolled_base(engine_seed(schema_version), schema_version);
        assert_eq!(base["isBaseState"], true);
        assert_eq!(
            base["seedMomentId"], "seed-moment",
            "format {schema_version}"
        );
        assert_eq!(base["seedBlobSha256"], hex_sha256(TEXT.as_bytes()));
    }
}

#[test]
fn enrolment_names_no_seed_for_a_base_no_file_seeded() {
    for schema_version in [1, 2] {
        let base = enrolled_base(|_, _| 7, schema_version);
        assert_eq!(base["isBaseState"], true);
        assert!(
            base.get("seedMomentId").is_none(),
            "format {schema_version}"
        );
        assert!(base.get("seedBlobSha256").is_none());
    }
}

#[test]
fn a_push_claims_the_seed_of_a_base_that_landed_naming_none_once_in_both_formats() {
    for schema_version in [1, 2] {
        let (_scratch, mut store) = enrolled(engine_seed(schema_version), schema_version);
        landed_without_seed_name(&mut store);
        assert!(base_payload(&store).get("seedMomentId").is_none());
        let lineage = base_payload(&store)["lineageClaimId"]
            .as_str()
            .unwrap()
            .to_owned();
        let client = RelaySyncClient::new(FakeRelay::default());
        push(&client, &mut store, 50);
        push(&client, &mut store, 60);
        assert_eq!(
            client.transport().seed_claims(),
            vec![SeedClaimRequest {
                workspace_id: "ws".into(),
                claims: vec![SeedClaim {
                    version_id: "main".into(),
                    object_id: "doc".into(),
                    lineage_claim_id: lineage,
                    seed_moment_id: "seed-moment".into(),
                    seed_blob_sha256: hex_sha256(TEXT.as_bytes()),
                }],
            }],
            "format {schema_version}"
        );
    }
}

#[test]
fn a_push_claims_no_seed_for_a_base_no_file_seeded_or_one_that_names_its_seed() {
    for schema_version in [1, 2] {
        let (_scratch, mut store) = enrolled(|_, _| 7, schema_version);
        landed_without_seed_name(&mut store);
        let client = RelaySyncClient::new(FakeRelay::default());
        push(&client, &mut store, 50);
        assert_eq!(client.transport().seed_claims(), vec![]);
        let (_scratch, mut store) = enrolled(engine_seed(schema_version), schema_version);
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("UPDATE ydoc_docs SET base_relay_seq=1", [])
                    .map_err(SyncError::persist)
            })
            .unwrap();
        let client = RelaySyncClient::new(FakeRelay::default());
        push(&client, &mut store, 50);
        assert_eq!(client.transport().seed_claims(), vec![]);
    }
}

#[test]
fn a_push_claims_no_seed_before_the_relay_has_the_base() {
    let (_scratch, mut store) = enrolled(engine_seed(1), 1);
    landed_without_seed_name(&mut store);
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE ydoc_docs SET base_relay_seq=NULL", [])
                .map_err(SyncError::persist)
        })
        .unwrap();
    let client = RelaySyncClient::new(FakeRelay::default());
    push(&client, &mut store, 50);
    assert_eq!(client.transport().seed_claims(), vec![]);
}
