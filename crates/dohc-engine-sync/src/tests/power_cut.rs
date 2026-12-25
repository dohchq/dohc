//! A power cut can undo commits the disk had not synced and keep files written
//! after them. These tests put the store back to its last synced commit while
//! the files stay, so they show the order of the commits, not what a drive
//! does.

use super::ordinary_pull_progress::{CrashAt, pass, prepared_file_relay};
use super::share_proposal::{
    journal_local_moment, local_moment_payload, proposal_fixture, proposal_grant,
};
use super::*;
use dohc_engine_storage::{SyncedCommitWatch, hex_sha256, watch_synced_commits};
use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::rc::Rc;

const SHARE: &str = "share-power";
const NOTE: &str = "shared/docs/note.md";
const ADDED: &str = "shared/docs/added.md";
const REMOVED: &str = "shared/docs/removed.md";

/// The store as its last synced commit left it.
struct SyncedStore {
    db: PathBuf,
    commits: Rc<Cell<usize>>,
    watch: SyncedCommitWatch,
}

fn beside(db: &Path, suffix: &str) -> PathBuf {
    let name = db.file_name().unwrap().to_string_lossy();
    db.with_file_name(format!("{name}{suffix}"))
}

fn copy_store(db: &Path, from: &str, to: &str) {
    for part in ["", "-wal"] {
        let source = beside(db, &format!("{part}{from}"));
        let target = beside(db, &format!("{part}{to}"));
        let _ = std::fs::remove_file(&target);
        if source.exists() {
            let mut source = std::fs::File::open(source).unwrap();
            let mut target = std::fs::File::create(target).unwrap();
            std::io::copy(&mut source, &mut target).unwrap();
        }
    }
}

impl SyncedStore {
    /// Everything committed so far counts as synced.
    fn watch(db: &Path) -> Self {
        copy_store(db, "", ".synced");
        let commits = Rc::new(Cell::new(0));
        let watch = watch_synced_commits({
            let (db, commits) = (db.to_owned(), Rc::clone(&commits));
            move || {
                commits.set(commits.get() + 1);
                copy_store(&db, "", ".synced");
            }
        });
        Self {
            db: db.to_owned(),
            commits,
            watch,
        }
    }

    /// Lose every commit after the last synced one.
    fn cut_power(self, engine: EngineStore) -> EngineStore {
        drop(self.watch);
        drop(engine);
        let _ = std::fs::remove_file(beside(&self.db, "-shm"));
        copy_store(&self.db, ".synced", "");
        EngineStore::open(&self.db, 0).unwrap()
    }
}

fn stored(engine: &mut EngineStore, path: &str) -> Option<String> {
    VersionedTextStore::new(engine)
        .read_text("ws", "main", path)
        .unwrap()
        .map(|snapshot| snapshot.text)
}

fn moment(seq: i64, path: &str, text: Option<&str>) -> ShareReplicationEnvelope {
    let mut payload = json!({"versionId": "main", "operation": "delete", "path": path});
    if let Some(text) = text {
        payload = json!({
            "versionId": "main", "operation": "write", "path": path, "payloadAfterPath": path,
            "payloadAfterBlobSha256": hex_sha256(text.as_bytes()), "payloadAfterContentKind": "text",
        });
    }
    ShareReplicationEnvelope {
        relay_seq: None,
        origin_id: "owner".to_owned(),
        origin_seq: seq,
        op_kind: "moment.append".to_owned(),
        payload,
        recorded_at_ms: 2_000 + seq,
    }
}

/// A relay that serves each list as one page of the share.
fn share_relay(pages: &[&[(&str, Option<&str>)]]) -> PagedShareRelay {
    let mut seq = 0;
    let mut blobs = BTreeMap::new();
    let mut served = Vec::new();
    for page in pages {
        let cursor = seq;
        let mut ops = Vec::new();
        for (path, text) in *page {
            if let Some(text) = text {
                blobs.insert(hex_sha256(text.as_bytes()), text.as_bytes().to_vec());
            }
            ops.push(moment(seq, path, *text));
            seq += 1;
        }
        served.push((cursor, ops, seq));
    }
    let end = seq;
    PagedShareRelay::new(
        [],
        served
            .into_iter()
            .chain([(end, Vec::new(), end)])
            .map(|(cursor, ops, next_cursor)| {
                (
                    cursor,
                    ShareViewResponse {
                        reach_signatures: None,
                        work_references: Vec::new(),
                        next_reference_after: None,
                        reference_has_more: false,
                        ops,
                        next_cursor,
                        has_more: next_cursor < end,
                    },
                )
            }),
    )
    .with_view_blobs(blobs)
}

