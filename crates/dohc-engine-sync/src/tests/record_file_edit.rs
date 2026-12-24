use super::chat::{account_thread_mark, imported_chat_fixture, seed_owner_account};
use super::late_messages::{in_thread, post, read, second_thread, unread};
use super::*;
use dohc_engine_collab::{
    ContentKind, DocKey, LeaseRegistry, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
};
use dohc_engine_domain::{
    ChangeActorKind, ChangeAttribution, ResolveConflictKind, ResolveTextConflict, WriteText,
};

const SCHEMA_PATH: &str = "missions/collection.yaml";
const SCHEMA: &str = "fields: {}\n";
const RECORD: &str = "apollo";
const RECORD_PATH: &str = "missions/apollo.md";
const PLANNED: &str = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nStatus: Planned\n---\n# Apollo\n";
const FLOWN: &str = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nStatus: Flown\n---\n# Apollo\n";
const NOTES: &str = "Crew notes.";
const LOG: &str = "Splashdown logged.";

fn sha(text: &str) -> String {
    dohc_engine_storage::hex_sha256(text.as_bytes())
}

fn key() -> DocKey {
    DocKey::new("ws", "main", RECORD).expect("record key")
}

fn richdoc(markdown: &str) -> Ydoc {
    let doc = Ydoc::wire();
    doc.rewrite_content_to_markdown(ContentKind::Richdoc, markdown)
        .expect("rich document");
    doc
}

fn projected(doc: &Ydoc) -> String {
    doc.project(ContentKind::Richdoc)
        .expect("project the record")
        .content
}

/// `markdown` as a rich document writes it, so a resolution can fold it.
fn md(markdown: &str) -> String {
    projected(&richdoc(markdown))
}

pub(super) fn device(origin: &str) -> (ScratchDir, EngineStore) {
    let (scratch, _path, mut a) = open_store();
    VersionedTextStore::new(&mut a)
        .ensure_main_version("ws", "main", 1, &NoFaults)
        .expect("main version");
    adopt_join_identity(&mut a, "ws", origin, "epoch-1", "stream-1", 1, &NoFaults)
        .expect("device identity");
    a.write_with(&NoFaults, |tx| {
        tx.execute(
            "INSERT INTO sync_relay_push_state VALUES ('ws',?1,-1)",
            [origin],
        )
        .map_err(SyncError::persist)?;
        Ok::<_, SyncError>(())
    })
    .expect("device push state");
    (scratch, a)
}

pub(super) fn a_changes(
    a: &mut EngineStore,
    moment: &str,
    change: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<(), SyncError>,
) {
    a.write_with(&NoFaults, |tx| {
        change(tx)?;
        journal_moment_append_in_tx(tx, "ws", moment)
    })
    .expect("A changes the file");
}

pub(super) fn a_journals(
    a: &mut EngineStore,
    moment: &str,
    change: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<(), SyncError>,
) -> ReplicationEnvelope {
    a_changes(a, moment, change);
    a.read_with(|conn| {
        conn.query_row(
            "SELECT origin_id,origin_seq,payload_json,recorded_at_ms FROM replication_log \
             WHERE workspace_id='ws' AND imported=0 AND op_kind='moment.append' \
               AND json_extract(payload_json,'$.momentId')=?1",
            [moment],
            |row| {
                Ok(ReplicationEnvelope {
                    settlement_admission: None,
                    admitted_author_snapshot: None,
                    workspace_id: "ws".into(),
                    origin_id: row.get(0)?,
                    origin_seq: row.get(1)?,
                    op_kind: "moment.append".into(),
                    payload: serde_json::from_str(&row.get::<_, String>(2)?)
                        .expect("journaled payload"),
                    recorded_at_ms: row.get(3)?,
                    relay_seq: None,
                })
            },
        )
    })
    .expect("A journals the moment")
}

fn a_saves(
    a: &mut EngineStore,
    object: &str,
    path: &str,
    text: &str,
    moment: &str,
    now_ms: i64,
) -> ReplicationEnvelope {
    let input = WriteText {
        workspace_id: "ws".into(),
        version_id: "main".into(),
        object_id: object.into(),
        moment_id: moment.into(),
        path: path.into(),
        text: text.into(),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
    };
    a_journals(a, moment, |tx| {
        dohc_engine_domain::write_text_in_tx(tx, &input).map_err(SyncError::corrupt)?;
        Ok(())
    })
}

fn a_creates_apollo(a: &mut EngineStore, apollo: &str) -> Vec<ReplicationEnvelope> {
    vec![
        a_saves(
            a,
            "missions-schema",
            SCHEMA_PATH,
            SCHEMA,
            "schema-saved",
            10,
        ),
        a_saves(a, RECORD, RECORD_PATH, apollo, "apollo-planned", 20),
    ]
}

