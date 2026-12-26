use super::*;

#[test]
fn a_later_fork_group_keeps_one_head_at_a_locally_written_path() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let first = version_create_with_shipped_snapshots("peer", "draft", Vec::new());
    assert!(matches!(
        apply_version_envelope(&mut engine, &first, &NoFaults)
            .unwrap()
            .primary,
        ApplyDisposition::Applied(_)
    ));
    VersionedTextStore::new(&mut engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".into(),
                version_id: "draft".into(),
                object_id: "local".into(),
                path: "pending.md".into(),
                text: "my edit".into(),
                moment_id: "local-edit".into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                request_id: None,
                author_json: None,
                now_ms: 1_600,
            },
            &NoFaults,
        )
        .unwrap();
    let mut later = version_create_with_shipped_snapshots(
        "peer",
        "draft",
        vec![shipped_text_snapshot(
            "remote",
            "pending.md",
            &dohc_engine_storage::hex_sha256(b"my edit"),
        )],
    );
    later.origin_seq = 1;
    assert!(matches!(
        apply_version_envelope(&mut engine, &later, &NoFaults)
            .unwrap()
            .primary,
        ApplyDisposition::Applied(_)
    ));
    for (table, expected) in [
        ("fork_base_snapshots", "remote"),
        ("path_aliases", "local"),
        ("snapshots", "local"),
    ] {
        let objects = engine.read_with(|conn| {
            conn.prepare(&format!("SELECT object_id FROM {table} WHERE workspace_id='ws' AND version_id='draft' AND path='pending.md'"))?
                .query_map([], |row| row.get(0))?.collect::<rusqlite::Result<Vec<String>>>()
        }).unwrap();
        assert_eq!(objects, [expected], "{table}");
    }
}

