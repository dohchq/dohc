use super::relay_pull::ClaimRelay;
use super::*;

fn pull_token(engine: &EngineStore) -> Option<String> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT ordinary_pull_token FROM sync_identity WHERE workspace_id='ws'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

/// One padding op per page, so a pass stops at its page limit, then an
/// empty end of the log for a later pull.
fn padded_relay(pages: i64) -> PagedRelay {
    let end = PullResponse {
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops: Vec::new(),
        next_cursor: pages,
        has_more: false,
    };
    PagedRelay::new(
        (0..pages)
            .map(|seq| {
                (
                    seq,
                    PullResponse {
                        work_references: Vec::new(),
                        next_reference_after: None,
                        reference_has_more: false,
                        ops: vec![envelope("padding-peer", seq, "probe.padding", json!({}))],
                        next_cursor: seq + 1,
                        has_more: seq + 1 < pages,
                    },
                )
            })
            .chain([(pages, end)]),
    )
}

fn pass<T: RelayTransport>(
    client: &RelaySyncClient<T>,
    engine: &mut EngineStore,
) -> (bool, RelayCursor) {
    let page = client.fetch_pull(engine, "ws", &NoFaults).unwrap();
    match client
        .apply_pull(
            engine,
            &mut Default::default(),
            "ws",
            &page,
            &NoFaults,
            &NoLiveLeases,
            2_000,
        )
        .unwrap()
    {
        SyncPassOutcome::Complete {
            has_more,
            pending_cursor: Some(cursor),
            ..
        } => (has_more, cursor),
        other => panic!("{other:?}"),
    }
}

fn prepared_file_relay() -> PagedRelay {
    let mut blobs = BTreeMap::new();
    let ops = (0..2)
        .map(|seq| {
            let path = format!("prepared-{seq}.txt");
            let text = format!("remote {seq}\n");
            let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
            blobs.insert(sha.clone(), text.into_bytes());
            envelope(
                "prepared-peer",
                seq,
                "moment.append",
                json!({
                    "momentId": format!("prepared-moment-{seq}"), "versionId": "main",
                    "objectId": format!("prepared-object-{seq}"), "objectCreatedAtMs": 1,
                    "path": path, "recordedAtMs": 2_000, "operation": "write",
                    "payloadBeforeBlobSha256": null, "payloadBeforePath": null,
                    "payloadAfterBlobSha256": sha, "payloadAfterPath": path,
                    "payloadAfterContentKind": "text", "metadata": {"origin": "sync"},
                    "beforePresent": "absent",
                }),
            )
        })
        .collect();
    let mut relay = PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops,
            next_cursor: 2,
            has_more: false,
        },
    )]);
    relay.blobs = blobs;
    relay
}

fn prepared_counts(engine: &EngineStore) -> (i64, i64) {
    engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log WHERE origin_id='prepared-peer'",
                    [],
                    |r| r.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM moments WHERE moment_id LIKE 'prepared-moment-%'",
                    [],
                    |r| r.get(0),
                )?,
            ))
        })
        .unwrap()
}

