//! Fuzz coverage for untrusted search-policy globs and paths.
//!
//! Plain proptest keeps this target native-Windows compatible. The default is
//! 256 cases per property and can be scaled with `PROPTEST_CASES`.

use dohc_engine_runtime::search::policy::{
    classify_engine_file_path, policy_glob_matches, validate_policy_glob,
};
use proptest::prelude::*;

fn arbitrary_text() -> impl Strategy<Value = String> {
    prop_oneof![
        prop::collection::vec(any::<char>(), 0..512).prop_map(|chars| chars.into_iter().collect()),
        Just("\0\n..\\.dohc/%252e%252e/秘密/🦀".to_owned()),
        prop::collection::vec(any::<char>(), 2048..4096)
            .prop_map(|chars| chars.into_iter().collect()),
    ]
}

proptest! {
    // `ProptestConfig::default()` is 256 cases and honors the standard
    // `PROPTEST_CASES` env var. `with_cases(256)` would pin the count and
    // ignore the env var.
    #![proptest_config(ProptestConfig::default())]

    /// Validation, matching, and path-floor classification are total for
    /// arbitrary strings. Matching is exercised even for rejected globs.
    #[test]
    fn arbitrary_globs_and_paths_are_total(pattern in arbitrary_text(), path in arbitrary_text()) {
        let validation = validate_policy_glob(&pattern);
        let _ = policy_glob_matches(&pattern, &path);
        if validation.is_ok() {
            let _ = policy_glob_matches(&pattern, &path);
        }
        let _ = classify_engine_file_path(&path);
    }
}
