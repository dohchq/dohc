//! The Markdown every fixture document settles to, byte for byte. `GOLDEN` was
//! taken before the settled-text rule moved behind one function, so a change
//! here changes what an existing file settles to.
use super::*;
use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};

const WITNESSES: &str =
    include_str!("../../../../tools/rust-engine-program/nested1b-allowlist-witnesses.json");
const CONTRACT: &str =
    include_str!("../../../../tools/rust-engine-program/nested-markdown-contract.json");
const DESKTOP_FOLDS: &str =
    include_str!("../../../../tools/rust-engine-program/nested1b-desktop-folds.json");
const PARITY_YJS: &str = include_str!("../../../dohc-engine-sync/tests/settle-parity/yjs.json");
const PARITY_YRS: &str = include_str!("../../../dohc-engine-sync/tests/settle-parity/yrs.json");
const BODY_FOLDS: &str =
    include_str!("../../../../packages/ydoc-projection/src/fixtures/body-sequence-folds.json");

/// `corpus mode documents kept sha256`, one line each. `kept` counts documents
/// whose settled text is not the canonical projection.
const GOLDEN: &str = "\
witnesses strict 6762 6650 edb278ff469bd2d468b25bf6c50569280f266ca7c91e5cda55e590f358c1d36b
witnesses settled-no-file 6762 6650 edb278ff469bd2d468b25bf6c50569280f266ca7c91e5cda55e590f358c1d36b
witnesses settled-file 6762 6650 edb278ff469bd2d468b25bf6c50569280f266ca7c91e5cda55e590f358c1d36b
witnesses settled-canonical 6762 6650 edb278ff469bd2d468b25bf6c50569280f266ca7c91e5cda55e590f358c1d36b
contract strict 336 9 5e92e326c4af536d7b2eb741fbd5917c669fa7240a17987cd308d61990ebde57
contract settled-no-file 336 9 5e92e326c4af536d7b2eb741fbd5917c669fa7240a17987cd308d61990ebde57
contract settled-file 336 9 5e92e326c4af536d7b2eb741fbd5917c669fa7240a17987cd308d61990ebde57
contract settled-canonical 336 9 5e92e326c4af536d7b2eb741fbd5917c669fa7240a17987cd308d61990ebde57
desktop-folds strict 8 0 7c289482c6aa027a5b75fb359d9db38792c9182517f5b353547bbfb18be38595
desktop-folds settled-no-file 8 0 7c289482c6aa027a5b75fb359d9db38792c9182517f5b353547bbfb18be38595
desktop-folds settled-file 8 0 7c289482c6aa027a5b75fb359d9db38792c9182517f5b353547bbfb18be38595
desktop-folds settled-canonical 8 0 7c289482c6aa027a5b75fb359d9db38792c9182517f5b353547bbfb18be38595
settle-parity strict 97 23 449aca26c543dda1f441cc25c060853599d2e0faf44c1da3eaf42e59a52bbbf8
settle-parity settled-no-file 97 23 449aca26c543dda1f441cc25c060853599d2e0faf44c1da3eaf42e59a52bbbf8
settle-parity settled-file 97 23 449aca26c543dda1f441cc25c060853599d2e0faf44c1da3eaf42e59a52bbbf8
settle-parity settled-canonical 97 23 449aca26c543dda1f441cc25c060853599d2e0faf44c1da3eaf42e59a52bbbf8
format-two-saves strict 39 0 4390a034cb07dbf0b2edfe5275ba2b0730138e6ef9b7b8a38b75efdd5e49d4fb
format-two-saves settled-no-file 39 1 2e7ed765faef625869ac6df003a7102c38233805f56fc691c0b710bcc9509775
format-two-saves settled-file 39 1 2e7ed765faef625869ac6df003a7102c38233805f56fc691c0b710bcc9509775
format-two-saves settled-canonical 39 1 2e7ed765faef625869ac6df003a7102c38233805f56fc691c0b710bcc9509775
format-one-saves strict 237 181 bce4fb9371f75a23187872deeb08cbbc39627330d3d64453ed8ea663f4a5d3ba
format-one-saves settled-no-file 237 181 bce4fb9371f75a23187872deeb08cbbc39627330d3d64453ed8ea663f4a5d3ba
format-one-saves settled-file 237 199 6e4f30e3f76ba3b123e9bbafda5e166da8360de796a418bbbed3a7c6ad13c392
format-one-saves settled-canonical 237 181 bce4fb9371f75a23187872deeb08cbbc39627330d3d64453ed8ea663f4a5d3ba
seeded-format-two-saves strict 363 297 ca45aa0c64db9fdf04696f86e9c283e2ce0b82dd19ac7f12ed56aa43bb1d4af4
seeded-format-two-saves settled-no-file 363 320 d5c14c199ff74510450920e9e3bf28fc4b0e1cfe952dec2d7b479229f664b94a
seeded-format-two-saves settled-file 363 320 d5c14c199ff74510450920e9e3bf28fc4b0e1cfe952dec2d7b479229f664b94a
seeded-format-two-saves settled-canonical 363 320 d5c14c199ff74510450920e9e3bf28fc4b0e1cfe952dec2d7b479229f664b94a
";

struct Case {
    doc: Ydoc,
    file: String,
}

fn decoded(base64: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(base64)
        .expect("fixture base64")
}

fn applied<'a>(updates: impl IntoIterator<Item = &'a [u8]>) -> Option<Ydoc> {
    let doc = Ydoc::wire();
    for update in updates {
        doc.apply(update).ok()?;
    }
    Some(doc)
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).expect("fixture JSON")
}

fn str_at<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().expect(key)
}

