#![allow(
    clippy::drop_non_drop,
    reason = "explicit drops end mutable EngineStore fixture borrows between test phases"
)]

use dohc_engine_domain::{
    ConflictChoice, ConflictFileState, ConflictMetadata, ConflictStatus, CreateNamedVersion,
    DeleteTextFile, DomainError, MergeTextFileFromVersion, MergeTextFileResult,
    MergeUnchangedReason, NoFaults, ResolveConflictKind, ResolveTextConflict, TextConflict,
    VersionedTextStore, WriteText, insert_text_conflict_if_absent,
};
use dohc_engine_files::{
    DurabilityPolicy, JobOutcome, MaterializeOptions, NoBackoff, StdReplacer, run_pending_jobs,
};
use dohc_engine_storage::{EngineStore, FaultPoint, JobStatus, MaterializationOperation, Preimage};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};

const WS: &str = "ws-r06";
const NO_FAULTS: NoFaults = NoFaults;

fn write(version: &str, path: &str, text: &str, moment: &str, object: &str) -> WriteText {
    WriteText {
        workspace_id: WS.to_owned(),
        version_id: version.to_owned(),
        object_id: object.to_owned(),
        path: path.to_owned(),
        text: text.to_owned(),
        moment_id: moment.to_owned(),
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 100,
        request_id: None,
    }
}

fn delete(version: &str, path: &str, moment: &str) -> DeleteTextFile {
    DeleteTextFile {
        workspace_id: WS.to_owned(),
        version_id: version.to_owned(),
        path: path.to_owned(),
        moment_id: moment.to_owned(),
        request_id: None,
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 110,
    }
}

fn fork(vt: &mut VersionedTextStore<'_>) {
    vt.create_named_version(
        &CreateNamedVersion {
            workspace_id: WS.to_owned(),
            new_version_id: "feat".to_owned(),
            name: "feature".to_owned(),
            from_version_id: "main".to_owned(),
            now_ms: 50,
            request_id: None,
        },
        &NO_FAULTS,
    )
    .expect("fork");
}

fn open() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NO_FAULTS)
        .expect("main");
    (scratch, store)
}

fn merge_input(path: &str, moment: &str, conflict: &str, object: &str) -> MergeTextFileFromVersion {
    MergeTextFileFromVersion {
        workspace_id: WS.to_owned(),
        target_version_id: "main".to_owned(),
        source_version_id: "feat".to_owned(),
        path: path.to_owned(),
        object_id: object.to_owned(),
        moment_id: moment.to_owned(),
        request_id: None,
        conflict_id: conflict.to_owned(),
        metadata_origin: "agent".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 500,
    }
}

#[test]
fn merge_conflict_preserves_each_summary_and_correlation_on_replay() {
    let (_scratch, mut store) = open();
    let mut vt = VersionedTextStore::new(&mut store);
    let path = "draft.md";
    for (version, label) in [("main", "base"), ("main", "local"), ("feat", "incoming")] {
        let mut change = write(version, path, label, label, "draft");
        change.metadata_summary = Some(label.into());
        change.metadata_correlation_id = Some(format!("edit-{label}"));
        vt.write_text(&change, &NO_FAULTS).unwrap();
        if label == "base" {
            fork(&mut vt);
        }
    }
    let mut input = merge_input(path, "merge", "conflict", "new-object");
    input.request_id = Some("request".into());
    input.metadata_summary = Some("Merge draft".into());
    input.metadata_correlation_id = Some("merge-id".into());

    for retry in [false, true] {
        let MergeTextFileResult::Conflict {
            conflict, deduped, ..
        } = vt
            .merge_text_file_from_version_with(&input, &NO_FAULTS, |_, _| Ok(()))
            .unwrap()
        else {
            panic!("divergent edits must open a conflict")
        };
        assert_eq!(deduped, retry);
        assert_eq!(conflict.metadata.summary, input.metadata_summary);
        assert_eq!(
            conflict.metadata.correlation_id,
            input.metadata_correlation_id
        );
        for (side, label) in [
            (&conflict.base, "base"),
            (&conflict.current, "local"),
            (&conflict.incoming, "incoming"),
        ] {
            assert_eq!(side.metadata_summary.as_deref(), Some(label));
            assert_eq!(side.metadata_correlation_id, Some(format!("edit-{label}")));
            let snapshot = side.snapshot.as_ref().unwrap();
            assert_eq!(snapshot.metadata_summary, side.metadata_summary);
            assert_eq!(
                snapshot.metadata_correlation_id,
                side.metadata_correlation_id
            );
        }
    }
    let mut changed_summary = input.clone();
    changed_summary.metadata_summary = Some("Different merge".into());
    let mut changed_correlation = input.clone();
    changed_correlation.metadata_correlation_id = None;
    for changed in [changed_summary, changed_correlation] {
        assert!(matches!(
            vt.merge_text_file_from_version_with(&changed, &NO_FAULTS, |_, _| Ok(())),
            Err(DomainError::IdempotencyKeyReuseMismatch)
        ));
    }
}