/// Pulls `ops` and commits the cursor. Answers whether B still holds work.
fn pull(b: &mut EngineStore, from: i64, ops: &[ReplicationEnvelope], texts: &[&str]) -> bool {
    let leases = LeaseRegistry::new();
    let (client, cursor, holds_work) = pull_leased(b, from, ops, texts, &leases);
    client
        .commit_pull_cursor(b, "ws", &cursor, &NoFaults, &leases, 2_100)
        .expect("commit the pull cursor");
    holds_work
}

/// One pull pass of `ops` at relay position `from`, under `leases`, that
/// stops before it commits its cursor.
fn pull_leased(
    b: &mut EngineStore,
    from: i64,
    ops: &[ReplicationEnvelope],
    texts: &[&str],
    leases: &LeaseRegistry,
) -> (RelaySyncClient<PagedRelay>, RelayCursor, bool) {
    let next = from + ops.len() as i64;
    let mut relay = PagedRelay::new([(
        from,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: ops.to_vec(),
            next_cursor: next,
            has_more: false,
        },
    )]);
    for text in texts {
        relay.blobs.insert(sha(text), text.as_bytes().to_vec());
    }
    let client = RelaySyncClient::new(relay);
    let result = client
        .pull_chat_workspace(
            b,
            &mut WriterDocCache::new(),
            "ws",
            &NoFaults,
            leases,
            2_100,
        )
        .expect("pull");
    let SyncPassOutcome::Complete {
        pending_cursor: Some(cursor),
        holds_work,
        ..
    } = result
    else {
        panic!("{result:?}");
    };
    (client, cursor, holds_work)
}

fn device_b(
    created: &[ReplicationEnvelope],
    apollo: &str,
) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut b) = open_store();
    seed_identity(&mut b);
    VersionedTextStore::new(&mut b)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    pull(&mut b, 0, created, &[SCHEMA, apollo]);
    reconcile(&mut b);
    (scratch, path, b)
}

/// What the desktop runs once a pull completes: bind records and check
/// their fields against their Collection's schema.
fn reconcile(b: &mut EngineStore) {
    b.write_with(&NoFaults, |tx| {
        dohc_engine_domain::reconcile_collections_in_tx(tx, "ws", "main")
    })
    .expect("reconcile Collections");
}

/// B opens Apollo: `doc` seeds it from `file`, then each of `typing` is a
/// paragraph a named typist adds, never settled.
fn b_opens(b: &mut EngineStore, doc: &Ydoc, file: &str, typing: &[&str]) {
    let key = key();
    let mut cache = WriterDocCache::new();
    let marker = MarkerCreation {
        path: Some(RECORD_PATH),
        content_kind: ContentKind::Richdoc,
        regime: Regime::LocalOnly,
    };
    let file_sha = sha(file);
    dohc_engine_collab::record_local_update(
        b,
        &mut cache,
        &key,
        &doc.encode_full_state(),
        LocalAppend {
            marker: Some(marker),
            is_seed: true,
            seed_source_sha256: Some(&file_sha),
            ..Default::default()
        },
        &NoFaults,
        2_000,
        |_tx, _outcome, _sha| Ok(()),
    )
    .expect("seed the record from its file");
    b_types(b, &mut cache, doc, typing, 2_001);
}

fn b_types(b: &mut EngineStore, cache: &mut WriterDocCache, doc: &Ydoc, typing: &[&str], at: i64) {
    let attribution = ChangeAttribution {
        actor_kind: ChangeActorKind::Human,
        on_behalf_of: None,
        depth: 0,
        run: None,
        agent_run_id: None,
    };
    for (index, paragraph) in typing.iter().enumerate() {
        dohc_engine_collab::record_local_update(
            b,
            cache,
            &key(),
            &doc.richdoc_append_paragraph(paragraph),
            LocalAppend {
                marker: Some(MarkerCreation {
                    path: Some(RECORD_PATH),
                    content_kind: ContentKind::Richdoc,
                    regime: Regime::LocalOnly,
                }),
                actor_origin_id: Some("typist"),
                attribution: Some(&attribution),
                ..Default::default()
            },
            &NoFaults,
            at + index as i64,
            |_tx, _outcome, _sha| Ok(()),
        )
        .expect("type into the record");
    }
}

fn device_c_base(b: &mut EngineStore, doc: &Ydoc) -> String {
    let sha = b
        .put_binary_blob(&doc.encode_full_state())
        .expect("base blob");
    let mut base = envelope(
        "device-c",
        0,
        "ydoc.update",
        json!({
            "versionId":"main", "objectId":RECORD, "path":RECORD_PATH,
            "contentKind":"richdoc", "updateBlobSha256":sha, "lineageClaimId":sha,
            "isBaseState":true,
        }),
    );
    base.relay_seq = Some(10);
    assert!(matches!(
        apply_ydoc_envelope(
            b,
            &mut WriterDocCache::new(),
            &base,
            &NoFaults,
            &NoLiveLeases
        )
        .expect("apply the base")
        .primary,
        ApplyDisposition::Applied(_)
    ));
    sha
}

