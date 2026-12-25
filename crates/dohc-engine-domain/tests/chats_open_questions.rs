use dohc_engine_domain::{
    ChatActorKind, ChatChannelKind, ChatThreadLane, CreateFileThread, LinkedChatStore, NoFaults,
    OPEN_QUESTIONS_MAX, OpenQuestions, ResolveDecision, SendMessage, StartChannelThread,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::Connection;
use std::time::{Duration, Instant};

const WS: &str = "home";
const OWNER: &str = "owner";
const NO_FAULTS: NoFaults = NoFaults;

fn store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let path = engine_db_path(&scratch).expect("db path");
    let mut store = EngineStore::open(&path, 1).expect("store");
    channel(&mut store, "general", ChatChannelKind::Channel);
    (scratch, store)
}

fn channel(store: &mut EngineStore, id: &str, kind: ChatChannelKind) {
    LinkedChatStore::new(store)
        .create_channel(WS, id, id, kind, 1, &NO_FAULTS)
        .expect("channel");
}

fn sql(store: &mut EngineStore, statements: &str) {
    store
        .write_with(&NO_FAULTS, |tx| {
            let conn: &Connection = tx;
            conn.execute_batch(statements)
                .map_err(StorageError::persist_public)
        })
        .expect("sql");
}

fn ask(
    store: &mut EngineStore,
    channel_id: &str,
    id: &str,
    kind: ChatActorKind,
    account: Option<&str>,
    now_ms: i64,
) {
    LinkedChatStore::new(store)
        .start_channel_thread(
            &StartChannelThread {
                automation: None,
                workspace_id: WS.to_owned(),
                channel_id: channel_id.to_owned(),
                thread_id: format!("thread-{id}"),
                message_id: id.to_owned(),
                title: None,
                lane: ChatThreadLane::Posts,
                own_thread: false,
                author_kind: kind,
                // Everyone claims the same name, so only the account tells them apart.
                author_display_name: "Nova".to_owned(),
                author_owner_display_name: None,
                author_user_id: account.map(str::to_owned),
                origin: None,
                body: format!("Question {id}?"),
                needs_decision: true,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("ask");
}

fn ask_agent(store: &mut EngineStore, id: &str, now_ms: i64) {
    ask(store, "general", id, ChatActorKind::Agent, None, now_ms);
}

fn ask_on_file(store: &mut EngineStore, id: &str, object: &str, hint: Option<&str>, now_ms: i64) {
    let mut chats = LinkedChatStore::new(store);
    chats
        .create_thread(
            &CreateFileThread {
                workspace_id: WS.to_owned(),
                thread_id: format!("thread-{id}"),
                title: String::new(),
                linked_object_id: object.to_owned(),
                linked_path_hint: hint.map(str::to_owned),
                now_ms,
                request_id: format!("request-{id}"),
            },
            &NO_FAULTS,
        )
        .expect("file thread");
    chats
        .send_message(
            &SendMessage {
                workspace_id: WS.to_owned(),
                thread_id: format!("thread-{id}"),
                message_id: id.to_owned(),
                author_kind: ChatActorKind::Agent,
                author_display_name: "Nova".to_owned(),
                author_owner_display_name: None,
                author_user_id: None,
                parent_message_id: None,
                origin: None,
                body: format!("Question {id}?"),
                needs_decision: true,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                automation: None,
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("ask on file");
}

fn read(store: &mut EngineStore, owner: Option<&str>) -> OpenQuestions {
    LinkedChatStore::new(store)
        .open_questions(WS, owner)
        .expect("open questions")
}

fn ids(found: &OpenQuestions) -> Vec<&str> {
    found
        .questions
        .iter()
        .map(|question| question.message_id.as_str())
        .collect()
}

#[test]
fn a_home_with_no_account_lists_its_agents_questions_newest_first() {
    let (_scratch, mut store) = store();
    ask_agent(&mut store, "older", 10);
    ask_agent(&mut store, "newer", 30);
    ask_on_file(&mut store, "on-file", "object", Some("notes/a.md"), 20);
    ask(
        &mut store,
        "general",
        "by-person",
        ChatActorKind::Human,
        None,
        40,
    );

    let found = read(&mut store, None);
    assert_eq!(ids(&found), ["newer", "on-file", "older"]);
    assert!(!found.truncated);
    let newest = &found.questions[0];
    assert_eq!(newest.thread_id, "thread-newer");
    assert_eq!(newest.asked_at_ms, 30);
    assert_eq!(newest.channel_id.as_deref(), Some("general"));
    assert_eq!(newest.lane, ChatThreadLane::Posts);
    assert_eq!(found.questions[1].channel_id, None);

    let other = LinkedChatStore::new(&mut store);
    assert_eq!(
        other.open_questions("another", None).expect("other home"),
        OpenQuestions {
            questions: Vec::new(),
            truncated: false
        }
    );
    assert!(other.open_questions(WS, Some("  ")).is_err());
}

#[test]
fn only_the_owners_account_or_none_counts_whatever_the_name() {
    let (_scratch, mut store) = store();
    ask_agent(&mut store, "before-sign-in", 10);
    ask(
        &mut store,
        "general",
        "owners-agent",
        ChatActorKind::Agent,
        Some(OWNER),
        20,
    );
    ask(
        &mut store,
        "general",
        "recipients-agent",
        ChatActorKind::Agent,
        Some("recipient"),
        30,
    );
    ask(
        &mut store,
        "general",
        "recipient",
        ChatActorKind::Human,
        Some("recipient"),
        40,
    );

    let found = read(&mut store, Some(OWNER));
    assert_eq!(ids(&found), ["owners-agent", "before-sign-in"]);
    // What a rule leaves out isn't missing.
    assert!(!found.truncated);
    assert_eq!(ids(&read(&mut store, None)), ["before-sign-in"]);
}

#[test]
fn answered_and_deleted_questions_leave_the_list() {
    let (_scratch, mut store) = store();
    for (id, now_ms) in [("open", 10), ("answered", 20), ("deleted", 30)] {
        ask_agent(&mut store, id, now_ms);
    }
    LinkedChatStore::new(&mut store)
        .resolve_decision(
            &ResolveDecision {
                workspace_id: WS.to_owned(),
                thread_id: "thread-answered".to_owned(),
                message_id: "answered".to_owned(),
                resolved_by_message_id: "answered".to_owned(),
                chosen_option: None,
                now_ms: 40,
                request_id: "resolve".to_owned(),
            },
            &NO_FAULTS,
        )
        .expect("resolve");
    // A poll that outlives its message still names a deleted one.
    sql(
        &mut store,
        "UPDATE chat_messages SET body='', deleted_at_ms=50 WHERE message_id='deleted'",
    );
    assert_eq!(ids(&read(&mut store, None)), ["open"]);

    // A decision that names another thread than its message's is no question.
    sql(
        &mut store,
        "UPDATE chat_decisions SET thread_id='thread-answered' WHERE message_id='open'",
    );
    assert_eq!(ids(&read(&mut store, None)), Vec::<&str>::new());
}

#[test]
fn direct_messages_placeholders_and_joined_groups_are_left_out() {
    let (_scratch, mut store) = store();
    let agent_chat = LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "default", "My agent", 1, &NO_FAULTS)
        .expect("agent chat")
        .channel_id;
    channel(&mut store, "direct", ChatChannelKind::Dm);
    channel(&mut store, "joined", ChatChannelKind::Channel);
    channel(&mut store, "placeholder", ChatChannelKind::Channel);
    for (now_ms, (id, name)) in [
        ("general", "general"),
        (agent_chat.as_str(), "agent-chat"),
        ("direct", "direct"),
        ("joined", "joined"),
        ("placeholder", "placeholder"),
    ]
    .into_iter()
    .enumerate()
    {
        ask(
            &mut store,
            id,
            &format!("in-{name}"),
            ChatActorKind::Agent,
            Some(OWNER),
            now_ms as i64 + 10,
        );
    }
    sql(
        &mut store,
        "INSERT OR IGNORE INTO chat_channel_wire_ids (workspace_id, wire_id, channel_id) \
           VALUES ('home', 'wire-joined', 'joined'); \
         INSERT INTO chat_joined_channels (workspace_id, wire_id) VALUES ('home', 'wire-joined'); \
         INSERT INTO chat_channel_placeholders (workspace_id, channel_id, wire_id) \
           VALUES ('home', 'placeholder', 'wire-placeholder');",
    );
    let found = read(&mut store, Some(OWNER));
    assert_eq!(ids(&found), ["in-agent-chat", "in-general"]);
    assert!(!found.truncated);
    assert_eq!(found.questions[0].channel_id, Some(agent_chat));
    assert_eq!(found.questions[0].lane, ChatThreadLane::Chat);
}

#[test]
fn a_chat_on_a_hidden_file_is_left_out_wherever_its_path_is_known_from() {
    let (_scratch, mut store) = store();
    ask_on_file(&mut store, "shown", "shown", Some("notes/a.md"), 10);
    ask_on_file(&mut store, "moved", "moved", Some("notes/b.md"), 20);
    ask_on_file(&mut store, "deleted", "deleted", Some("notes/c.md"), 30);
    ask_on_file(&mut store, "deleted-too", "deleted", Some("notes/c.md"), 31);
    ask_on_file(&mut store, "hinted", "hinted", Some("notes/d.md"), 40);
    ask_on_file(&mut store, "unknown", "unknown", None, 50);
    assert_eq!(
        ids(&read(&mut store, None)),
        ["hinted", "deleted-too", "deleted", "moved", "shown"]
    );

    sql(
        &mut store,
        "INSERT INTO versioned_workspaces (workspace_id, main_version_id) VALUES ('home', 'main'); \
         INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
           VALUES ('home', 'main', 'main', 'Main', 1); \
         INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
           VALUES ('home', 'shown', 1), ('home', 'moved', 1); \
         INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
           VALUES ('home', 'main', 'notes/a.md', 'shown'), ('home', 'main', '.env', 'moved'); \
         UPDATE chat_threads SET linked_path_hint='.env' WHERE thread_id='thread-deleted'; \
         UPDATE chat_threads SET linked_path_hint='.dohc/x.md' WHERE thread_id='thread-hinted';",
    );
    let found = read(&mut store, None);
    assert_eq!(ids(&found), ["shown"]);
    assert!(!found.truncated);

    // The thread's own hint hides it, wherever its file is now.
    sql(
        &mut store,
        "UPDATE chat_threads SET linked_path_hint='.env' WHERE thread_id='thread-shown'",
    );
    assert_eq!(ids(&read(&mut store, None)), Vec::<&str>::new());
}

/// `object`'s last change in `version`, at `path`.
fn moment(store: &mut EngineStore, order: i64, version: &str, object: &str, path: &str) {
    sql(
        store,
        &format!(
            "INSERT INTO moments (workspace_id, moment_order, moment_id, version_id, object_id, \
               path, recorded_at_ms, operation, after_blob_sha256, before_present, \
               metadata_origin, after_content_kind) \
             SELECT 'home', {order}, 'moment-{order}', '{version}', '{object}', '{path}', \
               {order}, 'write', sha256, 1, 'test', 'text' FROM blobs LIMIT 1;"
        ),
    );
}

#[test]
fn a_file_deleted_from_the_active_version_goes_by_its_last_paths() {
    let (_scratch, mut store) = store();
    for (now_ms, id) in ["last-shown", "last-hidden", "drafted", "draft-changed"]
        .into_iter()
        .enumerate()
    {
        let hint = (id != "last-shown").then_some("notes/a.md");
        ask_on_file(&mut store, id, id, hint, now_ms as i64 + 10);
    }
    sql(
        &mut store,
        "INSERT INTO versioned_workspaces (workspace_id, main_version_id) VALUES ('home', 'main'); \
         INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
           VALUES ('home', 'main', 'main', 'Main', 1), ('home', 'draft', 'fork', 'Draft', 1); \
         INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
           VALUES ('home', 'last-shown', 1), ('home', 'last-hidden', 1), \
             ('home', 'drafted', 1), ('home', 'draft-changed', 1); \
         INSERT INTO blobs (sha256, text, byte_length) \
           VALUES (lower(hex(zeroblob(32))), '', 0); \
         INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
           VALUES ('home', 'draft', 'notes/b.md', 'drafted');",
    );
    assert_eq!(
        ids(&read(&mut store, None)),
        ["draft-changed", "drafted", "last-hidden"]
    );

    moment(&mut store, 1, "main", "last-shown", "notes/c.md");
    moment(&mut store, 2, "main", "last-hidden", ".env");
    // A draft still shows this one, and changed the next after it was deleted.
    moment(&mut store, 3, "main", "drafted", ".env");
    // It was moved onto a hidden path last, by a computer whose clock is behind.
    moment(&mut store, 4, "main", "draft-changed", "notes/a.md");
    sql(
        &mut store,
        "UPDATE moments SET recorded_at_ms=1000 WHERE moment_id='moment-4'",
    );
    moment(&mut store, 5, "main", "draft-changed", ".env");
    moment(&mut store, 6, "draft", "draft-changed", "notes/d.md");
    let found = read(&mut store, None);
    assert_eq!(ids(&found), ["last-shown"]);
    assert!(!found.truncated);
}

#[test]
fn a_question_the_answer_cannot_hold_is_left_out_and_counted() {
    for change in [
        "UPDATE chat_messages SET created_at_ms=-1 WHERE message_id='odd'",
        // 200 characters, and one more in the UTF-16 units the desktop counts.
        "UPDATE chat_messages SET message_id=printf('%.199c', 'x') || '\u{1F600}' \
           WHERE message_id='odd'; \
         UPDATE chat_decisions SET message_id=printf('%.199c', 'x') || '\u{1F600}' \
           WHERE message_id='odd'",
    ] {
        let (_scratch, mut store) = store();
        ask_agent(&mut store, "plain", 10);
        ask_agent(&mut store, "odd", 20);
        sql(&mut store, change);
        let found = read(&mut store, None);
        assert_eq!(ids(&found), ["plain"]);
        assert!(found.truncated);
    }
}

#[test]
fn a_read_stopped_at_the_path_limit_says_so() {
    let (_scratch, mut store) = store();
    ask_on_file(&mut store, "older", "object", Some("notes/a.md"), 10);
    let threads = |from: i64, to: i64| {
        format!(
            "WITH RECURSIVE n(i) AS (SELECT {from} UNION ALL SELECT i+1 FROM n WHERE i<{to}) \
             INSERT INTO chat_threads (workspace_id, thread_id, title, created_at_ms, \
               updated_at_ms, linked_object_id, linked_path_hint) \
             SELECT 'home', printf('t-%07d', i), '', i, i, 'object', \
               CASE WHEN i%2 THEN 'notes/a.md' END FROM n;"
        )
    };
    sql(&mut store, &threads(1, 49_999));
    let found = read(&mut store, None);
    assert_eq!(ids(&found), ["older"]);
    assert!(!found.truncated);
    sql(&mut store, &threads(50_000, 50_000));
    let found = read(&mut store, None);
    assert_eq!(ids(&found), Vec::<&str>::new());
    assert!(found.truncated);
}

#[test]
fn a_list_cut_at_its_length_keeps_the_newest_and_says_so() {
    let (_scratch, mut store) = store();
    let most = i64::try_from(OPEN_QUESTIONS_MAX).expect("limit");
    seed(&mut store, most, most, "agent");
    assert!(!read(&mut store, None).truncated);

    ask_agent(&mut store, "newest", 1_000_000_000);
    let found = read(&mut store, None);
    assert_eq!(found.questions.len(), OPEN_QUESTIONS_MAX);
    assert!(found.truncated);
    assert_eq!(ids(&found)[0], "newest");
    assert!(!ids(&found).contains(&"seed-0000001"));
}

/// `total` questions, one to a thread, of which the first `open` are open.
fn seed(store: &mut EngineStore, total: i64, open: i64, kind: &str) {
    sql(
        store,
        &format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<{total}) \
             INSERT INTO chat_threads (workspace_id, thread_id, title, created_at_ms, \
               updated_at_ms, channel_id) \
             SELECT 'home', printf('seed-thread-%07d', i), '', i, i, 'general' FROM n; \
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<{total}) \
             INSERT INTO chat_messages (workspace_id, thread_id, message_order, message_id, \
               author_kind, author_display_name, body, created_at_ms) \
             SELECT 'home', printf('seed-thread-%07d', i), 1, printf('seed-%07d', i), '{kind}', \
               'Nova', printf('Question %d? %s', i, hex(zeroblob(200))), i FROM n; \
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<{total}) \
             INSERT INTO chat_decisions (workspace_id, thread_id, message_id, state, at_ms, \
               origin_id, origin_seq) \
             SELECT 'home', printf('seed-thread-%07d', i), printf('seed-%07d', i), \
               CASE WHEN i<={open} THEN 'open' ELSE 'resolved' END, i, 'local', i FROM n;"
        ),
    );
}

