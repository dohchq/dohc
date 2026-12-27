#[path = "document_lifecycle.rs"]
mod document_lifecycle;
#[path = "migration_open.rs"]
mod migration_open;
#[path = "policy_parse.rs"]
mod policy_parse;
#[path = "protocol_framing.rs"]
mod protocol_framing;
#[path = "replication_envelope.rs"]
mod replication_envelope;
#[path = "ydoc_update.rs"]
mod ydoc_update;

/// Keep database-backed properties small unless the caller requests a larger run.
fn store_config() -> proptest::test_runner::Config {
    let cases = std::env::var("PROPTEST_CASES")
        .ok()
        .and_then(|cases| cases.parse().ok())
        .unwrap_or(32);
    proptest::test_runner::Config::with_cases(cases)
}
