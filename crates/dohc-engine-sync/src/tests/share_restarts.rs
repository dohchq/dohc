//! A share pull that stops anywhere and starts over leaves the files an
//! unbroken one does.

use std::path::PathBuf;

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
    relay_to(log, access, unanswered, log.len())
}

/// The same with the rows before `end` only.
fn relay_to(log: &Log, access: ShareAccess, unanswered: &[usize], end: usize) -> PagedShareRelay {
    let pages = (0..=end).map(|from| {
        let to = (from + PAGE).min(end);
        let page = ShareViewResponse {
            reach_signatures: None,
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: (from..to).filter_map(|at| serve(log, at, access)).collect(),
            next_cursor: i64::try_from(to).unwrap(),
            has_more: to < end,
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

/// The files on disk, by the hash of their text.
type Disk = BTreeMap<String, String>;

/// A copy, and the disk that its caller writes from what each pull reports.
struct Copy {
    engine: EngineStore,
    disk: Disk,
}

impl Copy {
    /// One page. Whether the log holds more.
    fn page(
        &mut self,
        relay: PagedShareRelay,
        access: ShareAccess,
        commit: bool,
        faults: &dyn FaultInjector,
    ) -> Result<bool, RelayError> {
        let grant = ShareGrant {
            reach: None,
            scope: crate::ShareScope::Paths(vec!["docs".to_owned()]),
            version_id: None,
            access,
        };
        let client = RelaySyncClient::new(relay);
        let pull = client.pull_share_view(&mut self.engine, "ws", "share", &grant, faults)?;
        assert!(pull.refusals.is_empty(), "{:?}", pull.refusals);
        if commit {
            let held = files(&self.engine);
            for change in pull.changed_paths {
                match held.get(&change.path) {
                    Some((_, sha)) if change.operation == "write" => {
                        self.disk.insert(change.path, sha.clone());
                    }
                    held => {
                        assert!(held.is_none(), "{} is reported gone", change.path);
                        assert_eq!(change.operation, "delete", "{}", change.path);
                        self.disk.remove(&change.path);
                    }
                }
            }
            let cursor = &pull.pending_cursor;
            client.commit_share_view_cursor(&mut self.engine, "ws", cursor, faults)?;
        }
        Ok(pull.has_more)
    }

    fn pull(&mut self, log: &Log, access: ShareAccess) {
        while self
            .page(relay(log, access, &[]), access, true, &NoFaults)
            .expect("pull")
        {}
    }

    /// What the person does, in the app and so on disk, where they can.
    fn does(&mut self, act: Act, now: usize) {
        let held = files(&self.engine);
        let mut versions = VersionedTextStore::new(&mut self.engine);
        let id = format!("mine-{now}");
        let now_ms = 1_000 + i64::try_from(now).unwrap();
        match act {
            Act::Write(path) => {
                let text = format!("the person's {now}");
                let input = dohc_engine_domain::WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: held
                        .get(path)
                        .map_or_else(|| id.clone(), |(id, _)| id.clone()),
                    path: path.to_owned(),
                    text: text.clone(),
                    moment_id: id,
                    metadata_origin: "user".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                    request_id: None,
                };
                versions
                    .write_text(&input, &NoFaults)
                    .expect("the person's file");
                let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
                self.disk.insert(path.to_owned(), sha);
            }
            Act::Move(from, to) => {
                let Some((_, sha)) = held.get(from).filter(|_| !held.contains_key(to)) else {
                    return;
                };
                let input = dohc_engine_domain::RenameTextFile {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    from_path: from.to_owned(),
                    to_path: to.to_owned(),
                    moment_id: id,
                    request_id: None,
                    metadata_origin: "user".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                };
                versions
                    .rename_text_file(&input, &NoFaults)
                    .expect("the person's move");
                self.disk.remove(from);
                self.disk.insert(to.to_owned(), sha.clone());
            }
        }
    }
}

/// The last row that changed a file of the copy.
fn applied_row(engine: &EngineStore) -> usize {
    let sql = "SELECT max(log_head) FROM share_view_fences";
    let row = |conn: &rusqlite::Connection| conn.query_row(sql, [], |row| row.get(0));
    let row: Option<i64> = engine.read_with(row).expect("applied");
    usize::try_from(row.unwrap_or(0)).unwrap()
}

/// What the person does between two tries.
#[derive(Debug, Clone, Copy)]
enum Act {
    /// Makes a file, or edits the one there.
    Write(&'static str),
    Move(&'static str, &'static str),
}

/// What the rows after `applied` leave of `held`, and the paths where that
/// depends on which of them the relay serves.
fn after(mut held: Files, log: &Log, applied: usize) -> (Files, BTreeSet<String>) {
    let mut open = BTreeSet::new();
    for at in applied..log.len() {
        let id = token(log[at].0);
        // One received before objects had names is known by its path.
        if let Some((held, _)) = path_before(log, log[at].0, at).and_then(|path| held.get_mut(path))
            && held.starts_with("object-share-")
        {
            held.clone_from(&id);
        }
        let was = held
            .iter()
            .find(|(_, (held, _))| *held == id)
            .map(|(path, _)| path.clone());
        let (from, to) = (
            path_before(log, log[at].0, at),
            path_before(log, log[at].0, at + 1),
        );
        // The person moved it: a row in between could move it back, if served.
        let moved = was
            .clone()
            .filter(|was| from.is_some_and(|from| from != was));
        open.extend(moved.clone());
        let Some(to) = to else {
            if let Some(was) = was.filter(|_| from.is_some() && moved.is_none()) {
                held.remove(&was);
            }
            continue;
        };
        if let Some(was) = was {
            held.remove(&was);
        }
        if held.insert(to.to_owned(), (id, sha(at))).is_some() {
            open.insert(to.to_owned());
        }
    }
    let shared = owned(log);
    open.retain(|path| !shared.contains_key(path));
    (held, open)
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
fn write_points(base: &Base, log: &Log, access: ShareAccess) -> usize {
    let (_scratch, mut copy) = base.copy();
    let count = CrashAt(AtomicUsize::new(usize::MAX));
    let relay = relay(log, access, &[]);
    copy.page(relay, access, true, &count).expect("page");
    usize::MAX - count.0.into_inner()
}

/// A closed copy that has read some of the log.
struct Base {
    /// Received before the relay named objects.
    unnamed: bool,
    _scratch: ScratchDir,
    database: PathBuf,
    disk: Disk,
}

impl Base {
    fn new(held: &Log, access: ShareAccess, unnamed: bool) -> Self {
        let (scratch, database, mut engine) = open_store();
        seed_replication_version(&mut engine, "main", "main");
        let disk = Disk::new();
        let mut copy = Copy { engine, disk };
        let mut more = !held.is_empty();
        while more {
            let mut relay = relay(held, access, &[]);
            for op in relay.view_pages.values_mut().flat_map(|page| &mut page.ops) {
                if unnamed {
                    op.payload.as_object_mut().unwrap().remove("objectId");
                }
            }
            more = copy.page(relay, access, true, &NoFaults).expect("held");
        }
        Self {
            unnamed,
            _scratch: scratch,
            database,
            disk: copy.disk,
        }
    }

    fn copy(&self) -> (ScratchDir, Copy) {
        let scratch = ScratchDir::new().expect("scratch");
        let database = engine_db_path(&scratch).expect("path");
        std::fs::copy(&self.database, &database).expect("copy the store");
        let engine = EngineStore::open(&database, 1).expect("open");
        let disk = self.disk.clone();
        (scratch, Copy { engine, disk })
    }
}

/// Brings a copy to `log`, stopping its first page once at the first `levels`.
/// The person does `acts` and the owner writes `later`, and it goes on at the
/// second level.
fn pull(base: &Base, log: &Log, levels: [ShareAccess; 2], stop: Stop, acts: &[Act], later: &Log) {
    let [access, next] = levels;
    let (scratch, mut copy) = base.copy();
    let mut attempt = |commit, unanswered: &[usize], faults: &dyn FaultInjector| {
        copy.page(relay(log, access, unanswered), access, commit, faults)
    };
    // Whether the page got to its end, so that the person has seen all of it.
    let mut whole = true;
    match stop {
        Stop::No => whole = false,
        Stop::EachFile => {
            // Each start gets one more file.
            let mut unanswered: Vec<usize> = (0..log.len()).collect();
            while attempt(false, &unanswered, &NoFaults).is_err() {
                unanswered.remove(0);
            }
        }
        Stop::File(row) => whole = attempt(false, &[row], &NoFaults).is_ok(),
        Stop::Crash(point) => {
            // Its cursor says what it got to.
            whole = false;
            let _ = attempt(true, &[], &CrashAt(AtomicUsize::new(point)));
        }
        Stop::Page => drop(attempt(false, &[], &NoFaults).expect("page")),
    }
    let disk = std::mem::take(&mut copy.disk);
    drop(copy);
    let database = engine_db_path(&scratch).expect("path");
    let engine = EngineStore::open(&database, 1).expect("restart");
    let mut copy = Copy { engine, disk };
    for (now, act) in acts.iter().enumerate() {
        copy.does(*act, now);
    }
    let rows = log.len();
    let log: Log = log.iter().chain(later).copied().collect();
    let read = read_share_cursor(&copy.engine, "ws", "share", CursorKind::ShareView);
    let read = usize::try_from(read.expect("cursor")).unwrap();
    let read = if whole && read < rows {
        rows.min(read + PAGE)
    } else {
        read
    };
    let (expected, open) = after(
        files(&copy.engine),
        &log,
        applied_row(&copy.engine).max(read),
    );
    copy.pull(&log, next);
    let context = format!("{stop:?} at {levels:?}, {acts:?}, of {log:?}");
    let settled = |mut files: Files| {
        files.retain(|path, _| !open.contains(path));
        if base.unnamed {
            files.values_mut().for_each(|(object, _)| object.clear());
        }
        files
    };
    let held = files(&copy.engine);
    assert_eq!(settled(held.clone()), settled(expected), "{context}");
    if acts.is_empty() {
        assert_eq!(settled(held.clone()), settled(owned(&log)), "{context}");
    }
    let written = |files: &Files| -> Disk {
        let texts = files
            .iter()
            .map(|(path, (_, sha))| (path.clone(), sha.clone()));
        texts.collect()
    };
    assert_eq!(copy.disk, written(&held), "on disk, {context}");

    // Every row that applied says nothing new, in any form.
    let applied = applied_row(&copy.engine);
    let moments = |copy: &Copy| {
        let count = |conn: &rusqlite::Connection| {
            conn.query_row("SELECT count(*) FROM moments", [], |row| {
                row.get::<_, i64>(0)
            })
        };
        copy.engine.read_with(count).expect("moments")
    };
    let before = moments(&copy);
    for access in [ShareAccess::View, ShareAccess::Edit] {
        copy.engine
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM share_view_cursors", [])
                    .map_err(SyncError::persist)
            })
            .expect("start over");
        while copy
            .page(
                relay_to(&log, access, &[], applied),
                access,
                true,
                &NoFaults,
            )
            .expect("again")
        {}
        assert_eq!(files(&copy.engine), held, "again at {access:?}, {context}");
        assert_eq!(
            copy.disk,
            written(&held),
            "on disk, again at {access:?}, {context}"
        );
        assert_eq!(moments(&copy), before, "again at {access:?}, {context}");
    }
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

#[test]
fn a_stopped_pull_applies_nothing_twice_for_a_viewer() {
    stops_anywhere(LEVELS[0]);
}

#[test]
fn a_stopped_pull_applies_nothing_twice_for_an_editor() {
    stops_anywhere(LEVELS[1]);
}

#[test]
fn a_stopped_pull_applies_nothing_twice_for_a_viewer_who_becomes_an_editor() {
    stops_anywhere(LEVELS[2]);
}

#[test]
fn a_stopped_pull_applies_nothing_twice_for_an_editor_who_becomes_a_viewer() {
    stops_anywhere(LEVELS[3]);
}

/// Where a pull can stop, for logs whose files leave, return, and take each
/// other's names, and for what the person does in between.
fn stops_anywhere(levels: [ShareAccess; 2]) {
    let [a, b, c] = DOCS.map(Some);
    let away = Some("private/x.md");
    let record = RECORD;
    let logs: [(&str, Log, Log, Log); 16] = [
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
        (
            "deleted later",
            vec![(1, a), (2, b)],
            vec![(3, c), (1, None)],
            vec![],
        ),
        (
            "a record came and went",
            vec![(1, a)],
            vec![(record, b), (record, None)],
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
    let mine = [
        Act::Write(DOCS[0]),
        Act::Write(DOCS[1]),
        Act::Write("docs/mine.md"),
    ];
    let moved = [
        Act::Write("docs/mine.md"),
        Act::Move(DOCS[1], "docs/moved.md"),
        Act::Move("docs/mine.md", DOCS[0]),
        Act::Move("docs/mine.md", DOCS[1]),
    ];
    // The names of shared files change hands.
    let swapped = [
        Act::Move(DOCS[0], "docs/moved.md"),
        Act::Move(DOCS[1], DOCS[0]),
    ];
    let taken = [Act::Move(DOCS[0], DOCS[1])];
    for (name, held, news, later) in logs {
        println!("{name}");
        let base = Base::new(&held, levels[0], false);
        let unnamed = (!held.is_empty()).then(|| Base::new(&held, levels[0], true));
        let log: Log = held.iter().chain(&news).copied().collect();
        let mut stops = vec![Stop::No, Stop::EachFile, Stop::Page];
        stops.extend((held.len()..log.len()).map(Stop::File));
        for stop in &stops[2..] {
            for acts in [&[][..], &mine, &moved, &swapped, &taken] {
                pull(&base, &log, levels, *stop, acts, &later);
            }
            for acts in [&[][..], &mine] {
                if let Some(unnamed) = &unnamed {
                    pull(unnamed, &log, levels, *stop, acts, &later);
                }
            }
        }
        // Each write has a point before its commit and one after.
        let points = write_points(&base, &log, levels[0]);
        stops.truncate(2);
        stops.extend((1..=points).step_by(3).map(Stop::Crash));
        for stop in stops {
            pull(&base, &log, levels, stop, &[], &later);
        }
    }
}

#[test]
fn a_random_log_survives_a_stop_anywhere() {
    for seed in 1..=24_u64 {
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
                let path = [
                    Some(DOCS[0]),
                    Some(DOCS[1]),
                    Some(DOCS[2]),
                    None,
                    Some("private/x.md"),
                ];
                let path = path[roll(5)];
                let taken = [0, 1, RECORD, RECORD + 1].into_iter().any(|other| {
                    other != file && path.is_some() && path_before(log, other, log.len()) == path
                });
                let away = Some("private/x.md");
                log.push((file, if taken { away } else { path }));
            }
        };
        rows(roll(10), &mut log, &mut roll);
        let held = log.clone();
        rows(5 + roll(2 * PAGE), &mut log, &mut roll);
        let news = log.clone();
        rows(roll(4), &mut log, &mut roll);
        let later = log.split_off(news.len());
        let base = Base::new(&held, levels[0], roll(4) == 0);
        for _ in 0..12 {
            let stop = match roll(6) {
                0 => Stop::EachFile,
                1 => Stop::Page,
                2 => Stop::File(held.len() + roll(news.len() - held.len())),
                _ => Stop::Crash(1 + roll(40)),
            };
            let paths = [DOCS[0], DOCS[1], DOCS[2], "docs/mine.md"];
            let acts: Vec<Act> = (0..roll(5))
                .map(|_| match roll(2) {
                    0 => Act::Write(paths[roll(4)]),
                    _ => Act::Move(paths[roll(4)], paths[roll(4)]),
                })
                .collect();
            pull(&base, &news, levels, stop, &acts, &later);
        }
    }
}
