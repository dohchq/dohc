//! A share pull that stops anywhere and starts over leaves the files an
//! unbroken one does.

use std::path::{Path, PathBuf};

use dohc_engine_storage::{FaultAction, FaultInjector};

use super::*;

/// The owner's log: a file's new path, or `None` when it is deleted. Only
/// paths in `docs/` are shared. Each row saves the file with its own text. A
/// file from [`RECORD`] on is a list's record, which leaves by its path alone.
type Log = Vec<(usize, Option<&'static str>)>;
/// Each path, the file there, and the row that last saved it.
type Files = BTreeMap<String, (String, String)>;

const PAGE: usize = 12;
const RECORD: usize = 100;

fn token(file: usize) -> String {
    format!("share-object:v1:{file:064x}")
}

fn text(row: usize) -> Vec<u8> {
    format!("text of row {row}").into_bytes()
}

fn sha(row: usize) -> String {
    dohc_engine_storage::hex_sha256(&text(row))
}

fn path_before(log: &Log, file: usize, end: usize) -> Option<&'static str> {
    let row = log[..end].iter().rev().find(|(of, _)| *of == file)?;
    row.1.filter(|path| path.starts_with("docs/"))
}

/// A row as the relay serves it: Edit reads history from where the share has
/// the file, and a View reader only its current version and the names it left.
fn serve(log: &Log, at: usize, access: ShareAccess) -> Option<ShareReplicationEnvelope> {
    let (file, _) = log[at];
    let (before, after) = (path_before(log, file, at), path_before(log, file, at + 1));
    let current = !log[at + 1..].iter().any(|(of, _)| *of == file);
    let last = log[..at].iter().rev().find(|(of, _)| *of == file);
    let created = last.is_none_or(|(_, path)| path.is_none());
    let history = access == ShareAccess::Edit;
    let (operation, path) = match (before, after) {
        (None, Some(path)) if current || (created && history) => ("write", path),
        (Some(from), Some(path)) if current || history => {
            (if from == path { "write" } else { "rename" }, path)
        }
        (Some(from), after) if after != Some(from) => ("delete", from),
        _ => return None,
    };
    let mut payload = json!({
        "versionId": "main", "operation": operation, "path": path, "objectId": token(file),
        "payloadAfterPath": path, "payloadAfterBlobSha256": sha(at),
        "payloadAfterContentKind": "text",
    });
    if operation != "write" {
        payload["payloadBeforePath"] = json!(before);
        payload["payloadBeforeBlobSha256"] = json!(sha(at));
    }
    if operation == "delete" && file >= RECORD {
        payload.as_object_mut().unwrap().remove("objectId");
    }
    let seq = i64::try_from(at).unwrap();
    Some(ShareReplicationEnvelope {
        relay_seq: Some(seq + 1),
        origin_id: "owner".to_owned(),
        origin_seq: seq,
        op_kind: "moment.append".to_owned(),
        payload,
        recorded_at_ms: 10 + seq,
    })
}

/// The relay with this log. It answers one file per request, and none of `unanswered`.
fn relay(log: &Log, access: ShareAccess, unanswered: &[usize]) -> PagedShareRelay {
    let pages = (0..=log.len()).map(|from| {
        let to = (from + PAGE).min(log.len());
        let page = ShareViewResponse {
            reach_signatures: None,
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: (from..to).filter_map(|at| serve(log, at, access)).collect(),
            next_cursor: i64::try_from(to).unwrap(),
            has_more: to < log.len(),
        };
        (i64::try_from(from).unwrap(), page)
    });
    let mut relay = PagedShareRelay::new([], pages)
        .with_view_blobs((0..log.len()).map(|row| (sha(row), text(row))))
        .with_view_blob_errors(
            (unanswered.iter()).map(|row| (sha(*row), RelayError::Local("stopped".to_owned()))),
        );
    relay.view_blobs_answered_per_batch = 1;
    relay
}

