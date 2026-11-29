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
fn enrolled_base(client: impl Fn(&DocKey, &str) -> u32, schema_version: u8) -> serde_json::Value {
    let (_scratch, _path, mut store) = open_store();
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
                    metadata_origin: "capture".into(),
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
    })
}

#[test]
fn enrolment_names_the_seed_of_a_note_seeded_and_edited_before_sync_in_both_formats() {
    for schema_version in [1, 2] {
        let base = enrolled_base(
            |key, sha| {
                seed_client_id(
                    key,
                    ContentKind::Richdoc,
                    schema_version,
                    "seed-moment",
                    sha,
                )
            },
            schema_version,
        );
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