#[test]
fn version_create_router_materializes_shipped_fork_snapshots_and_replays_idempotently() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");

    let local_sha = dohc_engine_storage::hex_sha256(b"local source state");
    let shipped_text_sha = dohc_engine_storage::hex_sha256(b"origin fork state");
    let shipped_binary = b"\0origin-binary-fork-state";
    let shipped_binary_sha = engine
        .put_binary_blob(shipped_binary)
        .expect("shipped binary blob");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![local_sha, 18_i64, "local source state"],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![shipped_text_sha, 17_i64, "origin fork state"],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws','local-object',1)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO snapshots \
                 (workspace_id,version_id,object_id,path,blob_sha256,updated_at_ms,latest_moment_id,metadata_origin,content_kind,binary_sha256) \
                 VALUES ('ws','main','local-object','local.md',?1,1,'local-moment','api','text',NULL)",
                [&local_sha],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
                 VALUES ('ws','main','local.md','local-object')",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed fork state");

    let operation = envelope(
        "version-peer",
        0,
        "version.create",
        json!({
            "versionId": "feature",
            "name": "Feature",
            "kind": "named",
            "forkVersionId": "main",
            "forkMomentId": "origin-fork-moment",
            "createdAtMs": 1_500,
            "forkSnapshots": [
                {
                    "objectId": "origin-text-object",
                    "objectCreatedAtMs": 1_100,
                    "path": "origin.md",
                    "blobSha256": shipped_text_sha,
                    "byteLength": 17,
                    "updatedAtMs": 1_200,
                    "latestMomentId": "origin-text-moment",
                    "metadata": {"origin": "sync", "summary": "origin"}
                },
                {
                    "objectId": "origin-binary-object",
                    "objectCreatedAtMs": 1_101,
                    "path": "asset.bin",
                    "contentKind": "binary",
                    "blobSha256": shipped_binary_sha,
                    "byteLength": shipped_binary.len(),
                    "updatedAtMs": 1_201,
                    "latestMomentId": "origin-binary-moment",
                    "metadata": {"origin": "sync", "correlationId": "fork"}
                }
            ]
        }),
    );

    assert!(matches!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &operation,
            &NoFaults,
            &NoLiveLeases
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(RoutedApply { conflict: None, .. }),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    type CopiedSnapshot = (
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
    );
    let copied: Vec<CopiedSnapshot> = engine
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT s.path,s.object_id,s.content_kind,s.blob_sha256,s.binary_sha256, \
                        s.metadata_origin,s.metadata_summary,s.metadata_correlation_id \
                 FROM snapshots s WHERE s.workspace_id='ws' AND s.version_id='feature' \
                 ORDER BY s.path",
            )?;
            stmt.query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()
        })
        .expect("copied snapshots");
    assert_eq!(
        copied,
        vec![
            (
                "asset.bin".into(),
                "origin-binary-object".into(),
                "binary".into(),
                None,
                Some(shipped_binary_sha),
                "sync".into(),
                None,
                Some("fork".into()),
            ),
            (
                "origin.md".into(),
                "origin-text-object".into(),
                "text".into(),
                Some(shipped_text_sha),
                None,
                "sync".into(),
                Some("origin".into()),
                None,
            )
        ]
    );
    let fork_base_metadata: Vec<(String, String, Option<String>, Option<String>)> = engine
        .read_with(|conn| {
            conn.prepare(
                "SELECT path,metadata_origin,metadata_summary,metadata_correlation_id \
                 FROM fork_base_snapshots \
                 WHERE workspace_id='ws' AND version_id='feature' ORDER BY path",
            )?
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect()
        })
        .expect("shipped fork-base metadata");
    assert_eq!(
        fork_base_metadata,
        vec![
            ("asset.bin".into(), "sync".into(), None, Some("fork".into())),
            (
                "origin.md".into(),
                "sync".into(),
                Some("origin".into()),
                None
            ),
        ],
        "the dynamic shipped-snapshot insert runs for both destination tables; dropping either optional metadata binding changes these rows.",
    );
    let counts: (i64, i64, i64) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM snapshots WHERE workspace_id='ws' AND version_id='feature'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM path_aliases WHERE workspace_id='ws' AND version_id='feature'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM fork_base_snapshots WHERE workspace_id='ws' AND version_id='feature'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("fork row counts");
    assert_eq!(counts, (2, 2, 2));
    assert!(matches!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &operation,
            &NoFaults,
            &NoLiveLeases
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Skipped,
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let replay_counts: (i64, i64, i64) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM snapshots \
                     WHERE workspace_id='ws' AND version_id='feature'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM path_aliases \
                     WHERE workspace_id='ws' AND version_id='feature'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM fork_base_snapshots \
                     WHERE workspace_id='ws' AND version_id='feature'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("replayed fork row counts");
    assert_eq!(replay_counts, (2, 2, 2));
}

#[test]
fn version_create_shipped_snapshot_rejects_unsafe_and_secret_paths() {
    for (index, path) in ["../escape.md", "config/.env"].into_iter().enumerate() {
        let (_scratch, _path, mut engine) = open_store();
        seed_replication_version(&mut engine, "main", "main");
        let sha = dohc_engine_storage::hex_sha256(b"content");
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,7,'content')",
                    [&sha],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("seed blob");
        let origin = format!("unsafe-path-peer-{index}");
        let version_id = format!("unsafe-path-version-{index}");
        let operation = version_create_with_shipped_snapshots(
            &origin,
            &version_id,
            vec![shipped_text_snapshot("unsafe-object", path, &sha)],
        );

        assert!(matches!(
            apply_replication_envelope(&mut engine,&mut dohc_engine_collab::WriterDocCache::new(), &operation, &NoFaults, &NoLiveLeases),
            Ok(ApplyOutcome { primary: ApplyDisposition::Refused(ReplicationRefusal {
                reason: RefusalReason::InvalidInput {
                    ref reason
                },
                ..
            }), refusals: ref outcome_refusals, sharing_declined: ref outcome_sharing_declined, }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() && (reason == "version.create shipped snapshot path must be tracked")
        ));
        assert_eq!(
            read_replication_acked_seq(&engine, "ws", &origin).expect("ack"),
            0,
            "{path}"
        );
    }
}

