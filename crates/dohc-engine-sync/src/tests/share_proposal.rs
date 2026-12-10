use super::*;

/// A share-view store with an identity, a main version, and the blobs a
/// proposed change names. `seed_identity` journals the origin's op 0, so the
/// first moment below lands at origin_seq 1.
pub(super) fn proposal_fixture(texts: &[&str]) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    for text in texts {
        seed_blob(&mut engine, text);
    }
    (scratch, path, engine)
}

fn seed_blob(engine: &mut EngineStore, text: &str) -> String {
    let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha, text.len() as i64, text],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .expect("seed blob");
    sha
}

/// A `moment.append` payload shaped the way this replica's own journal writes
/// one (`outbound.rs`), carrying the fields the proposal scan reads.
pub(super) fn local_moment_payload(
    moment_id: &str,
    object_id: &str,
    operation: &str,
    before: Option<(&str, &str)>,
    after_path: &str,
    after_text: &str,
) -> serde_json::Value {
    let mut payload = json!({
        "momentId": moment_id,
        "versionId": "main",
        "objectId": object_id,
        "objectCreatedAtMs": 1,
        "path": after_path,
        "recordedAtMs": 2_000,
        "operation": operation,
        "payloadBeforeBlobSha256": null,
        "payloadBeforePath": null,
        "payloadAfterBlobSha256": dohc_engine_storage::hex_sha256(after_text.as_bytes()),
        "payloadAfterPath": after_path,
        "payloadAfterContentKind": "text",
        "payloadAfterByteLength": after_text.len() as i64,
        "metadata": {"origin": "local-file"},
        "beforePresent": "null",
    });
    if let Some((before_path, before_text)) = before {
        payload["payloadBeforePath"] = json!(before_path);
        payload["payloadBeforeBlobSha256"] =
            json!(dohc_engine_storage::hex_sha256(before_text.as_bytes()));
        payload["beforePath"] = json!(before_path);
        payload["beforePresent"] = json!("present");
    }
    payload
}

pub(super) fn journal_local_moment(
    engine: &mut EngineStore,
    payload: &serde_json::Value,
    at_ms: i64,
) {
    journal_local_replication_op(
        engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "moment.append",
        payload,
        at_ms,
        &NoFaults,
    )
    .expect("journal moment");
}

pub(super) fn proposal_grant(access: crate::ShareAccess) -> ShareGrant {
    ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(vec!["shared/docs".to_owned()]),
        version_id: None,
        access,
    }
}

fn proposal_scan_position(engine: &EngineStore, share_id: &str) -> Option<i64> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT scanned_seq FROM share_proposal_push_state \
                 WHERE workspace_id='ws' AND share_id=?1",
                [share_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)
        })
        .expect("scan position")
}

#[test]
fn share_proposal_submit_offers_nothing_below_edit_level() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["v1"]);
    journal_local_moment(
        &mut engine,
        &local_moment_payload("m-1", "object-a", "write", None, "shared/docs/a.md", "v1"),
        1_001,
    );

    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    for (access, expected) in [
        (crate::ShareAccess::View, 0_usize),
        (crate::ShareAccess::Comment, 0),
        (crate::ShareAccess::Edit, 1),
    ] {
        let outcome = client
            .submit_share_proposal(
                &mut engine,
                "ws",
                &format!("share-{access:?}"),
                &proposal_grant(access),
                "submit-1",
                &NoFaults,
                0,
            )
            .expect("submit");
        assert_eq!(
            outcome.submitted, expected,
            "the pinned level must decide whether this replica offers a change ({access:?})",
        );
        assert_eq!(
            outcome.proposal_id.is_some(),
            expected > 0,
            "a submit that offered nothing must name no proposal ({access:?})",
        );
        if expected == 0 {
            assert!(
                client
                    .transport()
                    .proposal_calls
                    .lock()
                    .expect("calls")
                    .is_empty(),
                "a share below edit level must not contact the relay at all ({access:?})",
            );
        }
    }
    assert_eq!(
        client
            .transport()
            .proposal_calls
            .lock()
            .expect("calls")
            .last()
            .map(String::as_str),
        Some("submit"),
        "an edit-level share submits",
    );
}