/// What the owner's log leaves in the share.
fn owned(log: &Log) -> Files {
    let last = |file| log.iter().rposition(|(of, _)| *of == file);
    let files = log.iter().map(|(file, _)| *file).collect::<BTreeSet<_>>();
    let shared = files.into_iter().filter_map(|file| {
        let path = path_before(log, file, log.len())?;
        Some((path.to_owned(), (token(file), sha(last(file)?))))
    });
    shared.collect()
}

fn files(engine: &EngineStore) -> Files {
    engine
        .read_with(|conn| {
            conn.prepare("SELECT path,object_id,blob_sha256 FROM snapshots")?
                .query_map([], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?))))?
                .collect::<Result<_, rusqlite::Error>>()
        })
        .expect("files")
}

/// What pulls report of each path they changed. Each is written to disk
/// before its page's cursor commits.
type Reported = BTreeMap<String, &'static str>;

/// One page. Whether the log holds more.
fn page(
    engine: &mut EngineStore,
    relay: PagedShareRelay,
    access: ShareAccess,
    commit: bool,
    faults: &dyn FaultInjector,
    reported: &mut Reported,
) -> Result<bool, RelayError> {
    let grant = ShareGrant {
        reach: None,
        scope: crate::ShareScope::Paths(vec!["docs".to_owned()]),
        version_id: None,
        access,
    };
    let client = RelaySyncClient::new(relay);
    let pull = client.pull_share_view(engine, "ws", "share", &grant, faults)?;
    assert!(pull.refusals.is_empty(), "{:?}", pull.refusals);
    if commit {
        let changed = pull.changed_paths.into_iter();
        reported.extend(changed.map(|change| (change.path, change.operation)));
        client.commit_share_view_cursor(engine, "ws", &pull.pending_cursor, faults)?;
    }
    Ok(pull.has_more)
}

/// Crashes at the `left`th point of any write.
struct CrashAt(AtomicUsize);