/// A `version.create` shipping a TEXT fork snapshot at a secret-classified path
/// is a disclosure op: `blobs`/`snapshots`/`path_aliases` are the ordinary
/// plaintext surface, and `read_text` deliberately admits secret paths so an
/// absence check answers honestly — so a persisted `.env` alias hands the
/// plaintext straight back through the normal read surface. Asserting the error
/// is not enough; this asserts the plaintext is not readable afterwards.
#[test]
fn version_create_secret_fork_snapshot_never_becomes_readable_plaintext() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    let plaintext = "AWS_SECRET_ACCESS_KEY=hunter2";
    let sha = dohc_engine_storage::hex_sha256(plaintext.as_bytes());
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha, plaintext.len() as i64, plaintext],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed secret plaintext blob");

    let disclosure = version_create_with_shipped_snapshots(
        "secret-snapshot-peer",
        "feature",
        vec![shipped_text_snapshot("secret-object", "app/.env", &sha)],
    );
    let refusal = apply_replication_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &disclosure,
        &NoFaults,
        &NoLiveLeases,
    );

    // Create `feature` honestly. If the disclosure op had persisted anything,
    // this becomes a no-op over the already-created version and the secret
    // alias below is live.
    let honest = envelope(
        "honest-version-peer",
        0,
        "version.create",
        json!({
            "versionId": "feature",
            "name": "Feature",
            "kind": "named",
            "forkVersionId": "main",
            "createdAtMs": 1_500,
            "forkSnapshots": []
        }),
    );
    assert!(matches!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &honest,
            &NoFaults,
            &NoLiveLeases
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(RoutedApply { conflict: None, .. }),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));

    assert_eq!(
        VersionedTextStore::new(&mut engine)
            .read_text("ws", "feature", "app/.env")
            .expect("secret path read is answerable"),
        None,
        "a replicated fork snapshot must never make secret plaintext readable"
    );
    let alias_rows: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM path_aliases WHERE path='app/.env') \
                 + (SELECT COUNT(*) FROM snapshots WHERE path='app/.env') \
                 + (SELECT COUNT(*) FROM fork_base_snapshots WHERE path='app/.env') \
                 + (SELECT COUNT(*) FROM file_objects WHERE object_id='secret-object')",
                [],
                |row| row.get(0),
            )
        })
        .expect("secret alias rows");
    assert_eq!(alias_rows, 0, "nothing from the disclosure op may persist");
    assert!(matches!(
        refusal,
        Ok(ApplyOutcome { primary: ApplyDisposition::Refused(ReplicationRefusal {
            reason: RefusalReason::InvalidInput {
                ref reason
            },
            ..
        }), refusals: ref outcome_refusals, sharing_declined: ref outcome_sharing_declined, }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() && (reason == "version.create shipped snapshot path must be tracked")
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "secret-snapshot-peer").expect("ack"),
        0
    );
}

#[test]
fn version_create_rejects_a_version_id_owned_by_another_workspace() {
    let (_scratch, _path, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    seed_replication_version_in_workspace(&mut engine, "foreign-ws", "foreign-version", "named");
    let operation = envelope(
        "collision-peer",
        0,
        "version.create",
        json!({
            "versionId": "foreign-version",
            "name": "Collision",
            "kind": "named",
            "createdAtMs": 1_500,
            "forkSnapshots": []
        }),
    );

    assert!(matches!(
        apply_replication_envelope(&mut engine,&mut dohc_engine_collab::WriterDocCache::new(), &operation, &NoFaults, &NoLiveLeases),
        Ok(ApplyOutcome { primary: ApplyDisposition::Refused(ReplicationRefusal {
            reason: RefusalReason::InvalidInput {
                ref reason
            },
            ..
        }), refusals: ref outcome_refusals, sharing_declined: ref outcome_sharing_declined, }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() && (reason == "version id belongs to another workspace")
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "collision-peer").expect("ack"),
        0
    );
    let local_collision: bool = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM versions \
                 WHERE workspace_id='ws' AND version_id='foreign-version')",
                [],
                |row| row.get(0),
            )
        })
        .expect("local collision");
    assert!(!local_collision);
}