fn hydrate(b: &mut EngineStore, texts: &[&str]) {
    b.write_with(&NoFaults, |tx| {
        for text in texts {
            tx.execute(
                "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha(text), text.len() as i64, text],
            )
            .map_err(SyncError::persist)?;
        }
        Ok::<_, SyncError>(())
    })
    .expect("hydrate text blobs");
}

fn deliver(
    b: &mut EngineStore,
    op: &ReplicationEnvelope,
    leases: &dyn LeaseProbe,
) -> Result<ApplyOutcome<RoutedApply>, SyncError> {
    apply_replication_envelope(b, &mut WriterDocCache::new(), op, &NoFaults, leases)
}

fn assert_conflicts_opened(outcome: ApplyOutcome<RoutedApply>, opened: i64) {
    assert!(
        matches!(
            outcome.primary,
            ApplyDisposition::Applied(ref applied) if applied.conflicts_opened == opened
        ),
        "{outcome:?}"
    );
    assert!(outcome.refusals.is_empty());
}

fn head_text(b: &EngineStore, object: &str) -> Option<String> {
    b.read_with(|conn| {
        conn.query_row(
            "SELECT bl.text FROM snapshots s JOIN blobs bl ON bl.sha256=s.blob_sha256 \
             WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id=?1",
            [object],
            |row| row.get(0),
        )
        .optional()
    })
    .expect("head text")
}

