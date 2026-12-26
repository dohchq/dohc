use super::*;
use dohc_engine_domain::{DomainError, VersionedTextStore, WriteText};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::path::Path;

thread_local! {
    static WAL_THRESHOLD: std::cell::Cell<i32> = const { std::cell::Cell::new(0) };
    static WAL_CHECKPOINT_RAN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(super) fn observe_checkpoints(store: &mut EngineStore) {
    store
        .read_with(|c| {
            let threshold: i32 = c.query_row("PRAGMA wal_autocheckpoint", [], |r| r.get(0))?;
            WAL_THRESHOLD.set(threshold);
            Ok::<_, rusqlite::Error>(())
        })
        .unwrap();
    store
        .hooks_with(|c| {
            // Match sqlite3WalDefaultHook: same threshold, passive checkpoint,
            // and ignored checkpoint errors. This hook exists only in tests.
            c.wal_hook(Some(
                |wal: &mut rusqlite::hooks::Wal, frames: std::ffi::c_int| {
                    let threshold = WAL_THRESHOLD.get();
                    if threshold > 0 && frames >= threshold {
                        WAL_CHECKPOINT_RAN.set(true);
                        let _ = wal.checkpoint();
                    }
                    Ok(())
                },
            ))
        })
        .unwrap();
}

pub(super) fn begin_tick_measurement() {
    WAL_CHECKPOINT_RAN.set(false);
}

pub(super) fn report_slow_tick(duration: Duration, phase: &str) {
    if duration > ACTOR_SLICE_BUDGET {
        eprintln!(
            "slow links tick: phase={phase} actor_us={} wal_checkpoint_ran={}",
            duration.as_micros(),
            WAL_CHECKPOINT_RAN.get()
        );
    }
}

fn open(path: &Path) -> EngineStore {
    EngineStore::open_for_actor(path, 1, None, None).unwrap()
}
fn client_busy_budget() -> Duration {
    static BUDGET: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();
    *BUDGET.get_or_init(|| {
        let policy: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/workspace-engine-client/src/daemon/storeBusyRetry.json"
        ))
        .unwrap();
        Duration::from_millis(policy["engineStoreBusyRetryMs"].as_u64().unwrap())
    })
}
fn write(s: &mut EngineStore, object: &str, path: &str, text: &str, n: i64) {
    write_fixture(s, object, path, text, n, true);
}
fn write_deferred(s: &mut EngineStore, object: &str, path: &str, text: &str, n: i64) {
    write_fixture(s, object, path, text, n, false);
}
fn write_fixture(
    s: &mut EngineStore,
    object: &str,
    path: &str,
    text: &str,
    n: i64,
    seed_empty: bool,
) {
    // Ordinary invalidation fixtures begin with a completed empty seed. Tests
    // for startup use write_deferred and exercise the production obligation.
    let input = WriteText {
        workspace_id: "ws".into(),
        version_id: "main".into(),
        object_id: object.into(),
        path: path.into(),
        text: text.into(),
        moment_id: format!("m-{object}-{n}"),
        metadata_origin: "test".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: n,
        request_id: None,
    };
    retry_file_locked("link fixture write", || {
        VersionedTextStore::new(s).ensure_main_version("ws", "main", 1, &NoFaults)?;
        if seed_empty {
            while seed_step(s)? {}
        }
        VersionedTextStore::new(s).write_text(&input, &NoFaults)
    });
}

fn count(s: &EngineStore, table: &str) -> i64 {
    s.read_with(|c| c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)))
        .unwrap()
}
fn retry_file_locked<T, E: Into<DomainError>>(
    label: &str,
    mut operation: impl FnMut() -> Result<T, E>,
) -> T {
    let deadline = Instant::now() + client_busy_budget();
    let mut backoff = Duration::from_millis(5);
    loop {
        match operation().map_err(Into::into) {
            Ok(value) => return value,
            Err(DomainError::Storage(StorageError::FileLocked)) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "{label} stayed FileLocked until the client busy deadline"
                );
                std::thread::sleep(backoff.min(remaining));
                backoff = (backoff * 2).min(Duration::from_millis(200));
            }
            Err(error) => panic!("{label} failed: {error:?}"),
        }
    }
}

