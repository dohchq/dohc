//! Differential harness.
//!
//! The reconcile golden is the committed fixture
//! `tests/fixtures/workspace-kernel/reconcile.json`. The engine that wrote it
//! is gone, so it is a pinned independent oracle, not one half of a two-engine
//! comparison. The path-floor and path-bounds vectors are generated from the
//! TypeScript rules, so the two engines cannot drift apart.

use crate::common;

use common::Scratch;
use dohc_engine_files::{
    ManifestEntry, PathClassification, ScanBounds, ScanManifest, Scanner,
    canonical_workspace_path_meets_shared_bounds, classify_engine_file_path, diff_scans,
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
struct FxWorkspace {
    files: Vec<FxFile>,
}

#[derive(Debug, Deserialize)]
struct FxFile {
    path: String,
    text: String,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
struct FxMeta {
    path: String,
    size: u64,
    sha256: String,
    #[serde(rename = "mediaType")]
    media_type: String,
}

#[derive(Debug, Deserialize)]
struct PathFloorVector {
    path: String,
    classification: String,
}

#[derive(Debug, Deserialize)]
struct PathBoundsVector {
    path: String,
    #[serde(rename = "meetsBounds")]
    meets_bounds: bool,
}

#[derive(Debug, Deserialize)]
struct ReconcileFixture {
    workspace: FxWorkspace,
    request: FxReconcileRequest,
    expected: FxReconcileExpected,
}

#[derive(Debug, Deserialize)]
struct FxReconcileRequest {
    manifest: Vec<FxManifestEntry>,
}

#[derive(Debug, Deserialize)]
struct FxManifestEntry {
    path: String,
    sha256: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct FxReconcileExpected {
    changed: Vec<FxMeta>,
    added: Vec<FxMeta>,
    removed: Vec<String>,
}

fn normalize(files: &[dohc_engine_files::FileEntry]) -> Vec<FxMeta> {
    files
        .iter()
        .map(|f| FxMeta {
            path: f.path.clone(),
            size: f.size,
            sha256: f.sha256.clone(),
            media_type: f.media_type.to_owned(),
        })
        .collect()
}

#[test]
fn reconcile_matches_kernel_golden() {
    let fixture: ReconcileFixture =
        serde_json::from_str(include_str!("fixtures/workspace-kernel/reconcile.json"))
            .expect("reconcile fixture parses");
    let ws = Scratch::new();
    for file in &fixture.workspace.files {
        ws.write(&file.path, file.text.as_bytes());
    }

    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let listing = common::scan(&scanner, ws.path());

    let prior = ScanManifest::from_entries(fixture.request.manifest.iter().map(|m| {
        (
            m.path.clone(),
            ManifestEntry {
                size: m.size,
                sha256: m.sha256.clone(),
                // The fixture carries no trustworthy mtime observation (its
                // kernel-era stamps can never match the scratch tree written
                // moments ago), and the golden classifications are
                // hash-decided — so record none.
                mtime_ms: 0,
                file_identity: None,
            },
        )
    }));

    let diff = diff_scans(&prior, &listing, scanner.bounds()).expect("diff");
    assert_eq!(normalize(&diff.changed), fixture.expected.changed);
    assert_eq!(normalize(&diff.added), fixture.expected.added);
    assert_eq!(diff.removed, fixture.expected.removed);
}

#[test]
fn policy_classifier_matches_the_ts_secret_floor_fixture() {
    let cases: Vec<PathFloorVector> =
        serde_json::from_str(include_str!("fixtures/path-floor.json"))
            .expect("generated path-floor fixture parses");
    for case in cases {
        let expected = match case.classification.as_str() {
            "tracked" => PathClassification::Tracked,
            "secret" => PathClassification::Secret,
            "ignored" => PathClassification::Ignored,
            other => panic!("unexpected TS fixture class {other} for {}", case.path),
        };
        assert_eq!(
            classify_engine_file_path(&case.path),
            expected,
            "write floor disagrees with the TypeScript oracle for {}",
            case.path
        );
    }
}

#[test]
fn path_bounds_match_the_ts_fixture() {
    let cases: Vec<PathBoundsVector> =
        serde_json::from_str(include_str!("fixtures/path-bounds.json"))
            .expect("generated path-bounds fixture parses");
    for case in cases {
        assert_eq!(
            canonical_workspace_path_meets_shared_bounds(&case.path),
            case.meets_bounds,
            "path bounds disagree with the TypeScript oracle for {:?}",
            case.path
        );
    }
}
