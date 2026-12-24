use super::*;

thread_local! {
    static REPLACE: std::cell::Cell<usize> = const { std::cell::Cell::new(usize::MAX) };
}
pub(super) fn after_hash(config: &Config) {
    let index = REPLACE.replace(usize::MAX);
    if index == usize::MAX {
        return;
    }
    let path = [&config.node, &config.bundle, &config.manifest][index];
    #[cfg(windows)]
    {
        if index != 0 {
            assert!(fs::write(path, "changed after hash").is_err());
        }
        assert!(fs::rename(path, path.with_extension("old")).is_err());
    }
    #[cfg(unix)]
    {
        fs::rename(path, path.with_extension("old")).unwrap();
        // The runtime's replacement still runs, so a missing check would start it.
        if index == 0 {
            executable(path, "exit 1");
        } else {
            fs::write(path, "changed after hash").unwrap();
        }
    }
}
#[cfg(unix)]
fn executable(path: &std::path::Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, format!("#!/bin/sh\n{script}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn replacement_after_hash_is_blocked_or_refused_before_spawn() {
    for index in 0..3 {
        let (dir, mut c) = fixture("ok");
        if index == 0 {
            let alias = dir.path().join("runtime.exe");
            // Not a link to this test's executable on Unix: macOS Gatekeeper kills a test that
            // starts while such a link is renamed or removed.
            #[cfg(windows)]
            fs::hard_link(std::env::current_exe().unwrap(), &alias).unwrap();
            #[cfg(unix)]
            executable(&alias, "exit 0");
            let mut manifest: Value =
                serde_json::from_slice(&fs::read(&c.manifest).unwrap()).unwrap();
            manifest["runtime"]["sha256"] = wire::sha(&fs::read(&alias).unwrap()).into();
            fs::write(&c.manifest, manifest.to_string()).unwrap();
            c.node = alias;
        }
        let shared = Arc::new(Shared::default());
        REPLACE.set(index);
        let worker =
            process::Worker::start(&c, shared.clone(), Instant::now() + Duration::from_secs(30));
        assert_eq!(REPLACE.get(), usize::MAX, "the after-hash fault must run");
        #[cfg(windows)]
        assert!(worker.is_ok());
        #[cfg(unix)]
        {
            assert!(matches!(worker, Err(Failure::Unavailable)));
            assert_eq!(shared.state.lock().unwrap().lifecycle.0, 0);
        }
        drop(worker);
    }
}

#[cfg(unix)]
#[test]
fn closure_rejects_untrusted_writers_before_spawn() {
    use std::os::unix::fs::PermissionsExt;
    for directory in [false, true] {
        let (dir, c) = fixture("ok");
        let path = if directory { dir.path() } else { &c.bundle };
        fs::set_permissions(path, fs::Permissions::from_mode(0o777)).unwrap();
        let shared = Arc::new(Shared::default());
        assert!(matches!(
            process::Worker::start(&c, shared.clone(), Instant::now() + Duration::from_secs(30)),
            Err(Failure::Unavailable)
        ));
        assert_eq!(shared.state.lock().unwrap().lifecycle.0, 0);
    }
}

#[test]
fn closure_rejects_a_linked_parent_before_spawn() {
    let (dir, mut c) = fixture("ok");
    let link = dir.path().join("linked");
    #[cfg(windows)]
    assert!(
        Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&link)
            .arg(dir.path())
            .output()
            .unwrap()
            .status
            .success()
    );
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.path(), &link).unwrap();
    c.bundle = link.join("fake.cjs");
    let shared = Arc::new(Shared::default());
    assert!(matches!(
        process::Worker::start(&c, shared.clone(), Instant::now() + Duration::from_secs(30)),
        Err(Failure::Unavailable)
    ));
    assert_eq!(shared.state.lock().unwrap().lifecycle.0, 0);
}
