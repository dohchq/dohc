use dohc_engine_crypto::SecretDataKey;
use dohc_engine_domain::{
    CaptureIngest, CaptureIngestBinary, CaptureRetire, CaptureSecret, CaptureSecretRetire,
    CreateNamedVersion, DeleteTextFile, MergeTextFileFromVersion, RenameTextFile, SecretDelete,
    SecretWrite, VersionedTextStore, WriteBinary, WriteText,
};
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, NoFaults, SecretWriteDisk, WorkspaceSupervisor,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_sync::{
    ApplyDisposition, ApplyOutcome, ReplicationEnvelope, apply_moment_envelope_detailed,
    apply_replication_envelope, apply_secret_envelope, apply_version_envelope,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug)]
struct LoggedOp {
    origin_id: String,
    origin_seq: i64,
    op_kind: String,
    payload: serde_json::Value,
    recorded_at_ms: i64,
}

impl LoggedOp {
    fn envelope(&self, workspace_id: &str) -> ReplicationEnvelope {
        ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: workspace_id.to_owned(),
            origin_id: self.origin_id.clone(),
            origin_seq: self.origin_seq,
            relay_seq: None,
            op_kind: self.op_kind.clone(),
            payload: self.payload.clone(),
            recorded_at_ms: self.recorded_at_ms,
        }
    }
}

fn initialize_workspace(db: &Path, workspace_id: &str, relay_enabled: bool) {
    let mut store = EngineStore::open(db, 1).expect("open store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(workspace_id, "main", 1, &NoFaults)
        .expect("ensure main version");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'origin-local', 'epoch-local', 'stream-local', 1)",
                [workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            if relay_enabled {
                tx.execute(
                    "INSERT INTO sync_relay_push_state (workspace_id, origin_id, pushed_seq) \
                     VALUES (?1, 'origin-local', 0)",
                    [workspace_id],
                )
                .map_err(StorageError::persist_public)?;
            }
            Ok::<_, StorageError>(())
        })
        .expect("seed sync state");
}

fn local_ops(db: &Path) -> Vec<LoggedOp> {
    let store = EngineStore::open(db, 500).expect("open store");
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT origin_id, origin_seq, op_kind, payload_json, recorded_at_ms \
                 FROM replication_log WHERE imported = 0 ORDER BY origin_seq",
            )?;
            statement
                .query_map([], |row| {
                    let payload_json: String = row.get(3)?;
                    Ok(LoggedOp {
                        origin_id: row.get(0)?,
                        origin_seq: row.get(1)?,
                        op_kind: row.get(2)?,
                        payload: serde_json::from_str(&payload_json).expect("payload JSON"),
                        recorded_at_ms: row.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()
        })
        .expect("read local ops")
}

fn write_input(workspace_id: &str, moment_id: &str, text: &str, now_ms: i64) -> WriteText {
    WriteText {
        workspace_id: workspace_id.to_owned(),
        version_id: "main".to_owned(),
        object_id: "object-plan".to_owned(),
        path: "notes/plan.md".to_owned(),
        text: text.to_owned(),
        moment_id: moment_id.to_owned(),
        metadata_origin: "api".to_owned(),
        metadata_summary: Some("Updated plan".to_owned()),
        metadata_correlation_id: Some("correlation-plan".to_owned()),
        author_json: None,
        now_ms,
        request_id: None,
    }
}

fn write_path_input(
    workspace_id: &str,
    version_id: &str,
    path: &str,
    object_id: &str,
    moment_id: &str,
    text: &str,
    now_ms: i64,
) -> WriteText {
    WriteText {
        workspace_id: workspace_id.to_owned(),
        version_id: version_id.to_owned(),
        object_id: object_id.to_owned(),
        path: path.to_owned(),
        text: text.to_owned(),
        moment_id: moment_id.to_owned(),
        metadata_origin: "api".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
    }
}

fn secret_key() -> SecretDataKey {
    SecretDataKey::from_bytes(&[0x11; 32]).expect("secret key")
}

/// `snapshots` carries a `metadata_origin` column that the replication
/// boundary is allowed to rewrite (see dohc-engine-collab's
/// `captured_head_sha`); comparisons against that table drop the column by
/// name so the assertion still catches a genuine content mismatch.
fn snapshot_origin_column_index(statement: &rusqlite::Statement<'_>, table: &str) -> Option<usize> {
    (table == "snapshots")
        .then(|| {
            statement
                .column_names()
                .into_iter()
                .position(|name| name == "metadata_origin")
        })
        .flatten()
}

fn row_values(row: &rusqlite::Row<'_>, skip: Option<usize>) -> rusqlite::Result<Vec<String>> {
    (0..row.as_ref().column_count())
        .filter(|index| Some(*index) != skip)
        .map(|index| row.get_ref(index).map(|value| format!("{value:?}")))
        .collect()
}

fn workspace_table_rows(
    store: &EngineStore,
    workspace_id: &str,
    table: &str,
    order_by: &str,
) -> Vec<Vec<String>> {
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(&format!(
                "SELECT * FROM {table} WHERE workspace_id=?1 ORDER BY {order_by}"
            ))?;
            let skip = snapshot_origin_column_index(&statement, table);
            statement
                .query_map([workspace_id], |row| row_values(row, skip))?
                .collect::<Result<Vec<_>, _>>()
        })
        .expect("read workspace table")
}

