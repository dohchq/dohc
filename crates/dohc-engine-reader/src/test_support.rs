//! Fake Markdown reader assets for engine tests.
use crate::{Config, platform, wire};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

pub(crate) fn runtime() -> (PathBuf, Value) {
    static RUNTIME: OnceLock<(PathBuf, Value)> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        // The reader refuses a Node under a linked or shared-writable directory, such as
        // Homebrew's Cellar. The Rust gate stages a pinned Node on macOS and names it here.
        let hint = "set DOHC_READER_TEST_NODE=\"$(node tools/rust-engine-program/reader-test-node.mjs)\"";
        let selected = std::env::var_os("DOHC_READER_TEST_NODE").unwrap_or_else(|| "node".into());
        let output = Command::new(&selected).args(["-p", "JSON.stringify({path:process.execPath,version:process.versions.node,platform:process.platform,arch:process.arch,unicode:process.versions.unicode,icu:process.versions.icu})"]).output();
        let output = output.unwrap_or_else(|e| panic!("cannot run test Node {selected:?}: {e}; {hint}"));
        assert!(output.status.success());
        let mut v: Value = serde_json::from_slice(&output.stdout).unwrap();
        let node = PathBuf::from(v.as_object_mut().unwrap().remove("path").unwrap().as_str().unwrap());
        let checked = platform::open_asset(&node).map(|_| ());
        assert!(checked.is_ok(), "test Node {} fails the reader's asset checks: {checked:?}; {hint}", node.display());
        v["sha256"] = wire::sha(&fs::read(&node).unwrap()).into();
        (node, v)
    }).clone()
}

/// Multiple readers can stay live in one workspace, each with its own assets.
pub fn fake_reader(root: &Path, mode: &str) -> Config {
    static NEXT_READER: AtomicU64 = AtomicU64::new(0);
    let id = NEXT_READER.fetch_add(1, Ordering::Relaxed);
    write_fake_reader(
        root.join(format!("reader-{id}.cjs")),
        root.join(format!("reader-{id}-manifest.json")),
        mode,
        None,
    )
}

/// A supplied delta lets the capture test construct folds with a real document update.
pub fn write_fake_reader(
    bundle: PathBuf,
    manifest_path: PathBuf,
    mode: &str,
    fold_delta: Option<&[u8]>,
) -> Config {
    let (node, runtime) = runtime();
    let mut manifest = json!({
        "version": 1,
        "runtime": runtime,
        "buildSha256": "test",
        "parentCwd": std::env::current_dir().unwrap(),
    });
    let script = include_str!("fake.cjs")
        .replace("FOLD_DELTA", &serde_json::to_string(&fold_delta).unwrap())
        .replace("MODE", &serde_json::to_string(mode).unwrap())
        .replace("MANIFEST", &manifest.to_string());
    fs::write(&bundle, &script).unwrap();
    manifest["bundleSha256"] = wire::sha(script.as_bytes()).into();
    manifest["sources"] = json!([]);
    fs::write(&manifest_path, manifest.to_string()).unwrap();
    Config {
        node,
        bundle,
        manifest: manifest_path,
    }
}
