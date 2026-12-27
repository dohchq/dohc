use dohc_engine_files::{DurabilityPolicy, MaterializeOptions, NoBackoff, StdReplacer};
use dohc_engine_storage::{
    EngineStore, MaterializationJob, MaterializationJobSpec, NoFaults, Preimage, enqueue_job,
};

pub(crate) fn options() -> MaterializeOptions<'static> {
    MaterializeOptions {
        holds: None,
        policy: DurabilityPolicy::none(),
        replacer: &StdReplacer,
        backoff: &NoBackoff,
        now_ms: 0,
        faults: &NoFaults,
    }
}

pub(crate) fn queue(
    store: &mut EngineStore,
    job_id: &str,
    path: &str,
    content: &[u8],
    preimage: Preimage,
) -> MaterializationJob {
    let content_sha256 = store.put_binary_blob(content).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            enqueue_job(
                tx,
                &MaterializationJobSpec {
                    job_id: job_id.into(),
                    workspace_id: "ws".into(),
                    target_path: path.into(),
                    content_sha256,
                    preimage,
                    target_generation: 1,
                    now_ms: 0,
                },
            )
        })
        .unwrap();
    store.load_materialization_job(job_id).unwrap().unwrap()
}