#[test]
fn prepared_pull_restart_replays_before_apply_during_apply_and_before_cursor_commit() {
    for boundary in ["before apply", "partial apply", "after apply"] {
        let (scratch, path, mut engine) = open_store();
        seed_identity(&mut engine);
        VersionedTextStore::new(&mut engine)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .unwrap();
        let client = RelaySyncClient::new(prepared_file_relay());
        let page = client.fetch_pull(&mut engine, "ws", &NoFaults).unwrap();
        assert_eq!(prepared_counts(&engine), (0, 0));
        assert_eq!(pull_token(&engine).as_deref(), Some(page.pull_token()));
        assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
        let expected = match boundary {
            "before apply" => 0,
            "partial apply" => {
                let fault = CrashAt {
                    point: FaultPoint::SyncBeforeApplyCommit,
                    nth: 1,
                    seen: AtomicUsize::new(0),
                };
                assert!(
                    client
                        .apply_pull(
                            &mut engine,
                            &mut Default::default(),
                            "ws",
                            &page,
                            &fault,
                            &NoLiveLeases,
                            2_000
                        )
                        .is_err()
                );
                assert_eq!(fault.seen.load(Ordering::SeqCst), 2);
                1
            }
            _ => {
                let fault = ScriptedFaults::crash_at(FaultPoint::SyncBetweenApplyAndCursorCommit);
                assert!(matches!(
                    client
                        .apply_pull(
                            &mut engine,
                            &mut Default::default(),
                            "ws",
                            &page,
                            fault.as_ref(),
                            &NoLiveLeases,
                            2_000
                        )
                        .unwrap(),
                    SyncPassOutcome::CrashedAfterApply { applied: 2, .. }
                ));
                assert!(fault.fired());
                2
            }
        };
        assert_eq!(prepared_counts(&engine), (expected, expected));
        drop(page);
        drop(client);
        drop(engine);

        let mut engine = EngineStore::open(&path, 3_000).unwrap();
        assert_eq!(prepared_counts(&engine), (expected, expected));
        assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
        for seq in 0..2 {
            assert!(!scratch.path().join(format!("prepared-{seq}.txt")).exists());
        }
        let client = RelaySyncClient::new(prepared_file_relay());
        let page = client.fetch_pull(&mut engine, "ws", &NoFaults).unwrap();
        let offline = RelaySyncClient::new(PagedRelay::new([]));
        let result = offline
            .apply_pull(
                &mut engine,
                &mut Default::default(),
                "ws",
                &page,
                &NoFaults,
                &NoLiveLeases,
                3_000,
            )
            .unwrap();
        let SyncPassOutcome::Complete {
            applied,
            skipped,
            refused,
            pending_cursor: Some(cursor),
            changed_paths,
            ..
        } = result
        else {
            panic!("unexpected replay: {result:?}");
        };
        assert_eq!(
            (applied, skipped, refused),
            (2 - expected as usize, expected as usize, 0)
        );
        assert_eq!(
            changed_paths.len(),
            2,
            "replay keeps every unprojected path"
        );
        assert_eq!(prepared_counts(&engine), (2, 2));
        assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
        // Ordinary import returns placement paths; the RPC layer projects them.
        for seq in 0..2 {
            let path = format!("prepared-{seq}.txt");
            assert!(
                changed_paths
                    .iter()
                    .any(|change| change.version_id == "main" && change.path == path)
            );
            let head = VersionedTextStore::new(&mut engine)
                .read_text("ws", "main", &path)
                .unwrap()
                .unwrap();
            assert_eq!(head.text, format!("remote {seq}\n"));
            assert!(!scratch.path().join(path).exists());
        }
        assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
        commit(&offline, &mut engine, &cursor);
        drop(engine);
        let engine = EngineStore::open(&path, 4_000).unwrap();
        assert_eq!(prepared_counts(&engine), (2, 2));
        assert_eq!(read_relay_cursor(&engine, "ws").unwrap().unwrap().cursor, 2);
        assert!(offline.transport().pulls.lock().unwrap().is_empty());
        assert!(
            offline
                .transport()
                .download_batches
                .lock()
                .unwrap()
                .is_empty()
        );
    }
}

#[test]
fn prepared_pull_refuses_a_changed_identity_or_cursor() {
    for field in [
        "origin_id",
        "replication_epoch",
        "stream_identity",
        "cursor",
    ] {
        let (_scratch, _path, mut engine) = open_store();
        seed_identity(&mut engine);
        let client = RelaySyncClient::new(padded_relay(1));
        let page = client.fetch_pull(&mut engine, "ws", &NoFaults).unwrap();
        if field == "cursor" {
            let (_, cursor) = pass(&client, &mut engine);
            commit(&client, &mut engine, &cursor);
        } else {
            engine
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        &format!(
                            "UPDATE sync_identity SET {field}='changed' WHERE workspace_id='ws'"
                        ),
                        [],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .unwrap();
        }
        assert!(
            matches!(
                client.apply_pull(
                    &mut engine,
                    &mut Default::default(),
                    "ws",
                    &page,
                    &NoFaults,
                    &NoLiveLeases,
                    2_000
                ),
                Err(RelayError::InvalidResponse)
            ),
            "{field}"
        );
    }
}