pub(crate) fn drain(s: &mut EngineStore) {
    for _ in 0..10000 {
        if retry_file_locked("link alias seeding", || seed_step(s)) {
            continue;
        }
        let jobs = prepare_batch(s, SOURCE_SLICE).unwrap();
        if jobs.is_empty() {
            if retry_file_locked("link cleanup", || gc_step(s))
                || retry_file_locked("link reseeding", || reseed_step(s))
            {
                continue;
            }
            return;
        }
        let mut staged: std::collections::VecDeque<_> = jobs
            .into_iter()
            .map(|(w, h)| Staged::new(parser::parse(w, h.unwrap()).unwrap()))
            .collect();
        while !staged.is_empty() {
            retry_file_locked("link batch staging", || stage_batch(&mut staged, s));
        }
    }
    panic!("drain did not make progress");
}
fn certified_literals(s: &EngineStore) -> Vec<String> {
    s.read_with(|c|c.prepare("SELECT l.literal FROM links l JOIN link_sources s USING(workspace_id,version_id,object_id,index_key) WHERE l.object_id='a' ORDER BY ordinal")?.query_map([],|r|r.get(0))?.collect::<rusqlite::Result<_>>()).unwrap()
}

#[test]
fn writable_actor_drains_mount_store_and_read_only_actor_leaves_queue() {
    use crate::WorkspaceSupervisor;
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut s = open(&db);
    write(&mut s, "a", "a.md", "[[b]]", 2);
    drop(s);
    let supervisor = WorkspaceSupervisor::new();
    let read = supervisor.open_read_only(&db).unwrap().actor;
    let observer = EngineStore::open_read_only(&db).unwrap();
    assert_eq!(count(&observer, "link_pending"), 1);
    assert_eq!(read.link_drain_metrics().actor_batches, 0);
    drop(observer);
    supervisor.close(&db).unwrap();
    let mut s = open(&db);
    drain(&mut s);
    drop(s);
    let actor = supervisor.open(&db, 1).unwrap().actor;
    let deadline = Instant::now() + Duration::from_secs(30);
    let observer = EngineStore::open_read_only(&db).unwrap();
    while actor.link_drain_metrics().actor_batches == 0 {
        assert!(Instant::now() < deadline, "actor idle deadline");
        std::thread::yield_now();
    }
    assert_eq!(actor.link_drain_metrics().certified_sources, 0);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let settled = Instant::now();
    runtime
        .block_on(actor.versioned_text_write(
            WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: "a".into(),
                path: "a.md".into(),
                text: "[[changed]]".into(),
                moment_id: "after-idle".into(),
                metadata_origin: "test".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 3,
                request_id: None,
            },
            std::sync::Arc::new(NoFaults),
            crate::CancellationToken::new(),
        ))
        .unwrap();
    while count(&observer, "link_pending") != 0 || actor.link_drain_metrics().certified_sources != 1
    {
        assert!(Instant::now() < deadline, "idle actor drain deadline");
        std::thread::yield_now();
    }
    eprintln!(
        "after-idle settle-to-index: {} ms; whole-tick metrics: {:?}",
        settled.elapsed().as_millis(),
        actor.link_drain_metrics()
    );
    assert_eq!(certified_literals(&observer), vec!["changed"]);
    drop(observer);
    supervisor.close(&db).unwrap();
}
#[test]
fn a_thematic_break_does_not_start_a_list() {
    for marker in ["* * *", "- - -"] {
        let body = format!("{marker}\n\n    [[plan]]\n    # sample\n\n# Actual");
        assert!(parser::extract(&body).unwrap().is_empty());
        assert_eq!(parser::first_heading(&body).as_deref(), Some("Actual"));
    }
}