#[test]
fn unchanged_merge_replays_a_ledger_written_before_metadata_was_recorded() {
    let (_scratch, mut store) = open();
    fork(&mut VersionedTextStore::new(&mut store));
    let mut input = merge_input("absent.md", "merge", "conflict", "object");
    input.request_id = Some("legacy".into());
    input.metadata_summary = Some("Merge draft".into());
    // Pin the original request framing and reason spelling independently of today's writer.
    let legacy = r#"{
        "payload_hash":"ddbff729f69323cb70ac6a112901f189c430cc06b788afa36c859d4064309907",
        "outcome":{"kind":"unchanged","reason":"already-same"}
    }"#;
    store
        .read_with(|conn| {
            conn.execute(
                "INSERT INTO engine_requests (request_id, payload_hash, result_seq, committed_at, kind)
                 VALUES ('legacy', ?1, 0, 500, 'merge')",
                [legacy],
            )
        })
        .unwrap();
    assert!(matches!(
        VersionedTextStore::new(&mut store)
            .merge_text_file_from_version_with(&input, &NO_FAULTS, |_, _| panic!(
                "replay repeated the merge"
            ))
            .unwrap(),
        MergeTextFileResult::Unchanged {
            reason: MergeUnchangedReason::AlreadySame,
            deduped: true,
            ..
        }
    ));
}