#[test]
fn a_read_stopped_at_the_open_question_limit_says_so() {
    let (_scratch, mut store) = store();
    // A person's questions are looked up too, and none is listed.
    seed(&mut store, 10_000, 10_000, "human");
    assert!(!read(&mut store, None).truncated);
    ask(
        &mut store,
        "general",
        "one-more",
        ChatActorKind::Human,
        None,
        20_000,
    );
    let found = read(&mut store, None);
    assert_eq!(ids(&found), Vec::<&str>::new());
    assert!(found.truncated);
}

#[test]
fn a_read_stopped_at_the_decision_limit_says_so() {
    let (_scratch, mut store) = store();
    let decisions = |from: i64, to: i64| {
        format!(
            "WITH RECURSIVE n(i) AS (SELECT {from} UNION ALL SELECT i+1 FROM n WHERE i<{to}) \
             INSERT INTO chat_decisions (workspace_id, thread_id, message_id, state, at_ms, \
               origin_id, origin_seq) \
             SELECT 'home', printf('t-%07d', i), printf('m-%07d', i), 'resolved', i, 'local', i \
             FROM n;"
        )
    };
    sql(&mut store, &decisions(1, 100_000));
    assert!(!read(&mut store, None).truncated);
    sql(&mut store, &decisions(100_001, 100_001));
    assert!(read(&mut store, None).truncated);
}