fn pull(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
) -> Result<ShareViewPullOutcome, RelayError> {
    client.pull_share_view(
        engine,
        "ws",
        SHARE,
        &proposal_grant(ShareAccess::Edit),
        &NoFaults,
    )
}

/// Pull one page and write its files, as the desktop does before it commits the
/// cursor.
fn pull_to_files(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
    files: &mut BTreeMap<String, String>,
) -> crate::ShareCursor {
    let page = pull(client, engine).unwrap();
    for change in &page.changed_paths {
        match stored(engine, &change.path) {
            Some(text) => files.insert(change.path.clone(), text),
            None => files.remove(&change.path),
        };
    }
    page.pending_cursor
}

fn commit(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
    cursor: &crate::ShareCursor,
) {
    client
        .commit_share_view_cursor(engine, "ws", cursor, &NoFaults)
        .unwrap();
}

/// Record each file that differs from the store as this person's edit, as
/// capture does at the next start, and offer the edits to the owner.
fn capture_and_send(
    client: &RelaySyncClient<PagedShareRelay>,
    engine: &mut EngineStore,
    files: &BTreeMap<String, String>,
) -> Vec<String> {
    for (index, (path, text)) in files.iter().enumerate() {
        let before = stored(engine, path);
        if before.as_ref() == Some(text) {
            continue;
        }
        let (moment, object) = (format!("captured-{index}"), format!("object-{index}"));
        VersionedTextStore::new(engine)
            .write_text(
                &dohc_engine_domain::WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: object.clone(),
                    path: path.clone(),
                    text: text.clone(),
                    moment_id: moment.clone(),
                    metadata_origin: "local-file".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 3_000,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        journal_local_moment(
            engine,
            &local_moment_payload(
                &moment,
                &object,
                "write",
                before.as_deref().map(|before| (path.as_str(), before)),
                path,
                text,
            ),
            3_000,
        );
    }
    client
        .submit_share_proposal(
            engine,
            "ws",
            SHARE,
            &proposal_grant(ShareAccess::Edit),
            "after-cut",
            &NoFaults,
            0,
        )
        .unwrap();
    client
        .transport()
        .proposal_submits
        .lock()
        .unwrap()
        .iter()
        .flat_map(|submit| submit.ops.iter())
        .filter_map(|op| op.after_path.clone())
        .collect()
}

#[test]
fn a_power_cut_after_a_share_update_leaves_no_edit_to_send() {
    let (_scratch, db, mut engine) = proposal_fixture(&[]);
    let client = RelaySyncClient::new(share_relay(&[
        &[(NOTE, Some("old\n")), (REMOVED, Some("kept\n"))],
        &[(NOTE, Some("new\n")), (ADDED, Some("added\n"))],
        &[(REMOVED, None)],
    ]));
    let mut files = BTreeMap::new();
    let first = pull_to_files(&client, &mut engine, &mut files);
    commit(&client, &mut engine, &first);
    let synced = SyncedStore::watch(&db);
    let second = pull_to_files(&client, &mut engine, &mut files);
    assert_eq!(synced.commits.get(), 1, "a page is synced once");
    commit(&client, &mut engine, &second);
    pull_to_files(&client, &mut engine, &mut files);
    assert_eq!(synced.commits.get(), 2, "before its cursor is committed");
    assert_eq!(
        files,
        BTreeMap::from([
            (NOTE.to_owned(), "new\n".to_owned()),
            (ADDED.to_owned(), "added\n".to_owned()),
        ])
    );
    let mut engine = synced.cut_power(engine);
    let sent = capture_and_send(&client, &mut engine, &files);
    assert_eq!(sent, Vec::<String>::new(), "the owner's changes went back");
    assert_eq!(
        stored(&mut engine, REMOVED),
        None,
        "the removed file came back"
    );
}

/// A pull can stop at any commit, its last one included. The next one finds some
/// or all of the page applied, and syncs that too before its files are written.
#[test]
fn a_share_pull_that_comes_again_syncs_what_the_first_one_applied() {
    let mut applied_nothing_new = 0;
    for nth in 0.. {
        let (_scratch, db, mut engine) = proposal_fixture(&[]);
        let client = RelaySyncClient::new(share_relay(&[&[
            (NOTE, Some("new\n")),
            (ADDED, Some("added\n")),
        ]]));
        let synced = SyncedStore::watch(&db);
        let stop = CrashAt {
            point: FaultPoint::StorageBeforePersist,
            nth,
            seen: AtomicUsize::new(0),
        };
        let grant = proposal_grant(ShareAccess::Edit);
        if client
            .pull_share_view(&mut engine, "ws", SHARE, &grant, &stop)
            .is_ok()
        {
            break;
        }
        assert_eq!(synced.commits.get(), 0, "stop {nth} rolled its commit back");
        let again = pull(&client, &mut engine).unwrap();
        applied_nothing_new += usize::from(again.applied == 0);
        let mut engine = synced.cut_power(engine);
        for (path, text) in [(NOTE, "new\n"), (ADDED, "added\n")] {
            assert_eq!(stored(&mut engine, path).as_deref(), Some(text), "{nth}");
        }
    }
    assert!(applied_nothing_new > 0, "one stop came after the last file");
}

#[test]
fn a_home_pull_that_comes_again_syncs_what_the_first_one_applied() {
    let mut stops = 0;
    for nth in 0.. {
        let (_scratch, db, mut engine) = open_store();
        seed_identity(&mut engine);
        VersionedTextStore::new(&mut engine)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .unwrap();
        let client = RelaySyncClient::new(prepared_file_relay());
        let page = client.fetch_pull(&mut engine, "ws", &NoFaults).unwrap();
        let synced = SyncedStore::watch(&db);
        let stop = CrashAt {
            point: FaultPoint::StorageBeforePersist,
            nth,
            seen: AtomicUsize::new(0),
        };
        let stopped = client
            .apply_pull(
                &mut engine,
                &mut Default::default(),
                "ws",
                &page,
                &stop,
                &NoLiveLeases,
                2_000,
            )
            .is_err();
        if !stopped {
            break;
        }
        stops += 1;
        assert_eq!(synced.commits.get(), 0, "stop {nth} rolled its commit back");
        pass(&client, &mut engine);
        let mut engine = synced.cut_power(engine);
        for (path, text) in [
            ("prepared-0.txt", "remote 0\n"),
            ("prepared-1.txt", "remote 1\n"),
        ] {
            assert_eq!(stored(&mut engine, path).as_deref(), Some(text), "{nth}");
        }
    }
    assert!(stops > 1, "the last stop is the synced commit itself");
}

#[test]
fn a_power_cut_after_a_home_update_keeps_it() {
    let (_scratch, db, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    let client = RelaySyncClient::new(prepared_file_relay());
    let synced = SyncedStore::watch(&db);
    pass(&client, &mut engine);
    let files = ["prepared-0.txt", "prepared-1.txt"].map(|path| (path, stored(&mut engine, path)));
    assert!(files.iter().all(|(_, text)| text.is_some()));
    assert_eq!(synced.commits.get(), 1, "a page is synced once");
    let mut engine = synced.cut_power(engine);
    for (path, text) in files {
        assert_eq!(stored(&mut engine, path), text, "{path}");
    }
}

#[test]
fn a_pull_that_applies_nothing_syncs_nothing() {
    let (_scratch, db, mut engine) = proposal_fixture(&[]);
    let synced = SyncedStore::watch(&db);
    let client = RelaySyncClient::new(share_relay(&[]));
    assert_eq!(pull(&client, &mut engine).unwrap().applied, 0);
    assert_eq!(synced.commits.get(), 0, "share");
    drop(synced);

    let (_scratch, db, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    let synced = SyncedStore::watch(&db);
    let client = RelaySyncClient::new(PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: Vec::new(),
            next_cursor: 0,
            has_more: false,
        },
    )]));
    pass(&client, &mut engine);
    assert_eq!(synced.commits.get(), 0, "home");
}