fn open_conflicts(b: &EngineStore) -> Vec<(String, String)> {
    b.read_with(|conn| {
        conn.prepare(
            "SELECT current_blob_sha256,incoming_blob_sha256 FROM conflicts \
             WHERE workspace_id='ws' AND status='open' ORDER BY created_at_ms,conflict_id",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
    })
    .expect("open conflicts")
}

fn count(b: &EngineStore, sql: &str) -> i64 {
    b.read_with(|conn| conn.query_row(sql, [], |row| row.get(0)))
        .expect(sql)
}

fn side_records(b: &EngineStore) -> i64 {
    count(
        b,
        "SELECT COUNT(*) FROM engine_requests WHERE kind='sync-ydoc-conflict-side'",
    )
}

fn resolve(b: &mut EngineStore, resolution: ResolveConflictKind) {
    resolve_named(b, resolution, "apollo-resolved", "apollo-resolution-object");
}

pub(super) fn resolve_named(
    b: &mut EngineStore,
    resolution: ResolveConflictKind,
    name: &str,
    object: &str,
) {
    let conflict_id: String = b
        .read_with(|conn| {
            conn.query_row(
                "SELECT conflict_id FROM conflicts WHERE status='open'",
                [],
                |row| row.get(0),
            )
        })
        .expect("open conflict");
    resolve_reviewed(b, &conflict_id, resolution, None, name, object)
        .expect("resolve the record's conflict");
}

/// Answer `conflict_id` as `review` showed it.
pub(super) fn resolve_reviewed(
    b: &mut EngineStore,
    conflict_id: &str,
    resolution: ResolveConflictKind,
    review: Option<&str>,
    name: &str,
    object: &str,
) -> Result<(), dohc_engine_domain::DomainError> {
    let input = ResolveTextConflict {
        workspace_id: "ws".into(),
        conflict_id: conflict_id.into(),
        resolution,
        object_id: object.into(),
        write_moment_id: name.into(),
        delete_moment_id: format!("{name}-delete"),
        metadata_origin: "sync".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 2_500,
        request_id: None,
        conflict_answer_budget_bytes: usize::MAX,
    };
    let map_error = |error| {
        dohc_engine_domain::DomainError::Storage(dohc_engine_storage::StorageError::corrupt_public(
            error,
        ))
    };
    let still_shows = |tx: &rusqlite::Transaction<'_>,
                       conflict: &mut dohc_engine_domain::TextConflict,
                       id: &str| {
        crate::answer_review_in_tx(tx, conflict, id, input.now_ms)
            .map_err(map_error)?
            .then_some(())
            .ok_or(dohc_engine_domain::DomainError::ConflictStaleTarget)
    };
    let result = VersionedTextStore::new(b).resolve_reviewed_text_conflict_with(
        &input,
        review.map(|id| (id, &still_shows as &dohc_engine_domain::ReviewedAnswer<'_>)),
        &NoFaults,
        |tx, conflict, _| {
            crate::prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict, review.is_some())
                .map_err(map_error)
        },
        |tx, result, prepared| {
            crate::commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result)
                .map(drop)
                .map_err(map_error)
        },
    )?;
    assert_eq!(
        result.conflict.status,
        dohc_engine_domain::ConflictStatus::Resolved
    );
    Ok(())
}

#[test]
fn record_file_edit_conflicts_survive_restart_and_redelivery_once() {
    let (planned, flown) = (md(PLANNED), md(FLOWN));
    for claimed in [false, true] {
        let (_a_scratch, mut a) = device("device-a");
        let created = a_creates_apollo(&mut a, &planned);
        let (_b_scratch, b_path, mut b) = device_b(&created, &planned);
        let replica = richdoc(&planned);
        let claim = if claimed {
            // B types into the claimed lineage, so it holds more than the
            // head A's file continues.
            let claim = device_c_base(&mut b, &replica);
            b_types(&mut b, &mut WriterDocCache::new(), &replica, &[LOG], 2_001);
            Some(claim)
        } else {
            b_opens(&mut b, &replica, &planned, &[NOTES]);
            None
        };
        let current = projected(&replica);

        let flown_op = a_saves(&mut a, RECORD, RECORD_PATH, &flown, "apollo-flown", 30);
        hydrate(&mut b, &[&flown]);
        assert_conflicts_opened(deliver(&mut b, &flown_op, &NoLiveLeases).expect("apply"), 1);
        assert_eq!(open_conflicts(&b), vec![(sha(&current), sha(&flown))]);
        let state = |b: &EngineStore| {
            (
                open_conflicts(b),
                count(b, "SELECT COUNT(*) FROM moments"),
                count(
                    b,
                    "SELECT COUNT(*) FROM ydoc_updates WHERE object_id='apollo'",
                ),
                side_records(b),
                head_text(b, RECORD),
            )
        };
        let decided = state(&b);
        assert_eq!(decided.3, 1);

        drop(b);
        let mut b = EngineStore::open(&b_path, 3_000).expect("restart B");
        let redelivered = deliver(&mut b, &flown_op, &NoLiveLeases).expect("redeliver");
        assert!(
            matches!(redelivered.primary, ApplyDisposition::Skipped),
            "{redelivered:?}"
        );
        assert_eq!(state(&b), decided, "claimed={claimed}");
        assert_eq!(
            read_replication_acked_seq(&b, "ws", "device-a").expect("ack"),
            flown_op.origin_seq
        );

        let Some(claim) = claim else {
            continue;
        };
        assert_eq!(
            dohc_engine_collab::read_marker(&b, &key())
                .expect("marker")
                .expect("the claimed lineage stays")
                .lineage_claim_id
                .as_deref(),
            Some(claim.as_str())
        );
        let delta = replica.richdoc_append_paragraph(NOTES);
        let delta_sha = b.put_binary_blob(&delta).expect("delta blob");
        let mut update = envelope(
            "device-c",
            1,
            "ydoc.update",
            json!({
                "versionId":"main", "objectId":RECORD, "path":RECORD_PATH,
                "contentKind":"richdoc", "updateBlobSha256":delta_sha,
                "lineageClaimId":claim, "isBaseState":false,
            }),
        );
        update.relay_seq = Some(11);
        assert!(matches!(
            apply_ydoc_envelope(
                &mut b,
                &mut WriterDocCache::new(),
                &update,
                &NoFaults,
                &NoLiveLeases
            )
            .expect("apply the replica's edit")
            .primary,
            ApplyDisposition::Applied(_)
        ));
        let edited = projected(&replica);
        assert_eq!(open_conflicts(&b), vec![(sha(&edited), sha(&flown))]);
        assert_eq!(head_text(&b, RECORD), Some(edited));
    }
}

fn waiting(b: &EngineStore) -> Vec<(String, String, i64)> {
    let ids: Vec<String> = b
        .read_with(|conn| {
            conn.prepare(
                "SELECT conflict_id FROM conflicts WHERE workspace_id='ws' AND status='open' \
                 ORDER BY created_at_ms,conflict_id",
            )?
            .query_map([], |row| row.get(0))?
            .collect()
        })
        .expect("open conflict ids");
    let ids = ids.iter().map(String::as_str).collect::<Vec<_>>();
    let mut found = crate::waiting_versions(b, "ws", &ids).expect("waiting versions");
    ids.iter()
        .filter_map(|id| found.remove(*id))
        .map(|held| (held.object_id, held.origin_id, held.origin_seq))
        .collect()
}

// A plain file outside the Collection, unrelated to Apollo.
const PACKING: &str = "packing";
const PACKING_PATH: &str = "trip/packing.md";
const PACKING_TEXT: &str = "# Packing\n";

fn moments(b: &EngineStore, moment: &str) -> i64 {
    b.read_with(|conn| {
        conn.query_row(
            "SELECT COUNT(*) FROM moments WHERE moment_id=?1",
            [moment],
            |row| row.get(0),
        )
    })
    .expect("moments")
}

/// D, which has not seen A's save, edits Apollo while B holds Apollo's
/// conflict open, then saves an unrelated file. D's Apollo save waits for
/// the person to resolve; the unrelated file should not wait with it.
#[test]
fn a_save_waiting_on_a_conflict_holds_back_only_its_file() {
    let (planned, flown) = (md(PLANNED), md(FLOWN));
    let splashed = format!("{flown}\nSplashed down.\n");
    let (_a_scratch, mut a) = device("device-a");
    let created = a_creates_apollo(&mut a, &planned);
    let (_d_scratch, mut d) = device("device-d");
    hydrate(&mut d, &[SCHEMA, &planned]);
    for op in &created {
        deliver(&mut d, op, &NoLiveLeases).expect("D pulls A's record");
    }
    let (_b_scratch, b_path, mut b) = device_b(&created, &planned);
    b_opens(&mut b, &richdoc(&planned), &planned, &[NOTES]);
    let flown_op = a_saves(&mut a, RECORD, RECORD_PATH, &flown, "apollo-flown", 30);
    pull(&mut b, 2, std::slice::from_ref(&flown_op), &[&flown]);
    assert_eq!(open_conflicts(&b).len(), 1, "B holds Apollo's conflict");

    let splashed_op = a_saves(
        &mut d,
        RECORD,
        RECORD_PATH,
        &splashed,
        "apollo-splashed",
        50,
    );
    let packing_op = a_saves(
        &mut d,
        PACKING,
        PACKING_PATH,
        PACKING_TEXT,
        "packing-saved",
        60,
    );
    assert_eq!(packing_op.origin_seq, splashed_op.origin_seq + 1);
    let ops = [splashed_op.clone(), packing_op.clone()];
    let texts = [splashed.as_str(), PACKING_TEXT];
    let ack = |b: &EngineStore| read_replication_acked_seq(b, "ws", "device-d").expect("D's ack");

    // B stops after applying the pull and before it commits its cursor, so
    // the relay hands the same page again after B restarts.
    let leases = LeaseRegistry::new();
    let _ = pull_leased(&mut b, 3, &ops, &texts, &leases);
    assert_eq!(
        head_text(&b, PACKING),
        Some(PACKING_TEXT.to_owned()),
        "the first pass applies D's unrelated file"
    );
    // B edits Packing locally, so applying D's save again would overwrite it.
    let edited = "# Packing\nTent.\n";
    a_saves(
        &mut b,
        PACKING,
        PACKING_PATH,
        edited,
        "packing-edited-on-b",
        2_200,
    );
    drop(b);
    let mut b = EngineStore::open(&b_path, 3_000).expect("restart B");
    assert!(
        pull(&mut b, 3, &ops, &texts),
        "the pull says D's Apollo save waits"
    );

    let held = vec![(
        RECORD.to_owned(),
        "device-d".to_owned(),
        splashed_op.origin_seq,
    )];
    assert_eq!(waiting(&b), held, "D's Apollo save waits on the conflict");
    assert_eq!(moments(&b, "apollo-splashed"), 0);
    assert_eq!(
        head_text(&b, PACKING),
        Some(edited.to_owned()),
        "redelivery does not apply D's file again over B's edit"
    );
    assert_eq!(moments(&b, "packing-saved"), 1);
    assert!(ack(&b) < splashed_op.origin_seq);

    // Resolving frees D's Apollo save, which then meets the resolved head.
    resolve(&mut b, ResolveConflictKind::KeepCurrent);
    drop(b);
    let mut b = EngineStore::open(&b_path, 3_000).expect("restart B");
    assert!(
        !pull(&mut b, 5, &[], &[]),
        "the pull says nothing is left to apply"
    );
    assert_eq!(ack(&b), packing_op.origin_seq, "D's work is all in");
    assert_eq!(moments(&b, "apollo-splashed"), 1);
    assert_eq!(moments(&b, "packing-saved"), 1);
    assert!(waiting(&b).is_empty());
    assert!(
        !crate::deferred::has_unapplied(&b, "ws").expect("retained work"),
        "nothing retained is left to apply"
    );
    assert_eq!(
        open_conflicts(&b).len(),
        1,
        "D's save meets B's resolved head"
    );
    resolve_named(
        &mut b,
        ResolveConflictKind::ApplyIncoming,
        "apollo-resolved-again",
        "apollo-again-object",
    );
    assert!(open_conflicts(&b).is_empty());
    assert_eq!(head_text(&b, RECORD), Some(splashed.clone()));
    assert_eq!(head_text(&d, RECORD), Some(splashed));
    assert_eq!(head_text(&b, PACKING), Some(edited.to_owned()));
}

/// A crash after B retains D's waiting Apollo save, inside the commit of
/// D's next file, loses nothing and applies nothing twice.
#[test]
fn a_crash_between_a_held_save_and_the_next_file_loses_nothing() {
    let (planned, flown) = (md(PLANNED), md(FLOWN));
    let splashed = format!("{flown}\nSplashed down.\n");
    let (_a_scratch, mut a) = device("device-a");
    let created = a_creates_apollo(&mut a, &planned);
    let (_d_scratch, mut d) = device("device-d");
    hydrate(&mut d, &[SCHEMA, &planned]);
    for op in &created {
        deliver(&mut d, op, &NoLiveLeases).expect("D pulls A's record");
    }
    let (_b_scratch, b_path, mut b) = device_b(&created, &planned);
    b_opens(&mut b, &richdoc(&planned), &planned, &[NOTES]);
    let flown_op = a_saves(&mut a, RECORD, RECORD_PATH, &flown, "apollo-flown", 30);
    pull(&mut b, 2, std::slice::from_ref(&flown_op), &[&flown]);
    let splashed_op = a_saves(
        &mut d,
        RECORD,
        RECORD_PATH,
        &splashed,
        "apollo-splashed",
        50,
    );
    let packing_op = a_saves(
        &mut d,
        PACKING,
        PACKING_PATH,
        PACKING_TEXT,
        "packing-saved",
        60,
    );
    let ops = vec![splashed_op.clone(), packing_op.clone()];

    let mut relay = PagedRelay::new([(
        3,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: ops.clone(),
            next_cursor: 5,
            has_more: false,
        },
    )]);
    for text in [splashed.as_str(), PACKING_TEXT] {
        relay.blobs.insert(sha(text), text.as_bytes().to_vec());
    }
    let crash = ScriptedFaults::crash_at(FaultPoint::SyncBeforeApplyCommit);
    let result = RelaySyncClient::new(relay).pull_chat_workspace(
        &mut b,
        &mut WriterDocCache::new(),
        "ws",
        crash.as_ref(),
        &LeaseRegistry::new(),
        2_100,
    );
    assert!(crash.fired() && result.is_err(), "{result:?}");
    let retained = |b: &EngineStore| count(b, "SELECT COUNT(*) FROM relay_deferred_ops");
    assert_eq!(
        retained(&b),
        1,
        "the Apollo save was retained before the crash"
    );
    assert_eq!(
        head_text(&b, PACKING),
        None,
        "the crash rolled the next file back"
    );

    drop(b);
    let mut b = EngineStore::open(&b_path, 3_000).expect("restart B");
    pull(&mut b, 3, &ops, &[&splashed, PACKING_TEXT]);
    assert_eq!(head_text(&b, PACKING), Some(PACKING_TEXT.to_owned()));
    assert_eq!(moments(&b, "packing-saved"), 1);
    assert_eq!(moments(&b, "apollo-splashed"), 0);
    assert_eq!(retained(&b), 1);
    assert_eq!(
        waiting(&b),
        vec![(
            RECORD.to_owned(),
            "device-d".to_owned(),
            splashed_op.origin_seq
        )]
    );
    resolve(&mut b, ResolveConflictKind::KeepCurrent);
    pull(&mut b, 5, &[], &[]);
    assert_eq!(
        read_replication_acked_seq(&b, "ws", "device-d").expect("ack"),
        packing_op.origin_seq
    );
    assert_eq!(moments(&b, "apollo-splashed"), 1);
    assert_eq!(moments(&b, "packing-saved"), 1);
}