/// The same containment rule the inbound boundary applies, read outbound: a
/// local moment naming a path the grant does not cover is not this share's to
/// offer.
#[test]
fn share_proposal_submit_keeps_changes_inside_the_grant() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["inside", "outside"]);
    journal_local_moment(
        &mut engine,
        &local_moment_payload(
            "m-in",
            "object-in",
            "write",
            None,
            "shared/docs/in.md",
            "inside",
        ),
        1_001,
    );
    journal_local_moment(
        &mut engine,
        &local_moment_payload(
            "m-out",
            "object-out",
            "write",
            None,
            "other/out.md",
            "outside",
        ),
        1_002,
    );

    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let outcome = client
        .submit_share_proposal(
            &mut engine,
            "ws",
            "share-grant",
            &proposal_grant(crate::ShareAccess::Edit),
            "submit-1",
            &NoFaults,
            0,
        )
        .expect("submit");
    assert_eq!(
        outcome.submitted, 1,
        "a change to a file outside the grant must not be offered",
    );
    let submits = client.transport().proposal_submits.lock().expect("submits");
    let ops = &submits.first().expect("one submit").ops;
    assert_eq!(
        ops.iter()
            .filter_map(|op| op.after_path.as_deref())
            .collect::<Vec<_>>(),
        vec!["shared/docs/in.md"],
        "only the in-grant file may be named on the wire",
    );
    assert!(
        client
            .transport()
            .proposal_calls
            .lock()
            .expect("calls")
            .iter()
            .all(|call| call != &format!("blob:{}", dohc_engine_storage::hex_sha256(b"outside"))),
        "an out-of-grant file's content must never be uploaded to the granter",
    );
}

fn journal_numbered_write(engine: &mut EngineStore, index: usize, at_ms: i64) {
    let text = format!("v{index}");
    seed_blob(engine, &text);
    journal_local_moment(
        engine,
        &local_moment_payload(
            &format!("m-{index}-{at_ms}"),
            &format!("object-{index}"),
            "write",
            None,
            &format!("shared/docs/{index}.md"),
            &text,
        ),
        at_ms,
    );
}

/// One submit is one batch and one relay transaction, so it carries at most
/// the batch the relay accepts. The BOUND stops the scan; it must never refuse
/// the submit, because the changes are net-per-file and accumulate — a refusal
/// re-collects the same over-limit set on every later press, and there is
/// nothing the recipient can do to make it smaller.
#[test]
fn share_proposal_submit_sends_a_bounded_batch_and_then_the_rest() {
    let (_scratch, _path, mut engine) = proposal_fixture(&[]);
    let over_limit = crate::MAX_SHARE_PROPOSAL_OPS + 2;
    for index in 0..over_limit {
        journal_numbered_write(&mut engine, index, 1_001 + index as i64);
    }

    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let first = client
        .submit_share_proposal(
            &mut engine,
            "ws",
            "share-over-limit",
            &proposal_grant(crate::ShareAccess::Edit),
            "submit-1",
            &NoFaults,
            0,
        )
        .expect("an over-limit recipient must still be able to send");
    assert_eq!(
        first.submitted,
        crate::MAX_SHARE_PROPOSAL_OPS,
        "one submit carries at most the batch the relay accepts",
    );
    assert!(
        first.more_pending,
        "a submit that left changes behind must say so, or the recipient \
         has no reason to press again",
    );

    let second = client
        .submit_share_proposal(
            &mut engine,
            "ws",
            "share-over-limit",
            &proposal_grant(crate::ShareAccess::Edit),
            "submit-2",
            &NoFaults,
            0,
        )
        .expect("second submit");
    assert_eq!(
        second.submitted,
        over_limit - crate::MAX_SHARE_PROPOSAL_OPS,
        "the changes the bound held back must travel in the next submit",
    );
    assert!(
        !second.more_pending,
        "a submit that emptied the window must not ask for another",
    );

    let submits = client.transport().proposal_submits.lock().expect("submits");
    let offered = submits
        .iter()
        .flat_map(|submit| submit.ops.iter())
        .filter_map(|op| op.after_path.clone())
        .collect::<Vec<_>>();
    let distinct = offered.iter().cloned().collect::<BTreeSet<_>>();
    assert_eq!(
        (offered.len(), distinct.len()),
        (over_limit, over_limit),
        "across the two submits every file must reach the granter exactly once",
    );
}

/// The submit bound is one number enforced in two places: this scan stops at
/// it, and the relay route refuses past it. Two copies that drift give a
/// recipient a scan that collects more than the relay will take, and every
/// submit then fails on a number nobody can see from here.
#[test]
fn the_submit_bound_matches_the_relay_contract() {
    let source = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/security-contract/src/shareProposalBound.ts"),
    )
    .expect("the relay's own copy of the submit bound");
    let declared = source
        .split("export const MAX_SHARE_PROPOSAL_OPS =")
        .nth(1)
        .and_then(|rest| rest.split(';').next())
        .map(str::trim)
        .and_then(|value| value.replace('_', "").parse::<usize>().ok())
        .expect("MAX_SHARE_PROPOSAL_OPS is declared as a plain integer");
    assert_eq!(
        declared,
        crate::MAX_SHARE_PROPOSAL_OPS,
        "a scan bound above the relay's own bound makes every large submit fail",
    );
}

