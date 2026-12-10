use super::*;

const WRITTEN_NOTES: &str =
    include_str!("../../../../packages/ydoc-projection/src/fixtures/body-sequence.json");
const FIT: &str =
    include_str!("../../../../packages/ydoc-projection/src/fixtures/body-sequence-fit.json");
const LINKS: &str =
    "# Title\n\nSee [a link](https://example.com).\n\nAnd [another](https://example.org \"Its title\").\n";
const KEPT_FRONTMATTER: &str = "---\n# kept\ntitle: A\ntags: b\nstatus: c\nowner: d\n---\n\nBody\n";

const HASHES: [&str; 3] = [
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
];

fn identity_input<'a>(
    key: &'a crate::DocKey,
    result_sha256: &'a str,
) -> SuccessorIdentityInput<'a> {
    SuccessorIdentityInput {
        key,
        predecessor_claim_id: HASHES[0],
        predecessor_state_vector_sha256: HASHES[1],
        artifact_op_kind: "conflict.resolve",
        artifact_id: "conflict",
        artifact_preimage_sha256: HASHES[2],
        content_kind: ContentKind::Richdoc,
        result_sha256,
    }
}

fn identity(artifact: &str, schema_version: u8) -> SuccessorIdentity {
    let key = crate::DocKey::new("workspace", "main", "object").unwrap();
    let result = crate::hex_sha256(artifact.as_bytes());
    SuccessorIdentity::derive_with_schema_version(identity_input(&key, &result), schema_version)
}

fn successor(artifact: &str) -> SuccessorBase {
    fresh_successor_base(&identity(artifact, 2), artifact).expect("successor")
}

struct Loaded {
    schema_version: u8,
    sequence_length: u32,
    file: String,
}

fn loaded(base: &SuccessorBase) -> Loaded {
    let doc = Ydoc::wire();
    doc.apply(&base.update).expect("successor update");
    let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
    let txn = doc.doc.transact();
    let sequence_length = sequence.len(&txn);
    drop(txn);
    let projection = doc
        .project(ContentKind::Richdoc)
        .expect("projection")
        .content;
    Loaded {
        schema_version: doc.note_schema_version(),
        sequence_length,
        file: doc
            .preserved_markdown_source(&projection)
            .unwrap_or(projection),
    }
}

#[test]
fn the_format_two_version_is_part_of_the_epoch_and_any_other_version_is_format_one() {
    let artifact = "text\n";
    let key = crate::DocKey::new("workspace", "main", "object").unwrap();
    let derived = SuccessorIdentity::derive(SuccessorIdentityInput {
        key: &key,
        predecessor_claim_id: &"a".repeat(64),
        predecessor_state_vector_sha256: &"b".repeat(64),
        artifact_op_kind: "conflict.resolve",
        artifact_id: "conflict",
        artifact_preimage_sha256: &"c".repeat(64),
        content_kind: ContentKind::Richdoc,
        result_sha256: &crate::hex_sha256(artifact.as_bytes()),
    });
    assert_eq!(derived, identity(artifact, 1));
    assert_eq!(derived, identity(artifact, 7));
    assert_ne!(identity(artifact, 2).epoch_tag, derived.epoch_tag);
    assert_ne!(identity(artifact, 2).client_id, derived.client_id);
    let result = crate::hex_sha256(artifact.as_bytes());
    let plain = |schema_version| {
        SuccessorIdentity::derive_with_schema_version(
            SuccessorIdentityInput {
                content_kind: ContentKind::Plaintext,
                ..identity_input(&key, &result)
            },
            schema_version,
        )
    };
    assert_eq!(plain(2), plain(1));
}

#[test]
fn a_successor_format_two_cannot_hold_is_written_in_format_one() {
    let linked_code = "Run [`npm install`](https://example.com) first\n";
    let many_lines = format!("{}a\n", "a\n\n".repeat(26_000));
    for artifact in [linked_code, many_lines.as_str()] {
        let note = loaded(&successor(artifact));
        assert_eq!(note.schema_version, 1);
        assert_eq!(note.sequence_length, 0);
        assert_eq!(note.file, artifact);
    }
    assert_eq!(successor(linked_code), successor(linked_code));
}

#[test]
fn a_successor_with_a_proto_key_in_a_frontmatter_map_is_written_in_format_one() {
    let artifact = "---\nnested:\n  __proto__: preserved\n---\n\nBody\n";
    let base = successor(artifact);
    assert_eq!(base.does_not_fit, None);
    let note = loaded(&base);
    assert_eq!((note.schema_version, note.file.as_str()), (1, artifact));
}