/// B with Apollo in conflict, and D's later save of Apollo, which waits there
/// with everything D recorded after it. The relay's next place is 4.
struct Waiting {
    b: EngineStore,
    save: ReplicationEnvelope,
    saved: String,
    next: i64,
    _scratch: ScratchDir,
}

impl Waiting {
    fn new() -> Self {
        let (planned, flown) = (md(PLANNED), md(FLOWN));
        let saved = format!("{flown}\nSplashed down.\n");
        let (_a_scratch, mut a) = device("device-a");
        let created = a_creates_apollo(&mut a, &planned);
        let (_d_scratch, mut d) = device("device-d");
        hydrate(&mut d, &[SCHEMA, &planned]);
        for op in &created {
            deliver(&mut d, op, &NoLiveLeases).expect("D pulls A's record");
        }
        let (scratch, _path, mut b) = device_b(&created, &planned);
        seed_owner_account(&mut b, "owner");
        imported_chat_fixture(&mut b, "peer");
        b_opens(&mut b, &richdoc(&planned), &planned, &[NOTES]);
        let flown_op = a_saves(&mut a, RECORD, RECORD_PATH, &flown, "apollo-flown", 30);
        pull(&mut b, 2, std::slice::from_ref(&flown_op), &[&flown]);
        let save = a_saves(&mut d, RECORD, RECORD_PATH, &saved, "apollo-splashed", 50);
        Self {
            b,
            save,
            saved,
            next: 4,
            _scratch: scratch,
        }
    }