fn version_rows(store: &EngineStore, workspace_id: &str, table: &str) -> Vec<Vec<String>> {
    workspace_table_rows(store, workspace_id, table, "version_id,path,object_id")
}

fn secret_rows(store: &EngineStore, workspace_id: &str, table: &str) -> Vec<Vec<String>> {
    workspace_table_rows(store, workspace_id, table, "version_id,path")
}

fn copy_op_blobs(source: &EngineStore, peer: &mut EngineStore, op: &LoggedOp) {
    let mut shas = if op.op_kind == "moment.append" {
        vec![(
            op.payload["payloadAfterBlobSha256"]
                .as_str()
                .expect("moment blob sha"),
            op.payload["payloadAfterContentKind"].as_str() == Some("binary"),
        )]
    } else if op.op_kind == "version.create" {
        op.payload["forkSnapshots"]
            .as_array()
            .expect("version snapshot rows")
            .iter()
            .map(|row| {
                (
                    row["blobSha256"].as_str().expect("snapshot blob sha"),
                    row["contentKind"].as_str() == Some("binary"),
                )
            })
            .collect()
    } else if op.op_kind == "secret.file.put" {
        vec![(
            op.payload["ciphertextSha256"]
                .as_str()
                .expect("ciphertext sha"),
            true,
        )]
    } else if op.op_kind == "secret.version.fork" {
        op.payload["rows"]
            .as_array()
            .expect("secret fork rows")
            .iter()
            .map(|row| {
                (
                    row["ciphertextSha256"]
                        .as_str()
                        .expect("fork ciphertext sha"),
                    true,
                )
            })
            .collect()
    } else {
        Vec::new()
    };
    if op.op_kind == "conflict.resolve" {
        for side in ["current", "incoming", "result"] {
            let head = &op.payload["transition"][side];
            if head["present"].as_bool() == Some(true) {
                shas.push((
                    head["blobSha256"].as_str().expect("conflict head blob sha"),
                    head["contentKind"].as_str() == Some("binary"),
                ));
            }
        }
        if let Some(successor) = op.payload["lineageTransition"]["successor"].as_object() {
            shas.push((
                successor["updateBlobSha256"]
                    .as_str()
                    .expect("successor update sha"),
                true,
            ));
            shas.push((
                successor["stateVectorBlobSha256"]
                    .as_str()
                    .expect("successor state-vector sha"),
                true,
            ));
        }
    }
    shas.sort_unstable();
    shas.dedup();
    for (sha, binary) in shas {
        if binary {
            let bytes = source
                .get_binary_blob(sha)
                .expect("read source binary blob")
                .expect("source binary blob exists");
            peer.put_binary_blob(&bytes).expect("copy binary blob");
            continue;
        }
        let text = source
            .read_with(|conn| {
                conn.query_row("SELECT text FROM blobs WHERE sha256=?1", [sha], |row| {
                    row.get::<_, String>(0)
                })
            })
            .expect("read source text blob");
        peer.write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha, text.len() as i64, text],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("copy text blob");
    }
}