#[test]
fn each_shared_note_a_successor_takes_gives_the_pinned_bytes() {
    #[derive(serde::Deserialize)]
    struct Note {
        name: String,
        markdown: Option<String>,
    }
    use serde::Deserialize as _;
    let mut json = serde_json::Deserializer::from_str(WRITTEN_NOTES);
    json.disable_recursion_limit();
    let notes = Vec::<Note>::deserialize(&mut json).unwrap();
    let markdown: Vec<(&str, &str)> = notes
        .iter()
        .filter_map(|note| Some((note.name.as_str(), note.markdown.as_deref()?)))
        .chain([
            ("a plain link and a titled link", LINKS),
            ("frontmatter with a comment", KEPT_FRONTMATTER),
        ])
        .collect();
    let (mut updates, mut not_format_two) = (Vec::new(), Vec::new());
    for (name, markdown) in &markdown {
        let build = || fresh_successor_base(&identity(markdown, 2), markdown);
        let Ok(first) = build() else {
            not_format_two.push(format!("refused: {name}"));
            continue;
        };
        for _ in 1..50 {
            assert_eq!(build().unwrap().update, first.update, "{name}");
        }
        if loaded(&first).schema_version != 2 {
            not_format_two.push(format!("format 1: {name}"));
        }
        updates.extend(first.update);
    }
    assert_eq!(markdown.len(), 26);
    assert_eq!(
        (crate::hex_sha256(&updates), not_format_two),
        (
            "379891a43e5ee985e6cfc424ae17d6df40b5341d18389e54c68acacb66401ace".to_owned(),
            [
                "lists, a to-do, a callout and an uneven table",
                "values and paths a reader must repair",
                "what a listItem holds",
                "what a taskItem holds",
                "every path a reader repairs, and which lines share a container",
                "what a block cannot hold goes to a paragraph after it",
            ]
            .map(|name| format!("refused: {name}"))
            .to_vec()
        )
    );
}

#[test]
fn a_seed_whose_import_stores_a_short_spelling_has_the_client_typescript_derives() {
    let key = crate::DocKey::new("workspace", "main", "object").unwrap();
    for (blob, older, reshaped) in [
        (
            "fbde4b30a4de720b4415054c33021d27017fa1bb9680fcba606f0afce0ba218a",
            [3_204_095_422, 2_668_119_152],
            3_017_332_761,
        ),
        (
            "23c6a0d9fe8f06a2431ed9fc81f6beea15f15592ce164bb751aa42bce0d263c4",
            [1_817_863_932, 3_587_331_299],
            3_946_959_415,
        ),
    ] {
        let seed =
            |version| seed_client_id(&key, ContentKind::Richdoc, version, "head-moment", blob);
        assert_eq!([seed(1), seed(2)], older);
        assert_eq!(
            crate::reshaped_seed_client_id(&key, ContentKind::Richdoc, "head-moment", blob),
            reshaped
        );
    }
}

#[test]
fn a_collection_relation_seed_format_two_cannot_hold_is_refused() {
    for markdown in [
        "Run [`npm install`](https://example.com) first\n".to_owned(),
        format!("{}a\n", "a\n\n".repeat(26_000)),
    ] {
        let doc = Ydoc::wire();
        assert!(matches!(
            doc.seed_collection_relation_markdown(
                &markdown,
                new_note_schema_version(ContentKind::Richdoc),
            ),
            Err(CollabError::MarkdownNotRepresentable)
        ));
        assert_eq!(doc.encode_full_state(), Ydoc::wire().encode_full_state());
    }
}

#[test]
fn each_recipe_gets_its_typescript_format_and_where_read_alike_at_least_its_index_operations() {
    type Parts = Vec<(usize, String)>;
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Note {
        name: String,
        frontmatter: Parts,
        body: Parts,
        index_operations: usize,
        format: u8,
    }
    #[derive(serde::Deserialize)]
    struct Fit {
        notes: Vec<Note>,
    }
    let expand = |parts: &Parts| -> String {
        parts
            .iter()
            .map(|(count, text)| {
                if text.contains("{i}") {
                    (0..*count)
                        .map(|i| text.replace("{i}", &i.to_string()))
                        .collect()
                } else {
                    text.repeat(*count)
                }
            })
            .collect()
    };
    let read_differently = [
        "mark-dense lines at the struct cap",
        "a table of 1,000 cells",
        "a realistic note near the struct cap",
    ];
    let fit: Fit = serde_json::from_str(FIT).expect("the fit fixture parses");
    assert_eq!(fit.notes.len(), 15);
    let unlike: Vec<String> = {
        fit.notes
            .iter()
            .filter_map(|note| {
                let markdown = expand(&note.frontmatter) + &expand(&note.body);
                let asked = identity(&markdown, 2);
                let base = match fresh_successor_base(&asked, &markdown) {
                    Ok(base) => base,
                    Err(error) => return Some(format!("{}: {error:?}", note.name)),
                };
                let made = Ydoc::wire();
                made.apply(&base.update).expect("successor update");
                let candidate = match successor_doc(&asked, &markdown, 2.0) {
                    Ok(candidate) => candidate,
                    Err(error) => return Some(format!("{} in format 2: {error:?}", note.name)),
                };
                let weight = candidate.live_note_weight(&markdown);
                let counted = weight.index_operations();
                let refused = base.does_not_fit.map(|over| (over.limit, over.used));
                let expected = (note.format == 1).then_some(("maxIndexOperations", counted));
                let read_alike = !read_differently.contains(&note.name.as_str());
                let alike = made.note_schema_version() == note.format
                    && (!read_alike || counted >= note.index_operations)
                    && refused == expected;
                (!alike).then(|| {
                    let format = made.note_schema_version();
                    format!(
                        "{}: format {format}, {counted} for {}, {refused:?}, {weight:?}",
                        note.name, note.index_operations
                    )
                })
            })
            .collect()
    };
    assert_eq!(unlike, Vec::<String>::new());
}
