//! What a person or agent is told when files stop a version change, and what
//! History then holds. The runtime's `switch_unwritten_files` covers each
//! reason; these go through the engine's own commands, with capture running.
use crate::capture_after_switch::{Home, captured, secret, write_secret};
use dohc_workspace_engine::{CaptureApplyProbe, EngineService};
use serde_json::{Value, json};

/// Main and a draft that differ in `plan.md` and `.env`. The draft is active,
/// and `probe` can stop a switch between its last scan and its check.
async fn draft_open() -> (Home, String, CaptureApplyProbe) {
    let mut home = Home::new().await;
    for path in ["plan.md", "same.md"] {
        home.write_text("main", path, "Main\n", "api").await;
    }
    write_secret(&mut home, "main", "KEY=main\n").await;
    let draft = home.create_version("Draft").await;
    home.write_text(&draft, "plan.md", "Draft\n", "api").await;
    write_secret(&mut home, &draft, "KEY=draft\n").await;
    home.close().await;
    let probe = CaptureApplyProbe::default();
    home.reopen_on(EngineService::with_capture_apply_probe_for_harness(
        probe.clone(),
    ))
    .await;
    (home, draft, probe)
}

/// Ask for main, and run `change` once the switch has scanned the folder.
async fn switch_while<T>(
    home: &Home,
    probe: &CaptureApplyProbe,
    change: impl FnOnce() -> T,
) -> (Result<Value, String>, T) {
    probe.pause_next_version_commit();
    tokio::join!(home.switch("main"), async {
        probe.wait_until_version_commit_paused().await;
        let changed = change();
        probe.release_version_commit();
        changed
    })
}

fn blocked(reason: &str, paths: &[&str]) -> String {
    let files: Vec<Value> = paths.iter().map(|path| json!({ "path": path })).collect();
    json!({ "blocked": [{ "reason": reason, "count": files.len(), "files": files }] }).to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_saved_during_a_switch_stop_it_and_stay_in_the_version_on_disk() {
    const PLAN: &[u8] = b"saved during the switch\n";
    const KEY: &str = "KEY=saved during the switch\n";
    let (home, draft, probe) = draft_open().await;
    let (refused, ()) = switch_while(&home, &probe, || {
        std::fs::write(home.root().join("plan.md"), PLAN).expect("save plan.md");
        std::fs::write(home.root().join(".env"), KEY).expect("save .env");
    })
    .await;
    assert_eq!(
        refused.expect_err("refuse the switch"),
        blocked("just-saved", &["plan.md", ".env"])
    );
    assert_eq!(home.active().await, draft);
    assert_eq!(home.disk("plan.md").as_deref(), Some(PLAN));
    assert_eq!(home.disk(".env").as_deref(), Some(KEY.as_bytes()));

    home.switch("main").await.expect("switch again");
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main\n"[..]));
    assert_eq!(home.disk(".env").as_deref(), Some(&b"KEY=main\n"[..]));
    assert_eq!(home.head(&draft, "plan.md"), captured(PLAN));
    assert_eq!(secret(&home, &draft).await, KEY);
    assert_eq!(secret(&home, "main").await, "KEY=main\n");
    home.close().await;
}

#[cfg(windows)]
mod held_open {
    use super::*;
    use crate::capture_after_switch::{WS, store};
    use std::os::windows::fs::OpenOptionsExt as _;

    /// Open for reading, as a viewer does that lets nobody replace the file.
    fn hold(home: &Home, path: &str) -> std::fs::File {
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1)
            .open(home.root().join(path))
            .expect("hold")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_opened_during_a_switch_stops_it_and_a_later_save_stays_in_the_draft() {
        const LATER: &[u8] = b"saved after the refusal\n";
        for path in ["plan.md", ".env"] {
            let (home, draft, probe) = draft_open().await;
            let (refused, held) = switch_while(&home, &probe, || hold(&home, path)).await;
            assert_eq!(
                refused.expect_err("refuse the switch"),
                blocked("open", &[path])
            );
            assert_eq!(home.active().await, draft);
            drop(held);

            std::fs::write(home.root().join("plan.md"), LATER).expect("save plan.md");
            home.look().await;
            assert_eq!(home.head(&draft, "plan.md"), captured(LATER));
            home.switch("main").await.expect("switch after it closed");
            assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main\n"[..]));
            home.close().await;
        }
    }

    /// The new version starts with the files on disk, so none needs a write.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_version_is_made_while_a_file_is_open() {
        let (home, _, _) = draft_open().await;
        let _held = [hold(&home, "plan.md"), hold(&home, ".env")];
        let second = home.create_version("Second").await;
        assert_eq!(home.active().await, second);
        home.close().await;
    }

    /// Main is active, but `plan.md` still has the draft's text, because a program
    /// has it open. A crash or a program that opened the file late leaves this.
    async fn waiting_write() -> (Home, std::fs::File) {
        let (mut home, _, _) = draft_open().await;
        home.switch("main").await.expect("switch to main");
        home.close().await;
        let waits = store(&home)
            .execute(
                "UPDATE materialization_jobs SET status = 'pending' \
                 WHERE target_path = 'plan.md' AND job_id GLOB 'version-switch-*' \
                   AND target_generation = (SELECT MAX(target_generation) \
                     FROM materialization_jobs WHERE target_path = 'plan.md')",
                [],
            )
            .expect("leave the write waiting");
        assert_eq!(waits, 1);
        std::fs::write(home.root().join("plan.md"), "Draft\n").expect("old text");
        // As Node opens a file to write it. Windows lets others move that file.
        let held = std::fs::OpenOptions::new()
            .write(true)
            .open(home.root().join("plan.md"))
            .expect("hold");
        home.reopen_on(EngineService::new()).await;
        (home, held)
    }

    /// Asking for the same version again names the file, then finishes it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn asking_for_the_active_version_again_finishes_its_waiting_write() {
        let (home, held) = waiting_write().await;
        let main = json!({"workspaceId": WS, "versionId": "main"});
        for _ in 0..2 {
            let answer = home
                .try_call("versions.setActive", main.clone())
                .await
                .expect_err("name the file");
            let answer: Value = serde_json::from_str(&answer).expect("an answer");
            assert_eq!(answer["id"], "main");
            assert_eq!(
                answer["unwritten"],
                json!([{ "reason": "old-text", "count": 1, "files": [{ "path": "plan.md" }] }])
            );
            home.look().await;
            assert_ne!(home.head("main", "plan.md"), captured(b"Draft\n"));
        }
        // Making a version names it too.
        let third = json!({"workspaceId": WS, "name": "Third", "fromVersionId": "main"});
        let refused = home.try_call("versions.createNamed", third).await;
        assert_eq!(
            refused.expect_err("make no version"),
            blocked("open", &["plan.md"])
        );
        drop(held);
        home.call("versions.setActive", main).await;
        assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main\n"[..]));
        home.close().await;
    }

    /// Its job would expect main's text, which never reached the file.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_agent_writes_a_waiting_file_only_after_the_switch_finishes() {
        let (home, held) = waiting_write().await;
        drop(held);
        let write = json!({
            "versionId": "main", "path": "plan.md", "text": "Agent\n",
            "origin": "api", "publish": true,
        });
        let refused = home.try_call("versionedText.write", write.clone()).await;
        assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Draft\n"[..]));
        let refused = refused.expect_err("refuse the write");
        assert!(refused.contains("history-behind-disk"), "{refused}");

        home.switch("main").await.expect("finish the switch");
        assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main\n"[..]));
        home.try_call("versionedText.write", write)
            .await
            .expect("write");
        assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Agent\n"[..]));
        home.close().await;
    }
}