fn apply_logged_op(peer: &mut EngineStore, workspace_id: &str, op: &LoggedOp) {
    let envelope = op.envelope(workspace_id);
    match op.op_kind.as_str() {
        "moment.append" => {
            let outcome = apply_moment_envelope_detailed(
                peer,
                &envelope,
                &NoFaults,
                &dohc_engine_sync::NoLiveLeases,
                &dohc_engine_collab::live_update_application::ReleasedTails::default(),
            )
            .unwrap_or_else(|error| panic!("apply moment envelope {error:?}: {:?}", op.payload));
            let ApplyOutcome {
                primary: ApplyDisposition::Applied(result),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            } = outcome
            else {
                panic!("originated moment outcome {outcome:?}: {:?}", op.payload);
            };
            assert!(outcome_refusals.is_empty());
            assert!(outcome_sharing_declined.is_empty());
            assert_eq!(result.conflicts_opened, 0, "{:?}", op.payload);
        }
        "conflict.resolve" => {
            assert!(matches!(
                apply_replication_envelope(
                    peer,
                    &mut dohc_engine_collab::WriterDocCache::new(),
                    &envelope,
                    &NoFaults,
                    &dohc_engine_sync::NoLiveLeases,
                )
                .expect("apply conflict.resolve envelope"),
                ApplyOutcome {
                    primary: ApplyDisposition::Applied(_),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ));
        }
        "version.create" => {
            assert!(matches!(
                apply_version_envelope(peer, &envelope, &NoFaults).expect("apply version envelope"),
                ApplyOutcome {
                    primary: ApplyDisposition::Applied(()),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ));
        }
        kind if kind.starts_with("secret.") => {
            assert!(matches!(
                apply_secret_envelope(peer, &envelope, &NoFaults).expect("apply secret envelope"),
                ApplyOutcome {
                    primary: ApplyDisposition::Applied(()),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ));
        }
        other => panic!("unexpected op kind {other}"),
    }
}

async fn drive_every_mutation_kind(actor: &ActorHandle, workspace_id: &str, root_dir: &Path) {
    actor
        .versioned_text_write_indexed(
            write_input(workspace_id, "moment-write-one", "first\n", 10),
            root_dir.to_path_buf(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write first moment");
    actor
        .versioned_text_write_indexed(
            write_input(workspace_id, "moment-write-two", "second\n", 20),
            root_dir.to_path_buf(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write second moment");
    actor
        .versioned_text_rename(
            RenameTextFile {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                from_path: "notes/plan.md".to_owned(),
                to_path: "notes/renamed.md".to_owned(),
                moment_id: "moment-rename".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 30,
            },
            root_dir.to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("rename text moment");
    actor
        .versioned_text_delete(
            DeleteTextFile {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: "notes/renamed.md".to_owned(),
                moment_id: "moment-delete".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 40,
            },
            root_dir.to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("delete text moment");
    actor
        .versioned_binary_write(
            WriteBinary {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                object_id: "object-binary".to_owned(),
                path: "assets/data.bin".to_owned(),
                bytes: vec![0, 1, 2, 0xff],
                moment_id: "moment-binary".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 50,
                request_id: None,
            },
            root_dir.to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write binary moment");
    actor
        .capture_ingest(
            CaptureIngest {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: "notes/captured.md".to_owned(),
                text: "captured\n".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 60,
                request_id: None,
                claim_foreign_head: true,
            },
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture text moment");
    actor
        .capture_ingest_binary(
            CaptureIngestBinary {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: "assets/captured.bin".to_owned(),
                bytes: vec![9, 8, 7],
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 70,
                request_id: None,
                claim_foreign_head: true,
                track_large: false,
            },
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture binary moment");
    dohc_engine_testkit::capture::retire_captured_path(
        actor,
        CaptureRetire {
            workspace_id: workspace_id.to_owned(),
            version_id: "main".to_owned(),
            path: "notes/captured.md".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            now_ms: 80,
            request_id: None,
            only_if_text_head: false,
            only_if_capture_origin: false,
            allow_ydoc_origin: true,
        },
        root_dir,
        dohc_engine_collab::LeaseRegistry::new(),
        Arc::new(NoFaults),
    )
    .await
    .expect("retire captured text moment");
    actor
        .versioned_text_write_indexed(
            write_path_input(
                workspace_id,
                "main",
                "notes/merge-delete.md",
                "object-merge-delete",
                "moment-merge-delete-base",
                "delete through merge\n",
                85,
            ),
            root_dir.to_path_buf(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("seed merge delete path");
    actor
        .write_secret_file(
            SecretWrite {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: "TOKEN=secret".to_owned(),
                moment_id: "secret-moment-put".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: Some("Updated .env".to_owned()),
                metadata_correlation_id: None,
                now_ms: 90,
            },
            SecretWriteDisk::Queue {
                root_dir: root_dir.to_path_buf(),
            },
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write secret");
    actor
        .create_named_version(
            CreateNamedVersion {
                workspace_id: workspace_id.to_owned(),
                new_version_id: "version-plan".to_owned(),
                name: "Plan".to_owned(),
                from_version_id: "main".to_owned(),
                now_ms: 100,
                request_id: None,
            },
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("create named version");
    actor
        .delete_secret_file(
            root_dir.to_path_buf(),
            SecretDelete {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                moment_id: "secret-moment-delete".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 110,
            },
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("delete secret");
    actor
        .create_named_version(
            CreateNamedVersion {
                workspace_id: workspace_id.to_owned(),
                new_version_id: "version-empty".to_owned(),
                name: "Empty secrets".to_owned(),
                from_version_id: "main".to_owned(),
                now_ms: 120,
                request_id: None,
            },
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("create empty-secret version");
    actor
        .versioned_text_write(
            write_path_input(
                workspace_id,
                "version-plan",
                "notes/merged.md",
                "object-merged-source",
                "moment-merge-source-write",
                "merged from source\n",
                130,
            ),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write merge source");
    actor
        .versioned_text_merge(
            MergeTextFileFromVersion {
                workspace_id: workspace_id.to_owned(),
                target_version_id: "main".to_owned(),
                source_version_id: "version-plan".to_owned(),
                path: "notes/merged.md".to_owned(),
                object_id: "object-merged-target".to_owned(),
                moment_id: "moment-merge-write".to_owned(),
                request_id: None,
                conflict_id: "conflict-merge-write".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 140,
            },
            root_dir.to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("merge source write");
    actor
        .versioned_text_delete(
            DeleteTextFile {
                workspace_id: workspace_id.to_owned(),
                version_id: "version-plan".to_owned(),
                path: "notes/merge-delete.md".to_owned(),
                moment_id: "moment-merge-source-delete".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 150,
            },
            root_dir.to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("delete merge source path");
    actor
        .versioned_text_merge(
            MergeTextFileFromVersion {
                workspace_id: workspace_id.to_owned(),
                target_version_id: "main".to_owned(),
                source_version_id: "version-plan".to_owned(),
                path: "notes/merge-delete.md".to_owned(),
                object_id: "object-merge-delete-target".to_owned(),
                moment_id: "moment-merge-delete".to_owned(),
                request_id: None,
                conflict_id: "conflict-merge-delete".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 160,
            },
            root_dir.to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("merge source delete");
    actor
        .write_secret_file(
            SecretWrite {
                workspace_id: workspace_id.to_owned(),
                version_id: "version-plan".to_owned(),
                path: ".apply-put.env".to_owned(),
                text: "APPLY=sealed".to_owned(),
                moment_id: "secret-apply-source-put".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 165,
            },
            SecretWriteDisk::Queue {
                root_dir: root_dir.to_path_buf(),
            },
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write apply put source");
    actor
        .apply_secret_file(
            root_dir.to_path_buf(),
            workspace_id.to_owned(),
            ".apply-put.env".to_owned(),
            "version-plan".to_owned(),
            "main".to_owned(),
            "secret-apply-put".to_owned(),
            "api".to_owned(),
            None,
            None,
            170,
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("apply secret put");
    actor
        .write_secret_file(
            SecretWrite {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: ".env".to_owned(),
                text: "TOKEN=target".to_owned(),
                moment_id: "secret-apply-delete-target".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 175,
            },
            SecretWriteDisk::Queue {
                root_dir: root_dir.to_path_buf(),
            },
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write apply delete target");
    actor
        .delete_secret_file(
            root_dir.to_path_buf(),
            SecretDelete {
                workspace_id: workspace_id.to_owned(),
                version_id: "version-plan".to_owned(),
                path: ".env".to_owned(),
                moment_id: "secret-apply-delete-source".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 177,
            },
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("delete apply source");
    actor
        .apply_secret_file(
            root_dir.to_path_buf(),
            workspace_id.to_owned(),
            ".env".to_owned(),
            "version-plan".to_owned(),
            "main".to_owned(),
            "secret-apply-delete".to_owned(),
            "api".to_owned(),
            None,
            None,
            180,
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("apply secret delete");
    actor
        .write_secret_file(
            SecretWrite {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: ".restore.env".to_owned(),
                text: "RESTORE=sealed".to_owned(),
                moment_id: "secret-restore-source".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 190,
            },
            SecretWriteDisk::Queue {
                root_dir: root_dir.to_path_buf(),
            },
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("write restore source");
    actor
        .delete_secret_file(
            root_dir.to_path_buf(),
            SecretDelete {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: ".restore.env".to_owned(),
                moment_id: "secret-restore-delete".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 200,
            },
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("delete restore source");
    actor
        .restore_secret_file(
            root_dir.to_path_buf(),
            workspace_id.to_owned(),
            ".restore.env".to_owned(),
            "secret-restore-delete".to_owned(),
            "secret-restore-put".to_owned(),
            "restore".to_owned(),
            None,
            None,
            210,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("restore secret put");
    actor
        .capture_secret(
            CaptureSecret {
                workspace_id: workspace_id.to_owned(),
                version_id: "main".to_owned(),
                path: ".capture.env".to_owned(),
                text: "CAPTURE=sealed".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 220,
                claim_foreign_head: true,
            },
            secret_key(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture secret put");
    dohc_engine_testkit::capture::retire_captured_secret(
        actor,
        CaptureSecretRetire {
            workspace_id: workspace_id.to_owned(),
            version_id: "main".to_owned(),
            path: ".capture.env".to_owned(),
            metadata_origin: "local-file".to_owned(),
            metadata_correlation_id: None,
            now_ms: 230,
            only_if_own_origin: true,
        },
        root_dir,
        Arc::new(NoFaults),
    )
    .await
    .expect("capture secret retire");
    actor
        .fork_secret_version(
            workspace_id.to_owned(),
            "version-plan".to_owned(),
            "version-empty".to_owned(),
            240,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("standalone secret fork");
}

#[tokio::test]
async fn relay_enabled_mutations_emit_payloads_that_apply_to_a_clean_peer() {
    let source = ScratchDir::new().expect("source scratch");
    let source_db = engine_db_path(&source).expect("source db");
    let workspace_id = "ws-outbound-enabled";
    initialize_workspace(&source_db, workspace_id, true);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&source_db, 2).expect("open actor").actor;
    drive_every_mutation_kind(&actor, workspace_id, source.path()).await;
    supervisor.close(&source_db).expect("close source actor");

    let ops = local_ops(&source_db);
    assert_eq!(
        ops.iter().map(|op| op.op_kind.as_str()).collect::<Vec<_>>(),
        [
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "secret.file.put",
            "version.create",
            "secret.version.fork",
            "secret.file.delete",
            "version.create",
            "secret.version.fork",
            "moment.append",
            "moment.append",
            "moment.append",
            "moment.append",
            "secret.file.put",
            "secret.file.put",
            "secret.file.put",
            "secret.file.delete",
            "secret.file.delete",
            "secret.file.put",
            "secret.file.delete",
            "secret.file.put",
            "secret.file.put",
            "secret.file.delete",
            "secret.version.fork",
        ]
    );
    assert!(ops.iter().all(|op| op.origin_id == "origin-local"));
    assert_eq!(
        ops.iter().map(|op| op.origin_seq).collect::<Vec<_>>(),
        (0..30).collect::<Vec<_>>()
    );

    let peer = ScratchDir::new().expect("peer scratch");
    let peer_db = engine_db_path(&peer).expect("peer db");
    let mut peer_store = EngineStore::open(&peer_db, 100).expect("open peer store");
    VersionedTextStore::new(&mut peer_store)
        .ensure_main_version(workspace_id, "main", 1, &NoFaults)
        .expect("peer main version");

    let source_store = EngineStore::open(&source_db, 101).expect("open source store");
    for op in &ops {
        copy_op_blobs(&source_store, &mut peer_store, op);
        apply_logged_op(&mut peer_store, workspace_id, op);
    }

    assert_eq!(
        version_rows(&peer_store, workspace_id, "fork_base_snapshots"),
        version_rows(&source_store, workspace_id, "fork_base_snapshots"),
        "fork_base_snapshots differ",
    );
    assert_eq!(
        secret_rows(&peer_store, workspace_id, "secret_fork_bases"),
        secret_rows(&source_store, workspace_id, "secret_fork_bases"),
        "secret_fork_bases differ",
    );

    let snapshot_heads = |store: &EngineStore| {
        store
            .read_with(|conn| {
                conn.prepare(
                    "SELECT version_id,path,content_kind,COALESCE(binary_sha256,blob_sha256),object_id \
                     FROM snapshots WHERE workspace_id=?1 ORDER BY version_id,path",
                )?
                .query_map([workspace_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()
            })
            .expect("snapshot heads")
    };
    let secret_heads = |store: &EngineStore| {
        store
            .read_with(|conn| {
                conn.prepare(
                    "SELECT version_id,path,iv_base64,auth_tag_base64,ciphertext_base64,byte_length \
                     FROM secret_files WHERE workspace_id=?1 ORDER BY version_id,path",
                )?
                .query_map([workspace_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, i64>(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()
            })
            .expect("secret heads")
    };
    let versions = |store: &EngineStore| {
        store
            .read_with(|conn| {
                conn.prepare(
                    "SELECT version_id,kind,name FROM versions WHERE workspace_id=?1 ORDER BY version_id",
                )?
                .query_map([workspace_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()
            })
            .expect("versions")
    };

    let origin_snapshots = snapshot_heads(&source_store);
    let peer_snapshots = snapshot_heads(&peer_store);
    assert_eq!(peer_snapshots, origin_snapshots);
    // A merge brings the file itself to Main, so it is one file in both versions on both devices.
    assert!(
        peer_snapshots
            .iter()
            .any(|(version, path, kind, _, object)| {
                version == "main"
                    && path == "notes/merged.md"
                    && kind == "text"
                    && object == "object-merged-source"
            })
    );
    assert!(!peer_snapshots.iter().any(|(version, path, _, _, _)| {
        version == "main"
            && matches!(
                path.as_str(),
                "notes/plan.md"
                    | "notes/renamed.md"
                    | "notes/captured.md"
                    | "notes/merge-delete.md"
            )
    }));

    let origin_secrets = secret_heads(&source_store);
    let peer_secrets = secret_heads(&peer_store);
    assert_eq!(peer_secrets, origin_secrets);
    let secret_paths = peer_secrets
        .iter()
        .map(|(version, path, ..)| (version.as_str(), path.as_str()))
        .collect::<Vec<_>>();
    assert!(secret_paths.contains(&("main", ".apply-put.env")));
    assert!(secret_paths.contains(&("main", ".restore.env")));
    assert!(!secret_paths.contains(&("main", ".env")));
    assert!(!secret_paths.contains(&("main", ".capture.env")));
    assert!(secret_paths.contains(&("version-empty", ".apply-put.env")));
    assert!(!secret_paths.contains(&("version-plan", ".env")));

    assert_eq!(versions(&peer_store), versions(&source_store));
    let expected_ciphertext_paths = [
        ("main", ".apply-put.env"),
        ("main", ".restore.env"),
        ("main", ".capture.env"),
    ];
    for (version_id, path) in expected_ciphertext_paths {
        let payload = ops
            .iter()
            .find(|op| {
                op.op_kind == "secret.file.put"
                    && op.payload["versionId"].as_str() == Some(version_id)
                    && op.payload["path"].as_str() == Some(path)
            })
            .expect("secret put envelope");
        let ciphertext_sha = payload.payload["ciphertextSha256"]
            .as_str()
            .expect("ciphertextSha256");
        assert_eq!(ciphertext_sha.len(), 64);
        assert!(
            peer_store
                .get_binary_blob(ciphertext_sha)
                .expect("peer ciphertext blob")
                .is_some()
        );
    }
}

#[tokio::test]
async fn never_synced_mutations_append_no_relay_ops() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let workspace_id = "ws-outbound-disabled";
    initialize_workspace(&db, workspace_id, false);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 2).expect("open actor").actor;
    drive_every_mutation_kind(&actor, workspace_id, scratch.path()).await;
    supervisor.close(&db).expect("close actor");

    assert!(local_ops(&db).is_empty());
}