#[test]
fn prepared_pull_preserves_work_written_after_fetch() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    let client = RelaySyncClient::new(prepared_file_relay());
    let page = client.fetch_pull(&mut engine, "ws", &NoFaults).unwrap();
    VersionedTextStore::new(&mut engine)
        .write_text(
            &dohc_engine_domain::WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: "local-object".into(),
                path: "prepared-0.txt".into(),
                text: "local work\n".into(),
                moment_id: "local-moment".into(),
                metadata_origin: "user".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2_100,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    let result = client
        .apply_pull(
            &mut engine,
            &mut Default::default(),
            "ws",
            &page,
            &NoFaults,
            &NoLiveLeases,
            2_200,
        )
        .unwrap();
    assert!(
        matches!(
            result,
            SyncPassOutcome::Complete {
                conflicts_opened: 1,
                ..
            }
        ),
        "{result:?}"
    );
    let current = VersionedTextStore::new(&mut engine)
        .read_text("ws", "main", "prepared-0.txt")
        .unwrap()
        .unwrap();
    assert_eq!(current.text, "local work\n");
}

fn commit<T: RelayTransport>(
    client: &RelaySyncClient<T>,
    engine: &mut EngineStore,
    cursor: &RelayCursor,
) {
    let outcome = client
        .commit_pull_cursor(engine, "ws", cursor, &NoFaults, &NoLiveLeases, 2_000)
        .unwrap();
    assert!(matches!(outcome, TxnOutcome::Committed(_)));
}

fn completion(cursor: &RelayCursor) -> &OrdinaryPullCompletion {
    cursor.ordinary_pull.as_ref().expect("a pull's cursor")
}

#[test]
fn a_pull_owns_its_progress_across_reopening_until_its_terminal_commit() {
    let (_scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    let pages = i64::try_from(crate::model::MAX_PULL_PAGES_PER_PASS).unwrap() + 1;
    let client = RelaySyncClient::new(padded_relay(pages));

    let (has_more, first) = pass(&client, &mut engine);
    assert!(has_more);
    assert!(!completion(&first).terminal);
    assert_eq!(
        pull_token(&engine).as_ref(),
        Some(&completion(&first).token)
    );
    commit(&client, &mut engine, &first);
    assert_eq!(
        pull_token(&engine).as_ref(),
        Some(&completion(&first).token),
        "a page before the last leaves the pull unfinished"
    );

    drop(engine);
    let mut engine = EngineStore::open(&path, 3_000).unwrap();
    assert_eq!(
        pull_token(&engine).as_ref(),
        Some(&completion(&first).token)
    );

    let (has_more, last) = pass(&client, &mut engine);
    assert!(!has_more);
    assert!(completion(&last).terminal);
    assert_ne!(completion(&last).token, completion(&first).token);
    assert_eq!(pull_token(&engine).as_ref(), Some(&completion(&last).token));
    commit(&client, &mut engine, &last);
    assert_eq!(pull_token(&engine), None);
}

#[test]
fn a_restored_store_pulls_under_a_new_token_its_old_cursor_cannot_finish() {
    let (scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    let client = RelaySyncClient::new(padded_relay(1));
    let (_, before_backup) = pass(&client, &mut engine);
    let backup = scratch.path().join("backup.db");
    engine
        .read_with(|conn| conn.execute("VACUUM INTO ?1", [backup.to_str().unwrap()]))
        .unwrap();
    drop(engine);

    let mut restored = EngineStore::open(&backup, 3_000).unwrap();
    assert_eq!(
        pull_token(&restored).as_ref(),
        Some(&completion(&before_backup).token)
    );
    let (_, after_restore) = pass(&client, &mut restored);
    assert_ne!(
        completion(&after_restore).token,
        completion(&before_backup).token
    );
    commit(&client, &mut restored, &before_backup);
    assert_eq!(
        pull_token(&restored).as_ref(),
        Some(&completion(&after_restore).token)
    );
    commit(&client, &mut restored, &after_restore);
    assert_eq!(pull_token(&restored), None);
}

#[test]
fn abandoning_the_pull_keeps_what_it_applied_and_where_it_stopped() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    let client = RelaySyncClient::new(padded_relay(1));
    let (_, cursor) = pass(&client, &mut engine);
    let applied = |engine: &EngineStore| {
        engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log WHERE origin_id='padding-peer'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
            })
            .unwrap()
    };
    let before = applied(&engine);
    assert!(before > 0);
    assert!(matches!(
        abandon_ordinary_pull(&mut engine, "ws", &NoFaults).unwrap(),
        TxnOutcome::Committed(true)
    ));
    assert_eq!(pull_token(&engine), None);
    assert!(matches!(
        abandon_ordinary_pull(&mut engine, "ws", &NoFaults).unwrap(),
        TxnOutcome::Committed(false)
    ));
    assert_eq!(applied(&engine), before);
    assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
    commit(&client, &mut engine, &cursor);
    assert_eq!(
        read_relay_cursor(&engine, "ws").unwrap().map(|c| c.cursor),
        Some(1)
    );
    let (has_more, next) = pass(&client, &mut engine);
    assert!(!has_more);
    assert_ne!(completion(&next).token, completion(&cursor).token);
    assert_eq!(pull_token(&engine).as_ref(), Some(&completion(&next).token));
    commit(&client, &mut engine, &next);
    assert_eq!(pull_token(&engine), None);
    assert_eq!(applied(&engine), before);
}