impl FaultInjector for CrashAt {
    fn poll(&self, _point: FaultPoint) -> FaultAction {
        match self.0.fetch_sub(1, Ordering::AcqRel) {
            1 => FaultAction::Crash,
            _ => FaultAction::Continue,
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Stop {
    /// Never.
    No,
    /// As the runtime works: every file asked for starts the pull over.
    EachFile,
    /// The request for this row's file fails, or the time is up there.
    File(usize),
    /// The app dies at this point of a write, before or after its commit.
    Crash(usize),
    /// The app closes when a page has applied and its cursor hasn't.
    Page,
}

/// How many points a crash has while the copy pulls its first page.
fn write_points(base: &Path, log: &Log, access: ShareAccess) -> usize {
    let (_scratch, mut engine) = reopened(base);
    let count = CrashAt(AtomicUsize::new(usize::MAX));
    let relay = relay(log, access, &[]);
    page(
        &mut engine,
        relay,
        access,
        true,
        &count,
        &mut Reported::new(),
    )
    .expect("page");
    usize::MAX - count.0.into_inner()
}

fn reopened(base: &Path) -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let database = engine_db_path(&scratch).expect("path");
    std::fs::copy(base, &database).expect("copy the store");
    let engine = EngineStore::open(&database, 1).expect("open");
    (scratch, engine)
}

/// Brings a copy to `log`, stopping its first page once at the first `levels`,
/// with `later` rows written meanwhile. It goes on at the second.
fn pull(base: &Path, log: &Log, levels: [ShareAccess; 2], stop: Stop, later: &Log) -> EngineStore {
    let [access, next] = levels;
    let (scratch, mut engine) = reopened(base);
    let before = files(&engine);
    let mut reported = Reported::new();
    let mut attempt = |commit, unanswered: &[usize], faults: &dyn FaultInjector| {
        let relay = relay(log, access, unanswered);
        page(&mut engine, relay, access, commit, faults, &mut reported)
    };
    match stop {
        Stop::No => {}
        Stop::EachFile => {
            // Each start gets one more file.
            let mut unanswered: Vec<usize> = (0..log.len()).collect();
            while attempt(false, &unanswered, &NoFaults).is_err() {
                unanswered.remove(0);
            }
        }
        Stop::File(row) => drop(attempt(false, &[row], &NoFaults)),
        Stop::Crash(point) => drop(attempt(true, &[], &CrashAt(AtomicUsize::new(point)))),
        Stop::Page => drop(attempt(false, &[], &NoFaults).expect("page")),
    }
    drop(engine);
    let database = engine_db_path(&scratch).expect("path");
    let mut engine = EngineStore::open(&database, 1).expect("restart");
    let log: Log = log.iter().chain(later).copied().collect();
    while {
        let relay = relay(&log, next, &[]);
        page(&mut engine, relay, next, true, &NoFaults, &mut reported).expect("pull")
    } {}
    let after = files(&engine);
    assert_eq!(after, owned(&log), "{stop:?} at {levels:?} of {log:?}");
    let operation = |path| {
        if after.contains_key(path) {
            "write"
        } else {
            "delete"
        }
    };
    for path in before.keys().chain(after.keys()) {
        if before.get(path) != after.get(path) {
            assert_eq!(
                reported.get(path),
                Some(&operation(path)),
                "{path}, {stop:?}"
            );
        }
    }
    for (path, said) in &reported {
        assert_eq!(
            *said,
            operation(path),
            "{path}, {stop:?} at {levels:?} of {log:?}"
        );
    }
    engine
}

/// A copy that has read `held`, closed.
fn copy_of(held: &Log, access: ShareAccess) -> (ScratchDir, PathBuf) {
    let (scratch, database, mut engine) = open_store();
    seed_replication_version(&mut engine, "main", "main");
    while !held.is_empty() && {
        let relay = relay(held, access, &[]);
        page(
            &mut engine,
            relay,
            access,
            true,
            &NoFaults,
            &mut Reported::new(),
        )
        .expect("page")
    } {}
    drop(engine);
    (scratch, database)
}

/// The levels of the first try and of the next, as the owner can change them.
const LEVELS: [[ShareAccess; 2]; 4] = [
    [ShareAccess::View, ShareAccess::View],
    [ShareAccess::Edit, ShareAccess::Edit],
    [ShareAccess::View, ShareAccess::Edit],
    [ShareAccess::Edit, ShareAccess::View],
];

/// The second file takes the first one's name, and the first moves on later.
const ON_THE_WAY: [(usize, Option<&str>); 4] = [
    (1, Some("docs/b.md")),
    (2, Some("docs/a.md")),
    (3, Some("docs/c.md")),
    (1, Some("docs/d.md")),
];

const DOCS: [&str; 3] = ["docs/a.md", "docs/b.md", "docs/c.md"];

/// Every place a pull can stop, for logs whose files leave, return, and take
/// each other's names.
#[test]
fn a_pull_that_stops_anywhere_applies_nothing_twice() {
    let [a, b, c] = DOCS.map(Some);
    let away = Some("private/x.md");
    let record = RECORD;
    let logs: [(&str, Log, Log, Log); 14] = [
        (
            "leaves and returns",
            vec![],
            vec![(1, a), (1, away), (1, a), (2, b), (3, c)],
            vec![],
        ),
        (
            "returns to a copy",
            vec![(1, a)],
            vec![(1, away), (1, a), (2, b), (3, c)],
            vec![],
        ),
        (
            "deleted and made again",
            vec![],
            vec![(1, a), (1, None), (2, a), (3, c)],
            vec![],
        ),
        (
            "a name taken over",
            vec![],
            vec![(1, a), (1, b), (2, a), (3, c)],
            vec![],
        ),
        (
            "moved again meanwhile",
            vec![(1, a)],
            vec![(1, b), (2, a), (3, c)],
            vec![(1, away)],
        ),
        (
            "saved and deleted",
            vec![(1, a)],
            vec![(1, a), (1, None), (2, b), (3, c)],
            vec![],
        ),
        (
            "the same for a new file",
            vec![],
            [&[(1, a)], &ON_THE_WAY[..]].concat(),
            vec![],
        ),
        (
            "a name taken over on the way",
            vec![(1, a)],
            ON_THE_WAY.to_vec(),
            vec![],
        ),
        ("renamed", vec![], vec![(1, a), (1, b), (3, c)], vec![]),
        (
            "renamed and deleted",
            vec![(1, a)],
            vec![(1, b), (1, None), (2, a), (3, c)],
            vec![],
        ),
        (
            "made and deleted",
            vec![],
            vec![(1, a), (1, None), (3, c)],
            vec![],
        ),
        (
            "a record comes back meanwhile",
            vec![(record, a)],
            vec![(record, b), (record, None), (2, b), (3, c)],
            vec![(record, a)],
        ),
        (
            "a record leaves meanwhile",
            vec![],
            vec![(record, a), (record, b), (2, a), (3, c)],
            vec![(record, away), (2, b)],
        ),
        (
            "saved again meanwhile",
            vec![(1, a), (2, b)],
            vec![(1, away), (2, None), (1, a), (2, b), (2, c)],
            vec![(1, a), (3, b)],
        ),
    ];
    let mut wrong = Vec::new();
    for (name, held, news, later) in logs {
        for levels in LEVELS {
            let access = levels[0];
            let (_scratch, base) = copy_of(&held, access);
            let log: Log = held.iter().chain(&news).copied().collect();
            let mut stops = vec![Stop::No, Stop::EachFile, Stop::Page];
            stops.extend((held.len()..log.len()).map(Stop::File));
            stops.extend((1..=write_points(&base, &log, access)).map(Stop::Crash));
            for stop in stops {
                let run =
                    std::panic::AssertUnwindSafe(|| drop(pull(&base, &log, levels, stop, &later)));
                if std::panic::catch_unwind(run).is_err() {
                    wrong.push(format!("{name} at {levels:?}: {stop:?}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// The first try, at View, saw only that the file left its old name.
#[test]
fn a_rename_that_was_a_delete_before_reaches_history() {
    let held = vec![(1, Some("docs/a.md"))];
    let log: Log = held.iter().chain(&ON_THE_WAY).copied().collect();
    let (_scratch, base) = copy_of(&held, ShareAccess::View);
    let engine = pull(&base, &log, LEVELS[2], Stop::File(3), &vec![]);
    let named = "SELECT count(*) FROM moments WHERE path='docs/b.md'";
    let count = engine.read_with(|conn| conn.query_row(named, [], |row| row.get::<_, i64>(0)));
    assert_eq!(count.expect("history"), 1);
}

#[test]
fn a_random_log_survives_a_stop_anywhere() {
    for seed in 1..=40_u64 {
        let mut state = seed;
        let mut roll = |sides: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            usize::try_from(state % sides as u64).unwrap()
        };
        let mut level = || [ShareAccess::View, ShareAccess::Comment, ShareAccess::Edit][roll(3)];
        let levels = [level(), level()];
        let mut log = Log::new();
        // No two files share a name at one time, as on the owner's disk.
        let rows = |count: usize, log: &mut Log, roll: &mut dyn FnMut(usize) -> usize| {
            for _ in 0..count {
                let file = [0, 1, RECORD, RECORD + 1][roll(4)];
                let path = [Some(DOCS[0]), Some(DOCS[1]), Some(DOCS[2]), None][roll(4)];
                let taken = [0, 1, RECORD, RECORD + 1].into_iter().any(|other| {
                    other != file && path.is_some() && path_before(log, other, log.len()) == path
                });
                log.push((file, path.filter(|_| !taken).or(Some("private/x.md"))));
            }
        };
        rows(roll(10), &mut log, &mut roll);
        let held = log.clone();
        rows(5 + roll(2 * PAGE), &mut log, &mut roll);
        let news = log.clone();
        rows(roll(4), &mut log, &mut roll);
        let later = log.split_off(news.len());
        let (_scratch, base) = copy_of(&held, levels[0]);
        for _ in 0..12 {
            let stop = match roll(6) {
                0 => Stop::EachFile,
                1 => Stop::Page,
                2 => Stop::File(held.len() + roll(news.len() - held.len())),
                _ => Stop::Crash(1 + roll(40)),
            };
            pull(&base, &news, levels, stop, &later);
        }
    }
}
