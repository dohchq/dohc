use super::*;
use dohc_engine_storage::{MaterializationJobSpec, NoFaults, enqueue_job};
#[cfg(windows)]
use dohc_test_scratch::ScratchDir;

pub(super) fn options(now_ms: i64, replacer: &dyn AtomicReplacer) -> MaterializeOptions<'_> {
    MaterializeOptions {
        holds: None,
        policy: DurabilityPolicy::none(),
        replacer,
        backoff: &NoBackoff,
        now_ms,
        faults: &NoFaults,
    }
}

pub(super) fn replacement_job(
    store: &mut EngineStore,
    path: &str,
    before: &[u8],
    after: &[u8],
) -> MaterializationJob {
    let preimage = store.put_binary_blob(before).unwrap();
    let content = store.put_binary_blob(after).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            enqueue_job(
                tx,
                &MaterializationJobSpec {
                    job_id: "settle".into(),
                    workspace_id: "ws".into(),
                    target_path: path.into(),
                    content_sha256: content,
                    preimage: Preimage::Present(preimage),
                    target_generation: 1,
                    now_ms: 1,
                },
            )
        })
        .unwrap();
    store.load_materialization_job("settle").unwrap().unwrap()
}

#[cfg(windows)]
pub(super) fn icacls(path: &Path, args: &[&str]) {
    let status = std::process::Command::new("icacls")
        .arg(path)
        .args(args)
        .stdout(std::process::Stdio::null())
        .status()
        .expect("run icacls");
    assert!(status.success(), "icacls {args:?} on {}", path.display());
}

#[cfg(windows)]
pub(super) fn saved_dacl(path: &Path) -> String {
    let saved = ScratchDir::new_named("materialize-unit-dacl").expect("icacls scratch");
    let file = saved.join("dacl.txt");
    icacls(path, &["/save", file.to_str().expect("UTF-8 scratch path")]);
    let bytes = std::fs::read(&file).expect("read the saved DACL");
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    let text = String::from_utf16(&units).expect("icacls saves UTF-16");
    let dacl = text.lines().nth(1).expect("the DACL follows the name");
    dacl.trim().to_owned()
}
