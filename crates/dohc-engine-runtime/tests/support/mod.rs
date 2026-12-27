pub mod author;
pub mod capture;
pub mod plaintext;
pub mod ydoc_log;

pub fn fake_reader(
    scratch: &dohc_engine_testkit::ScratchDir,
    mode: &str,
) -> dohc_engine_reader::Config {
    dohc_engine_reader::test_support::fake_reader(scratch.path(), mode)
}

pub fn witness_reader(
    scratch: &dohc_engine_testkit::ScratchDir,
) -> std::sync::Arc<dohc_engine_collab::reader_resolver::ReaderResolver> {
    observed_witness_reader(scratch).0
}

pub fn observed_witness_reader(
    scratch: &dohc_engine_testkit::ScratchDir,
) -> (
    std::sync::Arc<dohc_engine_collab::reader_resolver::ReaderResolver>,
    std::sync::Weak<dohc_engine_reader::Reader>,
) {
    use std::sync::Arc;
    let reader = Arc::new(dohc_engine_reader::Reader::new(Some(fake_reader(
        scratch,
        "witness-safe",
    ))));
    let observed = Arc::downgrade(&reader);
    let resolver = Arc::new(dohc_engine_collab::reader_resolver::ReaderResolver::new(
        reader,
    ));
    (resolver, observed)
}

pub fn real_reader_config() -> dohc_engine_reader::Config {
    serde_json::from_str(&std::env::var("DOHC_ENGINE_READER_CONFIG").unwrap()).unwrap()
}

pub async fn configure_real_reader(
    actor: &dohc_engine_runtime::ActorHandle,
    config: dohc_engine_reader::Config,
) {
    use dohc_engine_collab::reader_resolver::ReaderResolver;
    use std::sync::Arc;
    let reader = Arc::new(dohc_engine_reader::Reader::new(Some(config)));
    actor
        .configure_reader_resolver(Arc::new(ReaderResolver::new(reader)))
        .await
        .unwrap();
}

pub async fn configure_witness_reader(
    actor: &dohc_engine_runtime::ActorHandle,
    scratch: &dohc_engine_testkit::ScratchDir,
) {
    actor
        .configure_reader_resolver(witness_reader(scratch))
        .await
        .unwrap();
}
