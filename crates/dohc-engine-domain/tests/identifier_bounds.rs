//! Object and moment identifier length refusals on text writes.

use dohc_engine_domain::{DomainError, NoFaults, VersionedTextStore, WriteText};
use dohc_engine_storage::MAX_IDENTIFIER_BYTES;
use dohc_engine_testkit::open_main_store;

const WS: &str = "ws-identifier-bounds";

fn write(object: &str, moment: &str) -> WriteText {
    super::versioning::write(WS, "main", "notes/a.md", "body", moment, object, 1_000)
}

#[test]
fn an_over_long_identifier_is_refused_with_its_measurements() {
    let (_scratch, _, mut store) = open_main_store(WS, 1);
    let over_cap = "x".repeat(MAX_IDENTIFIER_BYTES + 1);

    for (field, input) in [
        ("object_id", write(&over_cap, "moment-1")),
        ("moment_id", write("object-1", &over_cap)),
    ] {
        let error = VersionedTextStore::new(&mut store)
            .write_text(&input, &NoFaults)
            .expect_err("an identifier past the bound is refused");
        assert!(
            matches!(error, DomainError::IdentifierTooLong { .. }),
            "{field}: {error:?}"
        );
        assert_eq!(
            error.to_string(),
            format!(
                "identifier {field} exceeds MAX_IDENTIFIER_BYTES: limit {MAX_IDENTIFIER_BYTES} \
                 bytes, observed {} bytes",
                MAX_IDENTIFIER_BYTES + 1
            ),
        );
    }
}