    /// D's nth record after its save.
    fn d_record(&self, nth: i64, mut op: ReplicationEnvelope) -> ReplicationEnvelope {
        op.origin_id.clone_from(&self.save.origin_id);
        op.origin_seq = self.save.origin_seq + nth;
        op
    }

    /// Pulls one page in relay order, each record with the time it was made,
    /// which is the order the page applies in. Answers whether work waits.
    fn pull(&mut self, page: Vec<(i64, ReplicationEnvelope)>) -> bool {
        let from = self.next - 1;
        let ops = self.in_relay_order(page);
        self.next += i64::try_from(ops.len()).unwrap();
        pull(&mut self.b, from, &ops, &[&self.saved])
    }

    /// Applies a page as a dohc that keeps no relay places did, and stops
    /// before it commits its cursor, so the relay hands the page again.
    fn pull_before_the_update(&mut self, page: Vec<(i64, ReplicationEnvelope)>) {
        let ops = self.in_relay_order(page);
        let leases = LeaseRegistry::new();
        let _ = pull_leased(&mut self.b, self.next - 1, &ops, &[&self.saved], &leases);
        self.b
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(
                    "UPDATE chat_pending_replication SET relay_seq = NULL; \
                     UPDATE chat_messages SET relay_seq = NULL;",
                )
                .map_err(SyncError::persist)
            })
            .expect("forget the relay's places");
    }

    fn in_relay_order(&self, page: Vec<(i64, ReplicationEnvelope)>) -> Vec<ReplicationEnvelope> {
        (self.next..)
            .zip(page)
            .map(|(relay_seq, (made_at_ms, mut op))| {
                op.relay_seq = Some(relay_seq);
                op.recorded_at_ms = made_at_ms;
                op
            })
            .collect()
    }

    /// Resolves Apollo, so what D recorded applies with the next page.
    fn resolve(&mut self) {
        resolve(&mut self.b, ResolveConflictKind::KeepCurrent);
    }
}