/// The submit bound and the replication page size are different numbers for
/// different things. Collapsing them re-couples one user act to a paging size,
/// which is how the bound came to sit inside measured healthy work.
/// Checked when this crate's TEST TARGET compiles — this module is
/// `cfg(test)`, so the assertion is evaluated by `cargo test`/`nextest`
/// builds rather than by a plain `cargo build`. The gate compiles the tests,
/// so a violation fails the gate before any test runs. It is a const
/// assertion because the relationship between two constants is a fact about
/// the constants, not about any run.
const _: () = assert!(
    crate::MAX_SHARE_PROPOSAL_OPS > crate::MAX_PUSH_OPS_PER_BATCH,
    "a submit bounded by the page size rejects a week of ordinary work",
);

#[test]
fn share_proposal_submit_never_offers_a_pulled_granter_change_back() {
    let (_scratch, _path, mut engine) = proposal_fixture(&["mine"]);
    let granter_bytes = b"the granter wrote this".to_vec();
    let granter_sha = dohc_engine_storage::hex_sha256(&granter_bytes);
    let client = RelaySyncClient::new(
        PagedShareRelay::new(
            [],
            [(
                0,
                ShareViewResponse {
                    reach_signatures: None,
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: vec![ShareReplicationEnvelope {
                        origin_id: "granter".to_owned(),
                        origin_seq: 0,
                        op_kind: "moment.append".to_owned(),
                        payload: json!({
                            "versionId": "main",
                            "operation": "write",
                            "path": "shared/docs/granter.md",
                            "payloadAfterPath": "shared/docs/granter.md",
                            "payloadAfterBlobSha256": granter_sha,
                            "payloadAfterContentKind": "text",
                        }),
                        recorded_at_ms: 1_500,
                    }],
                    next_cursor: 1,
                    has_more: false,
                },
            )],
        )
        .with_view_blobs([(granter_sha.clone(), granter_bytes)]),
    );
    let granted = proposal_grant(crate::ShareAccess::Edit);
    let pulled = client
        .pull_share_view(&mut engine, "ws", "share-echo", &granted, &NoFaults)
        .expect("pull");
    assert_eq!(
        (pulled.fetched, pulled.applied),
        (1, 1),
        "the granter's change must LAND locally, or this test proves nothing",
    );
    // A local edit to a different file, so an empty offer cannot pass this
    // test by the scan being broken.
    journal_local_moment(
        &mut engine,
        &local_moment_payload(
            "m-mine",
            "object-mine",
            "write",
            None,
            "shared/docs/mine.md",
            "mine",
        ),
        9_001,
    );

    let outcome = client
        .submit_share_proposal(
            &mut engine,
            "ws",
            "share-echo",
            &granted,
            "submit-1",
            &NoFaults,
            0,
        )
        .expect("submit");
    assert_eq!(
        outcome.submitted, 1,
        "a pulled granter change must not join this replica's own offer",
    );
    let submits = client.transport().proposal_submits.lock().expect("submits");
    assert_eq!(
        submits
            .iter()
            .flat_map(|submit| submit.ops.iter())
            .filter_map(|op| op.after_path.as_deref())
            .collect::<Vec<_>>(),
        vec!["shared/docs/mine.md"],
        "the granter's own path must never be named back to the granter",
    );
    assert!(
        !client
            .transport()
            .proposal_calls
            .lock()
            .expect("calls")
            .contains(&format!("blob:{granter_sha}")),
        "the granter's own content must not be uploaded back to the granter",
    );
}

fn granter_fixture() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    seed_granter_lineage(&mut engine);
    (scratch, path, engine)
}

fn seed_granter_lineage(engine: &mut EngineStore) {
    seed_blob(engine, "v0");
    seed_blob(engine, "v1");
    seed_blob(engine, "v2");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws','granter-object',1)",
                [],
            )
            .map_err(SyncError::persist)?;
            for (order, moment_id, text) in [(0_i64, "granter-m0", "v0"), (1, "granter-m1", "v1")] {
                tx.execute(
                    "INSERT INTO moments (
                       workspace_id,moment_order,moment_id,version_id,object_id,path,
                       recorded_at_ms,operation,after_blob_sha256,before_present,
                       metadata_origin,after_content_kind
                     ) VALUES ('ws',?1,?2,'main','granter-object','shared/docs/a.md',?3,
                               'write',?4,1,'api','text')",
                    params![
                        order,
                        moment_id,
                        100 + order,
                        dohc_engine_storage::hex_sha256(text.as_bytes())
                    ],
                )
                .map_err(SyncError::persist)?;
            }
            tx.execute(
                "INSERT INTO snapshots \
                 (workspace_id,version_id,object_id,path,blob_sha256,updated_at_ms,\
                  latest_moment_id,metadata_origin,content_kind,binary_sha256) \
                 VALUES ('ws','main','granter-object','shared/docs/a.md',?1,101,\
                         'granter-m1','api','text',NULL)",
                params![dohc_engine_storage::hex_sha256(b"v1")],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
                 VALUES ('ws','main','shared/docs/a.md','granter-object')",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .expect("seed granter lineage");
}