/// Crashes the `nth` time a pass reaches `point`, before its transaction
/// commits.
pub(super) struct CrashAt {
    pub(super) point: FaultPoint,
    pub(super) nth: usize,
    pub(super) seen: AtomicUsize,
}

impl dohc_engine_storage::FaultInjector for CrashAt {
    fn poll(&self, point: FaultPoint) -> dohc_engine_storage::FaultAction {
        if point == self.point && self.seen.fetch_add(1, Ordering::SeqCst) == self.nth {
            dohc_engine_storage::FaultAction::Crash
        } else {
            dohc_engine_storage::FaultAction::Continue
        }
    }
}

#[test]
fn a_rolled_back_transition_keeps_the_previous_state_and_its_pull() {
    let crash = |nth| CrashAt {
        point: FaultPoint::StorageBeforePersist,
        nth,
        seen: AtomicUsize::new(0),
    };

    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    let client = RelaySyncClient::new(padded_relay(1));
    let (_, cursor) = pass(&client, &mut engine);
    let token = completion(&cursor).token.clone();
    assert!(matches!(
        client
            .commit_pull_cursor(&mut engine, "ws", &cursor, &crash(0), &NoLiveLeases, 2_000)
            .unwrap(),
        TxnOutcome::Crashed { committed: false }
    ));
    assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
    assert_eq!(pull_token(&engine).as_ref(), Some(&token));

    assert!(matches!(
        abandon_ordinary_pull(&mut engine, "ws", &crash(0)).unwrap(),
        TxnOutcome::Crashed { committed: false }
    ));
    assert_eq!(pull_token(&engine).as_ref(), Some(&token));

    let identity = read_sync_identity(&engine, "ws").unwrap().unwrap();
    let claims = RelaySyncClient::new(ClaimRelay::default());
    *claims.transport().refusal.lock().unwrap() = Some(RelayError::EpochSuperseded);
    assert!(
        claims
            .claim_workspace(
                &mut engine,
                ClaimRequest {
                    workspace_id: "ws".to_owned(),
                    replication_epoch: identity.replication_epoch,
                    stream_identity: identity.stream_identity,
                },
                None,
                &crash(1),
            )
            .is_err()
    );
    let claim_state = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT claim_state FROM sync_identity WHERE workspace_id='ws'",
                [],
                |row| row.get::<_, Option<String>>(0),
            )
        })
        .unwrap();
    assert_eq!(claim_state.as_deref(), Some("pending"));
    assert_eq!(pull_token(&engine), Some(token));
}