/// A read waits with D's Apollo save, or for a message that does. The relay
/// took a message with an earlier time after it, so whoever made the read had
/// not seen that one.
#[test]
fn a_read_that_waited_leaves_a_later_message_unread() {
    for (read_waits_itself, updates) in [(true, false), (false, false), (false, true)] {
        let mut home = Waiting::new();
        let newer = post("ana-phone", 0, "newer", 2_000);
        let mark = read("my-laptop", 0, (2_000, "newer"), &[]);
        let (newer, mark) = if read_waits_itself {
            (newer, home.d_record(1, mark))
        } else {
            (home.d_record(1, newer), mark)
        };
        let page = vec![
            (50, home.save.clone()),
            (60, post("ana-laptop", 0, "seen", 1_500)),
            (70, newer),
            (80, mark),
            // Written offline, so its record is the oldest of the page.
            (1, post("cy-laptop", 0, "late", 1_000)),
        ];
        if updates {
            home.pull_before_the_update(page.clone());
        }
        assert!(home.pull(page), "D's work waits");
        assert_eq!(account_thread_mark(&home.b, "thread-imported"), None);

        home.resolve();
        assert!(!home.pull(Vec::new()), "nothing waits");
        assert_eq!(
            account_thread_mark(&home.b, "thread-imported"),
            Some((2_000, "newer".to_owned()))
        );
        assert_eq!(unread(&mut home.b).0, 1, "only the later message");
    }
}

/// The message a read names waits for its thread, which D made and which waits
/// with D's save. The read arrives once nothing holds it.
#[test]
fn a_read_through_a_message_that_waited_leaves_a_later_one_unread() {
    let seen = in_thread(post("ana-laptop", 0, "seen", 2_000));
    let mut deleted = seen.clone();
    deleted.op_kind = "chat.message.tombstone".to_owned();
    deleted.payload["deletedAtMs"] = json!(2_500);
    let deleted_payload = deleted.payload.as_object_mut().unwrap();
    deleted_payload.remove("body");
    // A field this dohc doesn't know, with a name a read record uses.
    let mut odd = seen.clone();
    odd.payload["lastReadMessageId"] = json!("other");
    for (what, seen, updates) in [
        ("a message", seen.clone(), false),
        ("one pulled before the update", seen, true),
        ("a deleted one", deleted, false),
        ("one with an unknown field", odd, false),
    ] {
        let mut home = Waiting::new();
        let thread = home.d_record(1, second_thread());
        let page = vec![
            (50, home.save.clone()),
            (51, thread),
            (60, seen),
            (61, read("my-laptop", 0, (20, "message-imported"), &[])),
        ];
        if updates {
            home.pull_before_the_update(page.clone());
        }
        assert!(home.pull(page), "D's work waits");
        assert_eq!(unread(&mut home.b).0, 0, "{what}");

        home.resolve();
        let page = vec![
            (80, in_thread(read("my-laptop", 1, (2_000, "seen"), &[]))),
            (70, in_thread(post("cy-laptop", 0, "late", 1_000))),
        ];
        assert!(!home.pull(page), "nothing waits");
        assert_eq!(
            account_thread_mark(&home.b, "thread-2"),
            Some((2_000, "seen".to_owned())),
            "{what}"
        );
        assert_eq!(unread(&mut home.b).0, 1, "only the later message: {what}");
    }
}