#[test]
fn malformed_outer_destinations_leave_inner_links_visible() {
    for suffix in ["unclosed".to_owned(), format!("{})", "x".repeat(2050))] {
        let body = format!("[outer [guide](guide.md)]({suffix}");
        let links = parser::extract(&body).unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].literal, "guide.md");
    }
}

#[test]
fn an_outer_label_cannot_consume_an_inner_markdown_link() {
    for body in [
        "[unfinished\n\n[guide](guide.md)\n\n](other.md)",
        "[see [guide](guide.md)](other.md)",
    ] {
        let links = parser::extract(body).unwrap();
        assert_eq!(links.len(), 1, "{body}");
        assert_eq!(links[0].literal, "guide.md", "{body}");
    }
}

#[test]
fn list_code_and_nested_labels_preserve_link_destinations() {
    for (body, expected) in [
        ("- a\n  - b\n    - [[target]]", "target"),
        ("1. a\n    - [[target]]", "target"),
        ("-     [[code]]\n\n[[target]]", "target"),
        ("    - [[code]]\n\n[[target]]", "target"),
        (
            "A stray ` tick.\n \n[[target]]\n\nAnother ` tick.",
            "target",
        ),
        ("```code``` says\n\n[[target]]", "target"),
        ("- ```js\n  [[code]]\n  ```\n\n[[target]]", "target"),
        (
            "1. ```sh\n   [[code]]\n   ```\n2. next\n\n[[target]]",
            "target",
        ),
        ("[![logo](logo.png)](about.md)", "about.md"),
        ("[see [1] here](notes.md)", "notes.md"),
        ("| Col |\n| --- |\n| [[target\\|label]] |", "target"),
    ] {
        let links = parser::extract(body).unwrap();
        assert_eq!(links.len(), 1, "{body}");
        assert_eq!(links[0].literal, expected, "{body}");
        assert_eq!(&body[links[0].destination.clone()], expected, "{body}");
    }
}

#[test]
fn indexed_note_titles_skip_metadata_and_code() {
    let scratch = ScratchDir::new().unwrap();
    let mut store = open(&engine_db_path(&scratch).unwrap());
    for (id, body) in [
        ("a", "---\n# imported\n---\n# Guide"),
        ("b", "```sh\n# install\n```\n\n# Setup"),
        ("c", "```sh\n# install\n```"),
    ] {
        write(&mut store, id, &format!("{id}.md"), body, 2);
    }
    drain(&mut store);
    let titles = store
        .read_with(|c| {
            c.prepare("SELECT title FROM link_sources ORDER BY object_id")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap();
    assert_eq!(titles, ["Guide", "Setup", "c"]);
    assert_eq!(parser::first_heading("# C# ##").as_deref(), Some("C#"));
    assert_eq!(parser::first_heading("# C#").as_deref(), Some("C#"));
}

#[test]
fn stale_page_positions_are_invalid_input() {
    let cursor =
        query::encode_cursor("ws", "first", "subject", &("a".into(), 1, false, false)).unwrap();
    assert!(matches!(
        query::decode_cursor("ws", "next", "subject", Some(cursor)),
        Err(crate::RuntimeError::Domain(
            DomainError::InvalidInput { .. }
        ))
    ));
}

#[test]
fn extractor_matches_renderer_fixtures() {
    let fixtures: serde_json::Value = serde_json::from_str(include_str!("parity.json")).unwrap();
    for fixture in fixtures["extract"].as_array().unwrap() {
        let text = fixture["text"].as_str().unwrap();
        let mut actual: Vec<_> = parser::extract(text)
            .unwrap()
            .into_iter()
            .map(|o| (o.kind.to_owned(), o.literal))
            .collect();
        let mut expected: Vec<_> = fixture["links"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                (
                    v[0].as_str().unwrap().to_owned(),
                    v[1].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected, "{}", fixture["name"]);
    }
}

#[path = "incoming_tests.rs"]
mod incoming_tests;

#[path = "query_tests.rs"]
mod query_tests;

#[path = "edges_tests.rs"]
mod edges_tests;