#[test]
fn merge_decision_tree_writes_deletes_merges_and_opens_conflict() {
    let (_scratch, mut store) = open();
    let mut vt = VersionedTextStore::new(&mut store);
    let bases = [
        ("same.md", "same"),
        ("source-unchanged.md", "base"),
        ("ff-write.md", "base"),
        ("ff-delete.md", "base"),
        ("auto.md", "a\nb\nc"),
        ("conflict.md", "a\nb"),
    ];
    for (index, (path, text)) in bases.iter().enumerate() {
        vt.write_text(
            &write(
                "main",
                path,
                text,
                &format!("b-{index}"),
                &format!("ob-{index}"),
            ),
            &NO_FAULTS,
        )
        .expect("base");
    }
    fork(&mut vt);
    vt.write_text(
        &write("main", "source-unchanged.md", "local", "m-su", "ignored"),
        &NO_FAULTS,
    )
    .expect("source unchanged setup");
    vt.write_text(
        &write("feat", "ff-write.md", "incoming", "m-fw", "ignored"),
        &NO_FAULTS,
    )
    .expect("ff write setup");
    vt.delete_text_file(&delete("feat", "ff-delete.md", "m-fd"), &NO_FAULTS)
        .expect("ff delete setup");
    vt.write_text(
        &write("main", "auto.md", "A\nb\nc", "m-ac", "ignored"),
        &NO_FAULTS,
    )
    .expect("auto current");
    vt.write_text(
        &write("feat", "auto.md", "a\nb\nC", "m-ai", "ignored"),
        &NO_FAULTS,
    )
    .expect("auto incoming");
    vt.write_text(
        &write("main", "conflict.md", "local\nb", "m-cc", "ignored"),
        &NO_FAULTS,
    )
    .expect("conflict current");
    vt.write_text(
        &write("feat", "conflict.md", "remote\nb", "m-ci", "ignored"),
        &NO_FAULTS,
    )
    .expect("conflict incoming");

    assert!(matches!(
        vt.merge_text_file_from_version_with(
            &merge_input("same.md", "merge-same", "c-same", "new-same"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("same"),
        MergeTextFileResult::Unchanged {
            reason: MergeUnchangedReason::AlreadySame,
            ..
        }
    ));
    assert!(matches!(
        vt.merge_text_file_from_version_with(
            &merge_input("source-unchanged.md", "merge-su", "c-su", "new-su"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("source unchanged"),
        MergeTextFileResult::Unchanged {
            reason: MergeUnchangedReason::SourceUnchanged,
            ..
        }
    ));
    let ff = vt
        .merge_text_file_from_version_with(
            &merge_input("ff-write.md", "merge-fw", "c-fw", "new-fw"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("ff write");
    assert!(matches!(ff, MergeTextFileResult::Write { .. }));
    assert_eq!(
        vt.read_text(WS, "main", "ff-write.md")
            .expect("read")
            .expect("present")
            .text,
        "incoming"
    );
    assert!(matches!(
        vt.merge_text_file_from_version_with(
            &merge_input("ff-delete.md", "merge-fd", "c-fd", "new-fd"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("ff delete"),
        MergeTextFileResult::Delete { .. }
    ));
    assert!(
        vt.read_text(WS, "main", "ff-delete.md")
            .expect("read")
            .is_none()
    );
    assert!(matches!(
        vt.merge_text_file_from_version_with(
            &merge_input("auto.md", "merge-auto", "c-auto", "new-auto"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("auto"),
        MergeTextFileResult::Write { .. }
    ));
    assert_eq!(
        vt.read_text(WS, "main", "auto.md")
            .expect("read")
            .expect("present")
            .text,
        "A\nb\nC"
    );
    assert!(matches!(
        vt.merge_text_file_from_version_with(
            &merge_input("conflict.md", "merge-conflict", "c-open", "new-conflict"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("conflict"),
        MergeTextFileResult::Conflict { .. }
    ));
    assert_eq!(
        vt.list_text_conflicts_page(WS, Some("open"), None)
            .expect("list")
            .len(),
        1
    );

    drop(vt);
    let write_job = store
        .load_materialization_job("merge-mat_merge-fw")
        .expect("job")
        .expect("write job");
    assert_eq!(write_job.operation, MaterializationOperation::Write);
    assert!(matches!(write_job.preimage, Preimage::Present(_)));
    let delete_job = store
        .load_materialization_job("merge-mat_merge-fd")
        .expect("job")
        .expect("delete job");
    assert_eq!(delete_job.operation, MaterializationOperation::Delete);
}

fn conflict(
    id: &str,
    path: &str,
    current: dohc_engine_domain::TextSnapshot,
    incoming: dohc_engine_domain::TextSnapshot,
) -> TextConflict {
    TextConflict {
        conflict_id: id.to_owned(),
        workspace_id: WS.to_owned(),
        path: path.to_owned(),
        target_version_id: "main".to_owned(),
        source_version_id: "feat".to_owned(),
        created_at_ms: 200,
        updated_at_ms: 200,
        status: ConflictStatus::Open,
        chosen_from: ConflictChoice::Current,
        resolution: None,
        metadata: ConflictMetadata::origin("agent"),
        base: ConflictFileState::text(path, None),
        current: ConflictFileState::text(path, Some(current)),
        incoming: ConflictFileState::text(path, Some(incoming)),
    }
}

fn resolve(id: &str, kind: ResolveConflictKind, suffix: &str) -> ResolveTextConflict {
    ResolveTextConflict {
        workspace_id: WS.to_owned(),
        conflict_id: id.to_owned(),
        resolution: kind,
        object_id: format!("resolved-object-{suffix}"),
        write_moment_id: format!("resolve-write-{suffix}"),
        delete_moment_id: format!("resolve-delete-{suffix}"),
        metadata_origin: "agent".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 900,
        request_id: None,
        // This caller builds no wire answer, so nothing bounds the row here.
        conflict_answer_budget_bytes: usize::MAX,
    }
}

#[test]
fn resolve_conflicts_covers_apply_move_merge_keep_and_stale_gate() {
    let (_scratch, mut store) = open();
    let paths = [
        "same.md",
        "move.md",
        "occupied.md",
        "merged.md",
        "keep.md",
        "stale.md",
    ];
    let mut vt = VersionedTextStore::new(&mut store);
    for (index, path) in paths.iter().enumerate() {
        vt.write_text(
            &write(
                "main",
                path,
                "base",
                &format!("r-base-{index}"),
                &format!("r-o-{index}"),
            ),
            &NO_FAULTS,
        )
        .expect("base");
    }
    fork(&mut vt);
    for (index, path) in paths.iter().enumerate() {
        vt.write_text(
            &write(
                "main",
                path,
                &format!("current-{index}"),
                &format!("r-current-{index}"),
                "ignored",
            ),
            &NO_FAULTS,
        )
        .expect("current");
        vt.write_text(
            &write(
                "feat",
                path,
                &format!("incoming-{index}"),
                &format!("r-incoming-{index}"),
                "ignored",
            ),
            &NO_FAULTS,
        )
        .expect("incoming");
    }
    vt.write_text(
        &write("main", "taken.md", "occupied", "r-taken", "r-taken-o"),
        &NO_FAULTS,
    )
    .expect("occupied destination");

    let mut records = Vec::new();
    for (index, path) in paths.iter().enumerate() {
        let current = vt
            .read_text(WS, "main", path)
            .expect("read")
            .expect("current");
        let incoming = vt
            .read_text(WS, "feat", path)
            .expect("read")
            .expect("incoming");
        let mut record = conflict(&format!("resolve-{index}"), path, current, incoming);
        if *path == "move.md" {
            record.incoming.path = "moved.md".to_owned();
        }
        if *path == "occupied.md" {
            record.incoming.path = "taken.md".to_owned();
        }
        records.push(record);
    }
    drop(vt);
    store
        .write_with(&NO_FAULTS, |tx| {
            for record in &records {
                insert_text_conflict_if_absent(tx, record)?;
            }
            Ok::<_, DomainError>(())
        })
        .expect("seed conflicts");

    let mut vt = VersionedTextStore::new(&mut store);
    vt.resolve_text_conflict_with(
        &resolve("resolve-0", ResolveConflictKind::ApplyIncoming, "same"),
        &NO_FAULTS,
        |_, _, _| Ok(()),
        |_, _, ()| Ok(()),
    )
    .expect("apply incoming same path");
    assert_eq!(
        vt.read_text(WS, "main", "same.md")
            .expect("read")
            .expect("present")
            .text,
        "incoming-0"
    );

    vt.resolve_text_conflict_with(
        &resolve("resolve-1", ResolveConflictKind::ApplyIncoming, "move"),
        &NO_FAULTS,
        |_, _, _| Ok(()),
        |_, _, ()| Ok(()),
    )
    .expect("apply divergent move");
    assert!(vt.read_text(WS, "main", "move.md").expect("old").is_none());
    assert_eq!(
        vt.read_text(WS, "main", "moved.md")
            .expect("new")
            .expect("present")
            .text,
        "incoming-1"
    );

    assert_eq!(
        vt.resolve_text_conflict_with(
            &resolve("resolve-2", ResolveConflictKind::ApplyIncoming, "occupied"),
            &NO_FAULTS,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect_err("occupied destination")
        .code(),
        "target-path-exists"
    );

    vt.resolve_text_conflict_with(
        &resolve(
            "resolve-3",
            ResolveConflictKind::ApplyMerged {
                text: "combined".to_owned(),
            },
            "merged",
        ),
        &NO_FAULTS,
        |_, _, _| Ok(()),
        |_, _, ()| Ok(()),
    )
    .expect("apply merged");
    assert_eq!(
        vt.read_text(WS, "main", "merged.md")
            .expect("read")
            .expect("present")
            .text,
        "combined"
    );

    let mut keep = resolve("resolve-4", ResolveConflictKind::KeepCurrent, "keep");
    keep.request_id = Some("resolve-4-request".to_owned());
    vt.resolve_text_conflict_with(&keep, &NO_FAULTS, |_, _, _| Ok(()), |_, _, ()| Ok(()))
        .expect("keep current");
    vt.resolve_text_conflict_with(&keep, &NO_FAULTS, |_, _, _| Ok(()), |_, _, ()| Ok(()))
        .expect("TS parity: keep-current re-resolve is not status-idempotent");
    assert_eq!(
        vt.read_text(WS, "main", "keep.md")
            .expect("read")
            .expect("present")
            .text,
        "current-4"
    );

    vt.write_text(
        &write("main", "stale.md", "newer-head", "r-stale-new", "ignored"),
        &NO_FAULTS,
    )
    .expect("mutate after conflict record");
    assert_eq!(
        vt.resolve_text_conflict_with(
            &resolve("resolve-5", ResolveConflictKind::ApplyIncoming, "stale"),
            &NO_FAULTS,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect_err("M-CONFLICT-CLOBBER head-match gate")
        .code(),
        "conflict-stale-target"
    );
}

#[test]
fn merge_job_crash_then_external_edit_is_preserved_on_recovery() {
    let (scratch, mut store) = open();
    let mut vt = VersionedTextStore::new(&mut store);
    vt.write_text(
        &write("main", "a.md", "base", "mat-base", "mat-o"),
        &NO_FAULTS,
    )
    .expect("base");
    fork(&mut vt);
    vt.write_text(
        &write("feat", "a.md", "merged-content", "mat-incoming", "ignored"),
        &NO_FAULTS,
    )
    .expect("incoming");
    vt.merge_text_file_from_version_with(
        &merge_input("a.md", "mat-merge", "mat-conflict", "mat-new"),
        &NO_FAULTS,
        |_, _| Ok(()),
    )
    .expect("merge");
    drop(vt);

    let target = scratch.join("a.md");
    std::fs::write(&target, "base").expect("materialized preimage");
    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeBeforePreimageRevalidate);
    let first = run_pending_jobs(
        &store,
        scratch.path(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::per_os(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 600,
            faults: faults.as_ref(),
        },
    )
    .expect("crash run");
    assert!(matches!(first[0].outcome, JobOutcome::Crashed(_)));
    std::fs::write(&target, "external-newer").expect("external editor");

    drop(store);
    let db = engine_db_path(&scratch).expect("db");
    let store = EngineStore::open(&db, 700).expect("reopen");
    let recovered = run_pending_jobs(
        &store,
        scratch.path(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::per_os(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 800,
            faults: &NO_FAULTS,
        },
    )
    .expect("recover");
    assert_eq!(recovered[0].outcome, JobOutcome::Conflict);
    assert_eq!(
        std::fs::read_to_string(&target).expect("target"),
        "external-newer"
    );
    assert_eq!(
        store
            .load_materialization_job("merge-mat_mat-merge")
            .expect("job")
            .expect("present")
            .status,
        JobStatus::Conflict
    );
}