/// The owner posts after a late message they had not seen. Their post reads
/// the thread through itself and names no late message. An earlier read that
/// still waits, or applies with it, shows that the message was late.
#[test]
fn a_post_after_a_read_that_waits_leaves_a_late_message_unread() {
    for (pages, resolves_first) in [(1, true), (1, false), (2, true), (2, false)] {
        let mut home = Waiting::new();
        let seen = home.d_record(1, post("ana-laptop", 0, "seen", 2_000));
        let page = vec![
            (50, home.save.clone()),
            (60, seen),
            (70, read("my-laptop", 0, (2_000, "seen"), &[])),
        ];
        assert!(home.pull(page), "D's work waits");
        let late = (80, post("cy-laptop", 0, "late", 1_000));
        let mut mine = post("my-phone", 0, "mine", 3_000);
        mine.payload["authorUserId"] = json!("owner");
        let posted = [(90, mine), (91, read("my-phone", 1, (3_000, "mine"), &[]))];
        if resolves_first {
            home.resolve();
        }
        if pages == 1 {
            home.pull(std::iter::once(late).chain(posted).collect());
        } else {
            home.pull(vec![late]);
            home.pull(posted.into());
        }
        if !resolves_first {
            home.resolve();
        }
        assert!(!home.pull(Vec::new()), "nothing waits");
        assert_eq!(
            account_thread_mark(&home.b, "thread-imported"),
            Some((3_000, "mine".to_owned()))
        );
        assert_eq!(
            unread(&mut home.b).0,
            1,
            "only the late message: {pages} pages, resolves first: {resolves_first}"
        );
    }
}

/// Many reads can wait while a thread grows. What each one read counts only
/// in the page it applies in, so the pages in between stay small.
#[test]
fn reads_that_wait_carry_only_what_their_page_needs() {
    for posts_wait in [false, true] {
        let mut home = Waiting::new();
        let mut page = vec![(50, home.save.clone())];
        let mut seq = 0;
        for n in 0..20 {
            let id = format!("message-{n}");
            let mut message = post("ana-laptop", n, &id, 1_000 + n);
            if posts_wait {
                seq += 1;
                message = home.d_record(seq, message);
            }
            page.push((60 + n, message));
            seq += 1;
            let mark = read("my-laptop", 0, (1_000 + n, id.as_str()), &[]);
            page.push((60 + n, home.d_record(seq, mark)));
        }
        page.push((1, post("cy-laptop", 0, "late", 500)));
        let names_it = read("my-laptop", 0, (1_019, "message-19"), &["late"]);
        page.push((90, home.d_record(seq + 1, names_it)));
        let held = |kinds: &[&str]| -> Vec<_> {
            home.in_relay_order(page.clone())
                .into_iter()
                .filter(|op| op.origin_id == home.save.origin_id)
                .filter(|op| kinds.contains(&op.op_kind.as_str()))
                .collect()
        };
        let (reads, all) = (
            held(&["chat.thread.read.set"]),
            held(&["chat.thread.read.set", "chat.message.append"]),
        );
        assert!(home.pull(page), "D's work waits");
        // Every read is of the posts up to its own, and the last names the
        // late one too. Posts stored already need nothing more.
        let everything = if posts_wait { 20 * 21 / 2 + 20 + 1 } else { 1 };
        for (what, rejoins, expected) in [
            ("nothing rejoins", Vec::new(), 0),
            ("the reads rejoin", reads, 1),
            ("everything rejoins", all, everything),
        ] {
            let reads = crate::page_reads::of(&home.b, "ws", "device-b", &rejoins).unwrap();
            let carried: usize = reads.marks.iter().map(|mark| mark.read.len()).sum();
            assert_eq!(carried, expected, "posts wait: {posts_wait}, {what}");
            let late: Vec<&str> = reads.late.values().flatten().map(|id| &**id).collect();
            assert_eq!(late, ["late"], "posts wait: {posts_wait}, {what}");
        }
    }
}