/// The moment the relay builds at accept, with the base rewritten to the
/// granter's own moment (decision 5).
fn accepted_change_payload(
    base_moment_id: &str,
    base_text: &str,
    after_text: &str,
) -> serde_json::Value {
    json!({
        "momentId": "relay-minted-moment",
        "versionId": "main",
        "objectId": "granter-object",
        "objectCreatedAtMs": 1,
        "path": "shared/docs/a.md",
        "recordedAtMs": 3_000,
        "operation": "write",
        "payloadBeforeBlobSha256": dohc_engine_storage::hex_sha256(base_text.as_bytes()),
        "payloadBeforePath": "shared/docs/a.md",
        "payloadAfterBlobSha256": dohc_engine_storage::hex_sha256(after_text.as_bytes()),
        "payloadAfterPath": "shared/docs/a.md",
        "payloadAfterContentKind": "text",
        "payloadAfterByteLength": after_text.len() as i64,
        "metadata": {
            "origin": "sync",
            "summary": "Accepted changes from alex@example.com",
            "correlationId": null,
        },
        "beforePresent": "present",
        "beforeObjectId": "granter-object",
        "beforeVersionId": "main",
        "beforePath": "shared/docs/a.md",
        "beforeBlobSha256": dohc_engine_storage::hex_sha256(base_text.as_bytes()),
        "beforeContentKind": "text",
        "beforeByteLength": base_text.len() as i64,
        "beforeUpdatedAtMs": 100,
        "beforeLatestMomentId": base_moment_id,
    })
}

fn apply_accepted_change(
    engine: &mut EngineStore,
    payload: serde_json::Value,
) -> MomentApplyResult {
    let operation = envelope("relay:share-member:recipient", 0, "moment.append", payload);
    match apply_moment_envelope_detailed(
        engine,
        &operation,
        &NoFaults,
        &NoLiveLeases,
        &dohc_engine_collab::live_update_application::ReleasedTails::default(),
    )
    .expect("accepted change applies")
    {
        ApplyOutcome {
            primary: ApplyDisposition::Applied(result),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() => result,
        other => panic!("accepted change must apply: {other:?}"),
    }
}

#[test]
fn an_accepted_change_on_a_stale_base_opens_one_conflict_against_that_base() {
    let (_scratch, _path, mut engine) = granter_fixture();

    let result = apply_accepted_change(
        &mut engine,
        accepted_change_payload("granter-m0", "v0", "v2"),
    );
    assert_eq!(
        result.conflicts_opened, 1,
        "a drifted file must open exactly one conflict, never overwrite",
    );
    let base: (String, String, String) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT base_latest_moment_id,base_blob_sha256,current_blob_sha256 \
                 FROM conflicts WHERE workspace_id='ws' AND status='open'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("conflict row");
    assert_eq!(
        base,
        (
            "granter-m0".to_owned(),
            dohc_engine_storage::hex_sha256(b"v0"),
            dohc_engine_storage::hex_sha256(b"v1")
        ),
        "the conflict's base must be the OLDER granter moment the recipient read, \
         with the granter's current content on the other side",
    );
    let head: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT blob_sha256 FROM snapshots \
                 WHERE workspace_id='ws' AND version_id='main' AND object_id='granter-object'",
                [],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("head");
    assert_eq!(
        head,
        dohc_engine_storage::hex_sha256(b"v1"),
        "a conflicted accept must leave the granter's content untouched",
    );
}

#[test]
fn proposal_never_uploads_or_advances_past_unadmitted_native_owner_content() {
    let (_dir, mut store, _observed, _checkpoint) = super::owner_publication::fixture();
    let text = "private pending projection";
    seed_blob(&mut store, text);
    journal_local_moment(
        &mut store,
        &local_moment_payload("private", "owner", "write", None, "owner.md", text),
        10,
    );
    let grant = ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(vec!["owner.md".into()]),
        version_id: None,
        access: crate::ShareAccess::Edit,
    };
    let client = RelaySyncClient::new(PagedShareRelay::new([], []));
    let result = client.submit_share_proposal(
        &mut store, "ws", "share", &grant, "submit", &NoFaults, 1_000_000,
    );
    assert!(
        matches!(result,Err(RelayError::Local(reason)) if reason.starts_with("owner-admission-pending:"))
    );
    assert!(client.transport().blob_uploads.lock().unwrap().is_empty());
    assert_eq!(proposal_scan_position(&store, "share"), None);
}