/// Puts each seeded question on its own file, in a home of `files` files.
fn seed_files(store: &mut EngineStore, files: i64, folder: &str) {
    sql(
        store,
        &format!(
            "INSERT INTO versioned_workspaces (workspace_id, main_version_id) \
               VALUES ('home', 'main'); \
             INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
               VALUES ('home', 'main', 'main', 'Main', 1); \
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<{files}) \
             INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
             SELECT 'home', printf('file-%07d', i), 1 FROM n; \
             WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<{files}) \
             INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
             SELECT 'home', 'main', printf('{folder}/%07d.md', i), printf('file-%07d', i) FROM n; \
             UPDATE chat_threads SET channel_id=NULL, \
               linked_object_id=replace(thread_id, 'seed-thread-', 'file-');"
        ),
    );
}

/// Run with `--ignored --nocapture` to measure the read on a large history.
#[test]
#[ignore = "manual measurement of the open question read"]
fn measure_open_questions_on_a_large_history() {
    for (decisions, open, files) in [
        (1_000, 100, None),
        (10_000, 1_000, None),
        (100_000, 200, None),
        (100_000, 10_000, None),
        (100_001, 200, None),
        (1_000, 200, Some((50_000, "notes"))),
        // None is listed, so every file is looked up.
        (10_000, 10_000, Some((50_000, ".dohc"))),
    ] {
        let (_scratch, mut store) = store();
        seed(&mut store, decisions, open, "agent");
        if let Some((files, folder)) = files {
            seed_files(&mut store, files, folder);
        }
        let mut taken: Vec<Duration> = Vec::new();
        let mut found = None;
        for _ in 0..21 {
            let started = Instant::now();
            found = Some(read(&mut store, None));
            taken.push(started.elapsed());
        }
        let first = taken[0];
        taken.sort();
        let found = found.expect("read");
        println!(
            "decisions={decisions} open={open} files={files:?} listed={} truncated={} \
             first={first:?} p50={:?} max={:?}",
            found.questions.len(),
            found.truncated,
            taken[10],
            taken[20],
        );
    }
}
