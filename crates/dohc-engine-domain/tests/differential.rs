//! Differential harness.
//!
//! Runs a fixed operation trace against the Rust versioning engine and asserts
//! the NORMALIZED logical state — version graph, moment order, active version,
//! and snapshot blob hashes — matches a golden fixture encoding the
//! TS-documented behavior for the restore + history behaviors
//! (`versions-create-named-version`, `versions-set-active-version`,
//! `versions-list-moments`).
//!
//! The trace pins IDs so the canonical string can be compared directly.

use dohc_engine_domain::normalize;
use dohc_engine_domain::{
    CreateNamedVersion, DeleteTextFile, NoFaults, RenameTextFile, RollbackTextFileMutation,
    VersionedTextStore, WriteText, store::text_blob_sha256,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-diff";

fn run_trace(db: &std::path::Path) -> String {
    let mut store = EngineStore::open(db, 1).expect("open");
    let mut vt = VersionedTextStore::new(&mut store);

    vt.ensure_main_version(WS, "main", 1, &NoFaults)
        .expect("main");
    vt.write_text(
        &super::versioning::write(WS, "main", "a.md", "hello", "m1", "o1", 10),
        &NoFaults,
    )
    .expect("write main");
    vt.create_named_version(
        &CreateNamedVersion {
            workspace_id: WS.to_owned(),
            new_version_id: "feat".to_owned(),
            name: "feature".to_owned(),
            from_version_id: "main".to_owned(),
            now_ms: 20,
            request_id: None,
        },
        &NoFaults,
    )
    .expect("fork");
    vt.write_text(
        &WriteText {
            metadata_origin: "agent".to_owned(),
            ..super::versioning::write(WS, "feat", "a.md", "world", "m2", "o1", 30)
        },
        &NoFaults,
    )
    .expect("write feat");
    // Cross-version fork: fork feat2 from `main` (a NON-TIP version) while the
    // global-latest moment (m2) belongs to `feat`. feat2's fork point must be
    // main's latest (m1), never the global-latest m2. This exercises the fork
    // provenance the P1 bug corrupted; the fork base (frozen below) must be
    // main's content, not feat's.
    vt.create_named_version(
        &CreateNamedVersion {
            workspace_id: WS.to_owned(),
            new_version_id: "feat2".to_owned(),
            name: "feature2".to_owned(),
            from_version_id: "main".to_owned(),
            now_ms: 25,
            request_id: None,
        },
        &NoFaults,
    )
    .expect("cross-version fork");
    vt.rename_text_file(
        &RenameTextFile {
            workspace_id: WS.to_owned(),
            version_id: "feat".to_owned(),
            from_path: "a.md".to_owned(),
            to_path: "renamed.md".to_owned(),
            moment_id: "m3".to_owned(),
            request_id: None,
            metadata_origin: "agent".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 40,
        },
        &NoFaults,
    )
    .expect("rename feat");
    vt.delete_text_file(
        &DeleteTextFile {
            workspace_id: WS.to_owned(),
            version_id: "feat".to_owned(),
            path: "renamed.md".to_owned(),
            moment_id: "m4".to_owned(),
            request_id: None,
            metadata_origin: "agent".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 50,
        },
        &NoFaults,
    )
    .expect("delete feat");
    vt.write_text(
        &WriteText {
            metadata_origin: "agent".to_owned(),
            ..super::versioning::write(WS, "main", "a.md", "temporary", "m5", "o1", 60)
        },
        &NoFaults,
    )
    .expect("temporary write");
    vt.rollback_text_file_mutation(
        &RollbackTextFileMutation {
            workspace_id: WS.to_owned(),
            version_id: "main".to_owned(),
            path: "a.md".to_owned(),
            mutation_moment_id: "m5".to_owned(),
            request_id: None,
            metadata_origin: "restore".to_owned(),
            author_json: None,
        },
        &NoFaults,
    )
    .expect("rollback temporary write");
    vt.set_active_version(WS, "feat", &NoFaults)
        .expect("activate feat");
    vt.set_active_version(WS, "main", &NoFaults)
        .expect("restore main");

    normalize::capture(&vt, WS)
        .expect("normalize")
        .to_canonical_string()
}

/// Interpolate the full SHA-256 digests so the expected state shows which
/// text each snapshot and moment references.
fn golden() -> String {
    let hello = text_blob_sha256("hello");
    let world = text_blob_sha256("world");
    let temporary = text_blob_sha256("temporary");
    format!(
        "active=main\n\
         version id=main kind=main name=Main created=1 fork_from=- fork_moment=-\n\
         version id=feat kind=named name=feature created=20 fork_from=main fork_moment=m1\n\
         version id=feat2 kind=named name=feature2 created=25 fork_from=main fork_moment=m1\n\
         snapshot version=feat2 path=a.md object=o1 content=text:{hello} origin=user\n\
         snapshot version=main path=a.md object=o1 content=text:{hello} origin=restore\n\
         forkbase version=feat path=a.md object=o1 content=text:{hello}\n\
         forkbase version=feat2 path=a.md object=o1 content=text:{hello}\n\
         moment order=1 id=m1 version=main object=o1 path=a.md recorded=10 op=write after=text:{hello} before_present=false before=- before_latest=- origin=user sync_only=false\n\
         moment order=2 id=m2 version=feat object=o1 path=a.md recorded=30 op=write after=text:{world} before_present=true before=text:{hello} before_latest=m1 origin=agent sync_only=false\n\
         moment order=3 id=m3 version=feat object=o1 path=renamed.md recorded=40 op=rename after=text:{world} before_present=true before=text:{world} before_latest=m2 origin=agent sync_only=false\n\
         moment order=4 id=m4 version=feat object=o1 path=renamed.md recorded=50 op=delete after=text:{world} before_present=true before=text:{world} before_latest=m3 origin=agent sync_only=false\n\
         moment order=6 id=rollback-2b938ed702dc35b2a5c40b5e21e894675255da66dfe9703f91c86e44ca58f692 version=main object=o1 path=a.md recorded=60 op=write after=text:{hello} before_present=true before=text:{temporary} before_latest=m5 origin=restore sync_only=false\n"
    )
}

#[test]
fn restore_and_history_trace_matches_golden() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let actual = run_trace(&db);
    assert_eq!(actual, golden(), "normalized state diverged from golden");
}