/// A note an outside save folded, keeping the save's bytes as its source the
/// way capture does.
fn outside_save(doc: Ydoc, file: &str) -> Option<Case> {
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, file)
        .ok()?;
    if doc.project_richdoc().ok()? != file {
        doc.preserve_folded_markdown_source(file).ok()?;
    }
    Some(Case {
        doc,
        file: file.to_owned(),
    })
}

fn format_two() -> Ydoc {
    let doc = Ydoc::wire();
    doc.doc.get_or_insert_map(ROOT_META).insert(
        &mut doc.doc.transact_mut(),
        "schemaVersion",
        Any::Number(2.0),
    );
    doc
}

fn corpora() -> Vec<(&'static str, Vec<Case>)> {
    let witnesses = json(WITNESSES);
    let witnesses = witnesses
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|row| {
            row["builders"]
                .as_array()
                .unwrap()
                .iter()
                .map(|builder| Case {
                    doc: applied([decoded(str_at(builder, "nativeBase64")).as_slice()]).unwrap(),
                    file: str_at(row, "source").to_owned(),
                })
        })
        .collect();
    let contract = json(CONTRACT);
    let contract_cases = contract["cases"].as_array().unwrap();
    let contract_docs = contract_cases
        .iter()
        .filter(|case| case["rustBase64"].is_string())
        .map(|case| Case {
            doc: applied([decoded(str_at(case, "rustBase64")).as_slice()]).unwrap(),
            file: str_at(case, "source").to_owned(),
        })
        .collect();
    let desktop = json(DESKTOP_FOLDS);
    let desktop = desktop.as_array().unwrap();
    let desktop_docs = desktop
        .iter()
        .map(|row| Case {
            doc: applied([decoded(str_at(row, "desktopBase64")).as_slice()]).unwrap(),
            file: str_at(row, "source").to_owned(),
        })
        .collect();
    let parity = [PARITY_YJS, PARITY_YRS]
        .into_iter()
        .flat_map(|text| json(text).as_array().unwrap().clone())
        .filter_map(|vector| {
            let updates: Vec<Vec<u8>> = vector["updates"]
                .as_array()
                .unwrap()
                .iter()
                .map(|update| decoded(update.as_str().unwrap()))
                .collect();
            Some(Case {
                doc: applied(updates.iter().map(Vec::as_slice))?,
                file: str_at(&vector, "markdown").to_owned(),
            })
        })
        .collect();
    let body_folds = json(BODY_FOLDS);
    let body_folds = body_folds.as_array().unwrap();
    let format_two_saves = body_folds
        .iter()
        .filter_map(|fold| {
            let doc = applied([decoded(str_at(fold, "before")).as_slice()])?;
            outside_save(doc, str_at(fold, "file"))
        })
        .collect();
    let files: Vec<&str> = contract_cases
        .iter()
        .map(|case| str_at(case, "source"))
        .chain(desktop.iter().map(|row| str_at(row, "source")))
        .chain(body_folds.iter().map(|fold| str_at(fold, "file")))
        .collect();
    let format_one_saves = files
        .iter()
        .filter_map(|file| outside_save(Ydoc::wire(), file))
        .collect();
    let seeded_format_two_saves = files
        .iter()
        .filter_map(|file| outside_save(format_two(), file))
        .collect();
    vec![
        ("witnesses", witnesses),
        ("contract", contract_docs),
        ("desktop-folds", desktop_docs),
        ("settle-parity", parity),
        ("format-two-saves", format_two_saves),
        ("format-one-saves", format_one_saves),
        ("seeded-format-two-saves", seeded_format_two_saves),
    ]
}

/// What `case` settles to, under the strict rule and under the settled rule
/// with no file, with the file the case was built from, and with a file that
/// holds the canonical projection.
fn settled(case: &Case) -> Option<(String, [String; 4])> {
    let projection = case.doc.project(ContentKind::Richdoc).ok()?;
    let canonical = projection.content.clone();
    let kept = |file: Option<&str>| {
        case.doc
            .settled_markdown(
                projection.clone(),
                || Ok::<_, ()>(file.map(str::to_owned)),
                None,
            )
            .unwrap()
            .content
    };
    let strict = case
        .doc
        .preserved_markdown_source(&canonical)
        .unwrap_or_else(|| canonical.clone());
    let texts = [
        strict,
        kept(None),
        kept(Some(&case.file)),
        kept(Some(&canonical)),
    ];
    Some((canonical, texts))
}

const MODES: [&str; 4] = [
    "strict",
    "settled-no-file",
    "settled-file",
    "settled-canonical",
];

#[test]
fn every_fixture_document_settles_to_the_same_bytes() {
    let mut table = String::new();
    for (corpus, cases) in corpora() {
        let mut digests: [Sha256; 4] = Default::default();
        let mut kept = [0usize; 4];
        let mut documents = 0usize;
        for (index, case) in cases.iter().enumerate() {
            let Some((canonical, texts)) = settled(case) else {
                for digest in &mut digests {
                    digest.update(format!("{index}\0refused\0"));
                }
                continue;
            };
            documents += 1;
            for (mode, text) in texts.iter().enumerate() {
                digests[mode].update(format!("{index}\0{}\0", text.len()));
                digests[mode].update(text.as_bytes());
                kept[mode] += usize::from(*text != canonical);
            }
        }
        for (mode, digest) in digests.into_iter().enumerate() {
            table.push_str(&format!(
                "{corpus} {} {documents} {} {}\n",
                MODES[mode],
                kept[mode],
                digest
                    .finalize()
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>(),
            ));
        }
    }
    assert_eq!(table, GOLDEN);
}
