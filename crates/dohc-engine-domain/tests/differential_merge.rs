use dohc_engine_domain::{MarkdownMergeResult, merge_markdown};
use serde::Deserialize;

/// The test loopback engine in `packages/workspace-engine-client` reads the
/// same cases, so the two merges stay in step.
const MERGE_FIXTURE: &str = include_str!("fixtures/markdown-merge.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    vectors: Vec<MergeVector>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MergeVector {
    base: String,
    local: String,
    remote: String,
    /// `null` when the merge conflicts.
    merged: Option<String>,
}

#[test]
fn merge_markdown_matches_the_shared_cases() {
    let fixture: Fixture = serde_json::from_str(MERGE_FIXTURE).expect("merge fixture");
    assert!(!fixture.vectors.is_empty());
    for vector in fixture.vectors {
        let expected = match vector.merged {
            Some(text) => MarkdownMergeResult::Merged(text),
            None => MarkdownMergeResult::Conflict,
        };
        assert_eq!(
            merge_markdown(&vector.base, &vector.local, &vector.remote),
            expected,
            "{:?} {:?} {:?}",
            vector.base,
            vector.local,
            vector.remote
        );
    }
}
