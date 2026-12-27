use dohc_engine_crypto::{create_key_file, load_key_file};
use dohc_engine_domain::SecretWrite;
use dohc_engine_runtime::{CancellationToken, NoFaults, SecretWriteDisk, WorkspaceSupervisor};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::Connection;
use std::path::Path;
use std::sync::Arc;

const WORKSPACE: &str = "ws-legacy-template";

fn store_as_older_build_template(database: &Path) {
    let connection = Connection::open(database).expect("sqlite");
    for sql in [
        "UPDATE secret_files SET path = '.env.example' \
         WHERE path = '.env.local'",
        "UPDATE secret_fork_bases SET path = '.env.example' \
         WHERE path = '.env.local'",
        "UPDATE secret_moments SET path = '.env.example' \
         WHERE path = '.env.local'",
        "UPDATE materialization_jobs SET target_path = '.env.example' \
         WHERE target_path = '.env.local'",
    ] {
        connection
            .execute(sql, [])
            .expect("store the row as an older build did");
    }
    connection
        .execute(
            "DELETE FROM engine_migrations WHERE id = 'v2-legacy-env-template-secrets'",
            [],
        )
        .expect("open as a store the migration has not run on");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn startup_replay_settles_an_older_builds_pending_env_template_write() {
    let scratch = ScratchDir::new().expect("scratch");
    let root = scratch.path();
    let database = engine_db_path(&scratch).expect("database");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&database, 1).expect("actor").actor;
    actor
        .ensure_main_version(
            WORKSPACE.to_owned(),
            1,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("main");
    create_key_file(&root.join(".dohc/engine")).expect("secret key");
    let key = load_key_file(&root.join(".dohc/engine"))
        .expect("load key")
        .expect("key exists");
    actor
        .write_secret_file(
            SecretWrite {
                workspace_id: WORKSPACE.to_owned(),
                version_id: "main".into(),
                path: ".env.local".into(),
                text: "FROM=main\n".into(),
                moment_id: "legacy-main-2".into(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 2,
            },
            SecretWriteDisk::Queue {
                root_dir: root.to_path_buf(),
            },
            key,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("secret write");
    supervisor.close(&database).expect("close");
    store_as_older_build_template(&database);
    let pending = |database: &Path| -> i64 {
        Connection::open(database)
            .expect("sqlite")
            .query_row(
                "SELECT COUNT(*) FROM materialization_jobs \
                 WHERE target_path = '.env.example' AND status = 'pending'",
                [],
                |row| row.get(0),
            )
            .expect("pending jobs")
    };
    assert_eq!(pending(&database), 1);
    let job_id: String = Connection::open(&database)
        .expect("sqlite")
        .query_row(
            "SELECT job_id FROM materialization_jobs WHERE target_path = '.env.example'",
            [],
            |row| row.get(0),
        )
        .expect("job id");
    let component: String = job_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let temp = root.join(format!(".dohc-write-{component}.tmp"));
    std::fs::write(&temp, "API_KEY=plaintext").expect("temp");
    let actor = supervisor.open(&database, 3).expect("reopen").actor;

    actor
        .materialize_replay_pending(root.to_path_buf(), WORKSPACE.to_owned(), 4)
        .await
        .expect("startup replay");

    supervisor.close(&database).expect("close");
    assert_eq!(pending(&database), 0);
    assert!(!root.join(".env.example").exists());
    assert!(!temp.exists(), "{}", temp.display());
}
