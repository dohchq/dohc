use super::body_sequence::tests::{same_document, shown};
use super::*;
use base64::Engine as _;

const FOLDS: &str =
    include_str!("../../../../packages/ydoc-projection/src/fixtures/body-sequence-folds.json");

#[derive(serde::Deserialize)]
struct Fold {
    name: String,
    before: String,
    file: String,
    after: After,
    peer: Option<Peer>,
}

#[derive(serde::Deserialize)]
struct Peer {
    update: String,
    merged: String,
}

#[derive(serde::Deserialize)]
struct After {
    document: serde_json::Value,
    markdown: String,
}

fn note(before: &str) -> Ydoc {
    let doc = Ydoc::wire();
    let update = base64::engine::general_purpose::STANDARD
        .decode(before)
        .expect("base64");
    doc.apply(&update).expect("the note applies");
    doc
}

fn reading(doc: &Ydoc) -> Result<(serde_json::Value, String), CollabError> {
    let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
    let containers = doc.doc.get_or_insert_map(ROOT_CONTAINERS);
    let (mut nodes, mut bytes) = (MAX_PROJECTION_NODES, 0);
    let read = {
        let txn = doc.doc.transact();
        body_sequence::blocks(&txn, &sequence, &containers, &mut nodes, &mut bytes)?
    };
    let document = serde_json::json!({ "type": "doc", "content": shown(&read) });
    Ok((document, doc.project(ContentKind::Richdoc)?.content))
}

fn folded(fold: &Fold) -> Result<(serde_json::Value, String), CollabError> {
    let doc = note(&fold.before);
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &fold.file)?;
    reading(&doc)
}

fn beside_its_peer(fold: &Fold, peer: &Peer) -> Result<String, CollabError> {
    let doc = note(&fold.before);
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &fold.file)?;
    let update = base64::engine::general_purpose::STANDARD
        .decode(&peer.update)
        .expect("base64");
    doc.apply(&update)?;
    Ok(doc.project(ContentKind::Richdoc)?.content)
}

#[test]
fn each_shared_fold_reads_as_its_document_after() {
    let folds = shared_folds();
    let mut differing = Vec::new();
    for fold in &folds {
        match folded(fold) {
            Ok((document, markdown))
                if same_document(&fold.after.document, &document)
                    && markdown == fold.after.markdown => {}
            Ok((document, markdown)) => {
                differing.push(format!("{}: read {document} as {markdown:?}", fold.name))
            }
            Err(error) => differing.push(format!("{}: {error:?}", fold.name)),
        }
        if let Some(peer) = &fold.peer {
            let merged = beside_its_peer(fold, peer);
            if !matches!(&merged, Ok(text) if *text == peer.merged) {
                differing.push(format!("{} beside its peer: {merged:?}", fold.name));
            }
        }
    }
    assert_eq!(folds.len(), 41);
    assert!(differing.is_empty(), "{}", differing.join("\n"));
}

fn shared_folds() -> Vec<Fold> {
    serde_json::from_str(FOLDS).expect("the shared folds")
}

#[test]
fn outside_inline_syntax_keeps_its_editor_reading_and_original_bytes() {
    use serde_json::json;

    for (source, expected) in [
        (
            "left  \nright\\\nlast\n",
            json!([
                {"type":"text","text":"left"},
                {"type":"hardBreak"},
                {"type":"text","text":"right"},
                {"type":"hardBreak"},
                {"type":"text","text":"last"}
            ]),
        ),
        (
            "*«a»* *a😀* ~~«b»~~\n",
            json!([
                {"type":"text","text":"«a»","marks":[{"type":"italic"}]},
                {"type":"text","text":" "},
                {"type":"text","text":"a😀","marks":[{"type":"italic"}]},
                {"type":"text","text":" "},
                {"type":"text","text":"«b»","marks":[{"type":"strike"}]}
            ]),
        ),
        (
            "a★_b_\n",
            json!([
                {"type":"text","text":"a★"},
                {"type":"text","text":"b","marks":[{"type":"italic"}]}
            ]),
        ),
        (
            "aé_c_ a😀*«d»*\n",
            json!([{"type":"text","text":"aé_c_ a😀*«d»*"}]),
        ),
        (
            "*left  \nright*\n",
            json!([
                {"type":"text","text":"left","marks":[{"type":"italic"}]},
                {"type":"hardBreak"},
                {"type":"text","text":"right","marks":[{"type":"italic"}]}
            ]),
        ),
        (
            "Use `command <one>\n<two>` and ``x `&#42; C:\\Users``.\n",
            json!([
                {"type":"text","text":"Use "},
                {"type":"text","text":"command <one> <two>","marks":[{"type":"code"}]},
                {"type":"text","text":" and "},
                {"type":"text","text":"x `&#42; C:\\Users","marks":[{"type":"code"}]},
                {"type":"text","text":"."}
            ]),
        ),
    ] {
        let doc = seeded(2, "Before\n");
        doc.fold_outside_save_derived(ContentKind::Richdoc, source, Some("Before\n"))
            .unwrap();
        let (body, canonical) = reading(&doc).unwrap();
        assert_eq!(body["content"][0]["content"], expected, "{source:?}");
        assert_eq!(
            doc.preserved_markdown_source(&canonical).as_deref(),
            (source != canonical).then_some(source),
            "{source:?}"
        );
        let reopened = seeded(2, "Before\n");
        reopened
            .fold_outside_save_derived(ContentKind::Richdoc, &canonical, Some("Before\n"))
            .unwrap();
        let (reopened, _) = reading(&reopened).unwrap();
        assert!(same_document(&body, &reopened), "{canonical:?}");
    }
}

#[test]
fn held_source_leaves_the_note_untouched_until_a_supported_save() {
    let doc = seeded(2, "Before\n");
    let before = doc.encode_full_state();
    for source in [
        "Before\n\n<div>\nplain\n</div>\n",
        "Before `x\n<div>\ny`.\n",
        "Before\n\n```text\nunclosed\n",
        "Before\n\nSee [[one\ntwo]].\n",
    ] {
        assert!(
            matches!(
                doc.fold_outside_save_derived(ContentKind::Richdoc, source, Some("Before\n")),
                Err(CollabError::MarkdownNotRepresentable)
            ),
            "{source:?}"
        );
        assert_eq!(doc.encode_full_state(), before);
    }
    let saved = "Before\n\n```text\nclosed\n```\n";
    doc.fold_outside_save_derived(ContentKind::Richdoc, saved, Some("Before\n"))
        .unwrap();
    assert_eq!(markdown_of(&doc), saved);
}

#[test]
fn an_outside_table_save_keeps_the_table_and_a_peers_paragraph_edit() {
    use yrs::{Assoc, IndexedSequence};

    let before = "Before\n\nAfter\n";
    let file = "Before\n\n| h | a |\n| :- | -: |\n| **bold** | `x|y` |\n| &#32; left \\| right | x |\n| `C:\\Users` | `, ` |\n\nAfter\n";
    let doc = seeded(2, before);
    doc.fold_outside_save_derived(ContentKind::Richdoc, file, Some(before))
        .unwrap();
    assert_eq!(doc.note_schema_version(), 2);
    let (body, canonical) = reading(&doc).unwrap();
    let table = &body["content"][1];
    assert_eq!(table["type"], "table");
    assert_eq!(table["content"][0]["content"][0]["attrs"]["align"], "left");
    assert_eq!(table["content"][0]["content"][1]["attrs"]["align"], "right");
    let first_row = &table["content"][1]["content"];
    assert_eq!(
        first_row[0]["content"][0]["content"][0],
        serde_json::json!({"type": "text", "text": "bold", "marks": [{"type": "bold"}]})
    );
    assert_eq!(
        first_row[1]["content"][0]["content"][0],
        serde_json::json!({"type": "text", "text": "x|y", "marks": [{"type": "code"}]})
    );
    assert_eq!(
        table["content"][2]["content"][0]["content"][0]["content"][0]["text"],
        "&#32; left | right"
    );
    let code = &table["content"][3]["content"];
    assert_eq!(
        code[0]["content"][0]["content"][0],
        serde_json::json!({"type": "text", "text": "C:\\Users", "marks": [{"type": "code"}]})
    );
    assert_eq!(
        code[1]["content"][0]["content"][0],
        serde_json::json!({"type": "text", "text": ", ", "marks": [{"type": "code"}]})
    );
    assert_eq!(
        doc.settled_markdown_source(&canonical, || Ok::<_, ()>(Some(file.to_owned())))
            .unwrap()
            .as_deref()
            .unwrap_or(&canonical),
        file
    );

    let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
    let after_id = || {
        let txn = doc.doc.transact();
        let start = sequence.len(&txn) - 5;
        sequence
            .sticky_index(&txn, start, Assoc::After)
            .and_then(|position| position.id().copied())
            .unwrap()
    };
    let kept_id = after_id();
    let peer = copy(&doc, CLIENTS[1]);
    let peer_file = file.replace("\nAfter\n", "\nAfter!\n");
    let peer_edit = peer
        .fold_outside_save_derived(ContentKind::Richdoc, &peer_file, Some(file))
        .unwrap();
    let edited_file = file.replace("| x |", "| z |");
    doc.fold_outside_save_derived(ContentKind::Richdoc, &edited_file, Some(file))
        .unwrap();
    assert_eq!(after_id(), kept_id);
    let (_, edited_canonical) = reading(&doc).unwrap();
    doc.apply(&peer_edit).unwrap();
    let (merged, markdown) = reading(&doc).unwrap();
    let mut edited_table = table.clone();
    edited_table["content"][2]["content"][1]["content"][0]["content"][0]["text"] =
        serde_json::json!("z");
    assert_eq!(merged["content"][1], edited_table);
    assert_eq!(
        markdown,
        edited_canonical.replace("\nAfter\n", "\nAfter!\n")
    );
}

#[test]
fn a_rewrite_whose_reread_fails_leaves_its_note_alone() {
    let doc = note(&shared_folds()[0].before);
    let (state, vector) = (doc.encode_full_state(), doc.encode_state_vector());
    let refused = refusing_the_reread_here(|| {
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, "Changed\n")
    });
    assert!(matches!(
        refused,
        Err(CollabError::MarkdownNotRepresentable)
    ));
    assert_eq!(doc.encode_full_state(), state);
    assert_eq!(doc.encode_state_vector(), vector);
}

const CLIENTS: [u64; 3] = [
    0x1A_2B3C_4D5E_6F70,
    0x1A_2B3C_4D5E_6F71,
    0x1A_2B3C_4D5E_6F72,
];

fn seeded(format: u8, file: &str) -> Ydoc {
    let doc = Ydoc::with_client_id(CLIENTS[0]);
    if format == 2 {
        let meta = doc.doc.get_or_insert_map(ROOT_META);
        meta.insert(
            &mut doc.doc.transact_mut(),
            "schemaVersion",
            Any::Number(2.0),
        );
    }
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, file)
        .expect("the seed");
    doc
}

fn copy(doc: &Ydoc, client: u64) -> Ydoc {
    let copy = Ydoc::with_client_id(client);
    copy.apply(&doc.encode_full_state()).expect("the copy");
    copy
}

fn sequence_length(doc: &Ydoc) -> usize {
    let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
    let length = sequence.len(&doc.doc.transact());
    length as usize
}

#[test]
fn a_fold_keeps_the_letters_a_peer_is_typing_into() {
    let note = "one\n\ntwo\n\nthree\n";
    for (folded, typed, merged) in [
        (
            "two\n\nthree\n",
            "one\n\ntwoX\n\nthree\n",
            "twoX\n\nthree\n",
        ),
        (
            "one\n\nTWO\n\nthree\n",
            "one\n\ntwo\n\nthreeX\n",
            "one\n\nTWO\n\nthreeX\n",
        ),
        (
            "one\n\n- two\n\nthree\n",
            "one\n\ntwo\n\nXthree\n",
            "one\n\n- two\n\nXthree\n",
        ),
    ] {
        let base = seeded(2, note);
        let (ours, theirs) = (copy(&base, CLIENTS[1]), copy(&base, CLIENTS[2]));
        let ours_update = ours
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, folded)
            .expect("our fold");
        let theirs_update = theirs
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, typed)
            .expect("their typing");
        ours.apply(&theirs_update).unwrap();
        theirs.apply(&ours_update).unwrap();
        for doc in [&ours, &theirs] {
            assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, merged);
        }
    }
}

fn edited(doc: &Ydoc, edit: impl FnOnce(&mut yrs::TransactionMut, &yrs::TextRef, &MapRef)) {
    let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
    let containers = doc.doc.get_or_insert_map(ROOT_CONTAINERS);
    edit(&mut doc.doc.transact_mut(), &sequence, &containers);
}

fn boundaries(doc: &Ydoc) -> Vec<yrs::XmlElementRef> {
    let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
    let mut found = Vec::new();
    let _ = sequence.try_visit_items(&doc.doc.transact(), |item| {
        if let yrs::types::text::TextItem::Embed(Out::YXmlElement(element)) = item {
            if element.tag().as_ref() == body_sequence::BOUNDARY {
                found.push(element);
            }
        }
        Ok::<_, ()>(())
    });
    found
}

fn path_of(doc: &Ydoc, line: usize) -> Vec<String> {
    let element = boundaries(doc).swap_remove(line);
    let _reading = doc.doc.transact();
    match body_sequence::stored_under(&element, "path") {
        Some(Any::Array(ids)) => ids
            .iter()
            .map(|id| match id {
                Any::String(id) => id.to_string(),
                _ => String::new(),
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn markdown_of(doc: &Ydoc) -> String {
    doc.project(ContentKind::Richdoc).unwrap().content
}

fn fold(doc: &Ydoc, file: &str) {
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, file)
        .expect("the fold");
}

fn merged(ours: &Ydoc, theirs: &Ydoc) -> [String; 2] {
    let (our_state, their_state) = (ours.encode_full_state(), theirs.encode_full_state());
    ours.apply(&their_state).unwrap();
    theirs.apply(&our_state).unwrap();
    [markdown_of(ours), markdown_of(theirs)]
}

fn peers(base: &Ydoc) -> (Ydoc, Ydoc) {
    (copy(base, CLIENTS[1]), copy(base, CLIENTS[2]))
}

#[test]
fn a_formatting_only_save_keeps_a_peer_delete() {
    let base = seeded(2, "ab\n");
    let (ours, theirs) = peers(&base);
    let length = sequence_length(&ours);
    fold(&ours, "**ab**\n");
    assert_eq!(sequence_length(&ours), length);
    edited(&theirs, |txn, sequence, _| {
        let at = sequence.len(txn) - 1;
        sequence.remove_range(txn, at, 1);
    });
    assert_eq!(merged(&ours, &theirs), ["**a**\n", "**a**\n"]);
}

fn folded_while(
    base: &str,
    file: &str,
    edit: impl FnOnce(&mut yrs::TransactionMut, &yrs::TextRef, &MapRef),
) -> [String; 2] {
    let (ours, theirs) = peers(&seeded(2, base));
    fold(&ours, file);
    edited(&theirs, edit);
    merged(&ours, &theirs)
}

#[test]
fn a_line_added_or_deleted_takes_no_letters_from_the_line_above() {
    fn without_the_period(txn: &mut yrs::TransactionMut, sequence: &yrs::TextRef, _: &MapRef) {
        sequence.remove_range(txn, 4, 1);
    }
    fn shouted(txn: &mut yrs::TransactionMut, sequence: &yrs::TextRef, _: &MapRef) {
        sequence.insert(txn, 5, "!");
    }
    let (three, two) = ("One.\n\nTwo.\n\nSix.\n", "One.\n\nSix.\n");
    let after = "One\n\nTwo.\n\nSix.\n";
    assert_eq!(folded_while(two, three, without_the_period), [after, after]);
    let after = "One\n\nSix.\n";
    assert_eq!(folded_while(three, two, without_the_period), [after, after]);
    let after = "One.!\n\nSix.\n";
    assert_eq!(folded_while(three, two, shouted), [after, after]);
    let after = "First.!\n\nThird.\n";
    let kept = folded_while(
        "First.\n\nSecond.\n\nThird.\n",
        "First.\n\nThird.\n",
        |txn, sequence, _| sequence.insert(txn, 7, "!"),
    );
    assert_eq!(kept, [after, after]);

    let (ours, theirs) = peers(&seeded(2, "# Title\n\nTitle\n"));
    fold(&ours, "# Title\n");
    let title = boundaries(&theirs).swap_remove(0);
    edited(&theirs, move |txn, _, _| {
        title.insert_attribute(txn, "level", Any::Number(2.0));
    });
    assert_eq!(merged(&ours, &theirs), ["## Title\n", "## Title\n"]);

    let mut wrong = Vec::new();
    let mut expect = |kept: [String; 2], after: &str| {
        if kept != [after, after] {
            wrong.push((kept, after.to_owned()));
        }
    };
    let rule = ("A\n\n---\n\nB\n", "A\n\nB\n");
    let kept = folded_while(rule.0, rule.1, |txn, sequence, _| {
        sequence.remove_range(txn, 2, 1)
    });
    expect(kept, rule.1);
    let level = [("level", Any::Number(2.0))];
    let (title, ruled) = ("# Title\n", "---\n\n# Title\n");
    let kept = folded_beside(title, ruled, |doc| last_line_given(doc, &level));
    expect(kept, "***\n\n## Title\n");
    let kept = folded_beside(ruled, title, |doc| last_line_given(doc, &level));
    expect(kept, "## Title\n");
    let kept = folded_beside("- [ ] a\n", "---\n\n- [ ] a\n", |doc| {
        let item = path_of(doc, 0).swap_remove(1);
        edited(doc, move |txn, _, containers| {
            containers.insert(txn, format!("{item}.checked"), Any::Bool(true));
        });
    });
    expect(kept, "***\n\n- [x] a\n");
    assert!(wrong.is_empty(), "{wrong:#?}");
}

fn folded_beside(base: &str, file: &str, peer: impl FnOnce(&Ydoc)) -> [String; 2] {
    let (ours, theirs) = peers(&seeded(2, base));
    fold(&ours, file);
    peer(&theirs);
    merged(&ours, &theirs)
}

fn last_line_given(doc: &Ydoc, attributes: &[(&'static str, Any)]) {
    let line = boundaries(doc).pop().unwrap();
    let attributes = attributes.to_vec();
    edited(doc, move |txn, _, _| {
        for (name, value) in attributes {
            line.insert_attribute(txn, name, value);
        }
    });
}

fn writers(update: &[u8]) -> Vec<u64> {
    let update = Update::decode_v1(update).expect("an update");
    let mut clients: Vec<u64> = update.state_vector().iter().map(|(c, _)| c.get()).collect();
    clients.sort_unstable();
    clients
}

#[test]
fn two_computers_that_take_in_the_same_outside_save_in_format_two_write_it_once() {
    let note = seeded(2, "# Plan\n\n- [ ] a\n  - b\n\nText\n");
    let fold = |client: u64, file: &str| {
        let doc = copy(&note, client);
        let update = doc
            .fold_outside_save_derived(ContentKind::Richdoc, file, None)
            .expect(file);
        (doc, update)
    };
    let saved = "# Plan\n\n- [ ] a\n  - b\n  - c\n\n> Quoted\n\nText\n";
    let ((here, mine), (_, theirs)) = (fold(CLIENTS[1], saved), fold(CLIENTS[2], saved));
    assert_eq!(mine, theirs);
    let length = sequence_length(&here);
    here.apply(&theirs).expect("their fold");
    assert_eq!(sequence_length(&here), length);
    assert_eq!(here.project(ContentKind::Richdoc).unwrap().content, saved);
    let other = "# Plan\n\n- [ ] a\n  - b\n  - d\n\nText\n";
    let (_, different) = fold(CLIENTS[2], other);
    assert_eq!(writers(&mine).len(), 1);
    assert_ne!(writers(&mine), writers(&different));
    let merged = copy(&note, CLIENTS[0]);
    merged.apply(&mine).expect("one fold");
    merged.apply(&different).expect("the other fold");
    merged
        .project(ContentKind::Richdoc)
        .expect("the merged note reads");
}

/// Each pair of saves changes other lines of one note. Merged, both are whole.
#[test]
fn saves_of_other_lines_come_out_whole_beside_each_other() {
    let cases = [
        (
            "paragraphs",
            "Aa\n\nBb\n\nCc\n\nDd\n\nEe\n",
            [
                "Aa one\n\nBb\n\nCc\n\nDd\n\nEe one\n",
                "Aa\n\nBb\n\nNew middle\n\nDd\n\nEe\n",
            ],
            "Aa one\n\nBb\n\nNew middle\n\nDd\n\nEe one\n",
        ),
        (
            "headings",
            "# Aa\n\nBb\n\n## Cc\n\nDd\n\n# Ee\n",
            [
                "# Aa one\n\nBb\n\n## Cc\n\nDd\n\n# Ee one\n",
                "# Aa\n\nBb\n\n## New middle\n\nDd\n\n# Ee\n",
            ],
            "# Aa one\n\nBb\n\n## New middle\n\nDd\n\n# Ee one\n",
        ),
        (
            "list items",
            "- Aa\n- Bb\n- Cc\n- Dd\n- Ee\n",
            [
                "- Aa one\n- Bb\n- Cc\n- Dd\n- Ee one\n",
                "- Aa\n- Bb\n- New middle\n- Dd\n- Ee\n",
            ],
            "- Aa one\n- Bb\n- New middle\n- Dd\n- Ee one\n",
        ),
        (
            "to-dos",
            "- [ ] Aa\n- [ ] Bb\n- [ ] Cc\n- [ ] Dd\n",
            [
                "- [x] Aa one\n- [ ] Bb\n- [ ] Cc\n- [ ] Dd one\n",
                "- [ ] Aa\n- [ ] Bb\n- [x] New middle\n- [ ] Dd\n",
            ],
            "- [x] Aa one\n- [ ] Bb\n- [x] New middle\n- [ ] Dd one\n",
        ),
        (
            "quotes",
            "> Aa\n>\n> Bb\n>\n> Cc\n>\n> Dd\n",
            [
                "> Aa one\n>\n> Bb\n>\n> Cc\n>\n> Dd one\n",
                "> Aa\n>\n> New middle\n>\n> Cc\n>\n> Dd\n",
            ],
            "> Aa one\n>\n> New middle\n>\n> Cc\n>\n> Dd one\n",
        ),
        (
            "around code",
            "Aa\n\n```js\nlet a;\n```\n\nBb\n",
            [
                "Aa one\n\n```js\nlet a;\n```\n\nBb one\n",
                "Aa\n\n```js\nlet other;\n```\n\nBb\n",
            ],
            "Aa one\n\n```js\nlet other;\n```\n\nBb one\n",
        ),
        (
            "table cells",
            "| Aa | Bb |\n| --- | --- |\n| Cc | Dd |\n| Ee | Ff |\n",
            [
                "| Aa one | Bb |\n| --- | --- |\n| Cc | Dd |\n| Ee | Ff one |\n",
                "| Aa | Bb |\n| --- | --- |\n| New | Dd |\n| Ee | Ff |\n",
            ],
            "| Aa one | Bb |\n| --- | --- |\n| New | Dd |\n| Ee | Ff one |\n",
        ),
        (
            "formatting",
            "Aa\n\nBb\n\nCc\n\nDd\n",
            [
                "**Aa** one\n\nBb\n\nCc\n\n*Dd* one\n",
                "Aa\n\nBb\n\n**New** middle\n\nDd\n",
            ],
            "**Aa** one\n\nBb\n\n**New** middle\n\n*Dd* one\n",
        ),
        (
            "next lines",
            "Aa\n\nBb\n\nCc\n",
            ["Aa one\n\nBb one\n\nCc\n", "Aa\n\nBb\n\nCc two\n"],
            "Aa one\n\nBb one\n\nCc two\n",
        ),
        (
            "a line added and one changed",
            "Aa\n\nBb\n\nCc\n\nDd\n",
            [
                "Aa\n\nAdded\n\nBb\n\nCc\n\nDd one\n",
                "Aa\n\nBb\n\nNew\n\nDd\n",
            ],
            "Aa\n\nAdded\n\nBb\n\nNew\n\nDd one\n",
        ),
        ("lines of one code block", "```js\none\ntwo\nthree\nfour\nfive\n```\n", ["```js\none!\ntwo\nthree\nfour\nfive!\n```\n", "```js\none\ntwo\nTHREE\nfour\nfive\n```\n"], "```js\none!\ntwo\nTHREE\nfour\nfive!\n```\n"),
        ("lines of one wrapped paragraph", "one\ntwo\nthree\nfour\nfive\n", ["one!\ntwo\nthree\nfour\nfive!\n", "one\ntwo\nTHREE\nfour\nfive\n"], "one!\ntwo\nTHREE\nfour\nfive!\n"),
        ("around repeated lines", "Aa\n\nxx\n\nxx\n\nxx\n\nZz\n", ["Aa one\n\nNew\n\nxx\n\nxx\n\nxx\n\nZz one\n", "Aa\n\nxx\n\nxx changed\n\nxx\n\nZz\n"], "Aa one\n\nNew\n\nxx\n\nxx changed\n\nxx\n\nZz one\n"),
        ("around images", "Aa\n\n![one](one.png)\n\n![two](two.png)\n\n![six](six.png)\n\nZz\n", ["Aa one\n\nNew\n\n![one](one.png)\n\n![two](two.png)\n\n![six](six.png)\n\nZz one\n", "Aa\n\n![one](one.png)\n\n![two](two.png) seen\n\n![six](six.png)\n\nZz\n"], "Aa one\n\nNew\n\n![one](one.png)\n\n![two](two.png) seen\n\n![six](six.png)\n\nZz one\n"),
        ("lines apart by hard breaks", "one  \ntwo  \nthree  \nfour  \nfive\n", ["one!  \ntwo  \nthree  \nfour  \nfive!\n", "one  \ntwo  \nTHREE  \nfour  \nfive\n"], "one!  \ntwo  \nTHREE  \nfour  \nfive!\n"),
        ("around a math block", "Aa\n\n$$\nx\n$$\n\nZz\n", ["Aa one\n\nNew\n\n$$\nx\n$$\n\nZz one\n", "Aa\n\n$$\ny\n$$\n\nZz\n"], "Aa one\n\nNew\n\n$$\ny\n$$\n\nZz one\n"),
        ("around a run of repeated lines that grew", "Aa\n\nxx\n\nxx\n\nxx\n\nxx\n\nZz\n", ["Aa one\n\nxx\n\nxx\n\nxx\n\nxx\n\nxx\n\nZz one\n", "Aa\n\nxx first\n\nxx\n\nxx third\n\nxx\n\nZz\n"], "Aa one\n\nxx first\n\nxx\n\nxx third\n\nxx\n\nxx\n\nZz one\n"),
    ];
    let mut wrong = Vec::new();
    let written = |file: &str| markdown_of(&seeded(2, file));
    for (name, base, saves, whole) in cases {
        for [mine, other] in [saves, [saves[1], saves[0]]] {
            let (ours, theirs) = peers(&seeded(2, base));
            fold(&ours, mine);
            fold(&theirs, other);
            assert_eq!(
                [markdown_of(&ours), markdown_of(&theirs)],
                [written(mine), written(other)],
                "{name}"
            );
            let merged = merged(&ours, &theirs);
            if merged != [written(whole), written(whole)] {
                wrong.push(format!("{name}: {merged:?}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn add_empty_line(doc: &Ydoc) {
    edited(doc, |txn, sequence, _| {
        let end = sequence.len(txn);
        let line = yrs::XmlElementPrelim::empty(body_sequence::BOUNDARY);
        let line = sequence.insert_embed(txn, end, line);
        line.insert_attribute(txn, "type", "paragraph");
        line.insert_attribute(txn, "path", Any::from(Vec::<Any>::new()));
    });
}

/// A live editor keeps an empty line below the last one, and a file doesn't
/// show it. A save that changes the last line still changes it by its letters.
#[test]
fn typing_at_the_end_of_a_changed_line_stays_there_beside_empty_lines() {
    let base = "Alpha one.\n\nDelta four.\n\nEpsilon added.\n";
    let save = "Alpha saved.\n\nDelta four.\n\nEpsilon saved.\n";
    let whole = "Alpha saved.\n\nDelta four.\n\nEpsilon saved. TYPED\n";
    for empty in [0, 1] {
        let live = seeded(2, base);
        if empty == 1 {
            add_empty_line(&live);
        }
        assert_eq!(markdown_of(&live), base);
        for (saving, typing) in [(CLIENTS[1], CLIENTS[2]), (CLIENTS[2], CLIENTS[1])] {
            let (saving, typing) = (copy(&live, saving), copy(&live, typing));
            fold(&saving, save);
            assert_eq!(markdown_of(&saving), save);
            edited(&typing, |txn, sequence, _| {
                let end = sequence.len(txn) - empty;
                sequence.insert(txn, end, " TYPED");
            });
            assert_eq!(
                merged(&saving, &typing),
                [whole, whole],
                "{empty} empty lines"
            );
        }
    }
}

#[test]
fn a_save_keeps_what_a_peer_types_in_the_empty_line_below_the_last() {
    let live = seeded(2, "One\n\nTwo\n");
    add_empty_line(&live);
    let (ours, theirs) = peers(&live);
    fold(&ours, "One\n\nTwo more\n\nThree\n");
    edited(&theirs, |txn, sequence, _| {
        let end = sequence.len(txn);
        sequence.insert(txn, end, "Typed");
    });
    let whole = "One\n\nTwo more\n\nThree\n\nTyped\n";
    assert_eq!(merged(&ours, &theirs), [whole, whole]);
}

/// What two saves of one note merge into, in either order, or where they differ.
fn both_saves(base: &str, mine: &str, other: &str) -> String {
    let live = seeded(2, base);
    add_empty_line(&live);
    let merged = [[1, 2], [2, 1]].map(|order| {
        let [ours, theirs] = order.map(|client| copy(&live, CLIENTS[client]));
        fold(&ours, mine);
        fold(&theirs, other);
        let [here, there] = merged(&ours, &theirs);
        assert_eq!(here, there);
        here
    });
    match merged[0] == merged[1] {
        true => merged[0].clone(),
        false => format!("{merged:?}"),
    }
}

/// A line that says the same in another kind of block is that line, also beside
/// lines that begin and end alike.
#[test]
fn headings_that_all_change_their_level_keep_a_peers_words() {
    let phases = |mark: &str, first: usize, four: &str| {
        let name = |n: usize| {
            if n == 4 {
                four.to_owned()
            } else {
                n.to_string()
            }
        };
        let line = |n: usize| format!("{mark} Phase {}.\n", name(n));
        (first..=5).map(line).collect::<Vec<_>>().join("\n")
    };
    assert_eq!(
        both_saves(
            &phases("#", 1, "4"),
            &phases("##", 0, "4"),
            &phases("#", 1, "9")
        ),
        phases("##", 0, "9")
    );
    assert_eq!(
        both_saves(
            "Intro\nkeep this line\n\ndeleted line\n",
            "Intro\n\n# keep this line\n",
            "Intro\nkeep this fine line\n\ndeleted line\n",
        ),
        "Intro\n\n# keep this fine line\n"
    );
}

/// However many lines pair with others that begin or end alike, that never
/// outweighs one line more that changes.
#[test]
fn many_ties_never_outweigh_a_line_that_stays() {
    // Each line begins and ends like the one five lines further on in the save.
    let line = |n: usize, word: &str| {
        let end = char::from(b'a' + (n % 10) as u8);
        format!("{end}{word}{n}{end}")
    };
    let file = |from: usize, count: usize, word: &str, kept: &str| {
        let mut lines: Vec<String> = (from..from + count).map(|n| line(n, word)).collect();
        lines[560] = kept.to_owned();
        lines.join("\n\n") + "\n"
    };
    let base = |kept: &str| file(5, 600, "x", kept);
    let saved = |kept: &str| file(0, 605, "y", kept);
    let merged = both_saves(&base("KEEP ME"), &saved("KEEP ME"), &base("KEEP THIS ME"));
    assert!(merged == saved("KEEP THIS ME"), "{merged}");
}

/// A whole save weighs a bounded number of pairs of lines, however many groups
/// its lines fall into, and none where one side has no lines.
#[test]
fn a_save_weighs_a_bounded_number_of_lines() {
    let weighed = std::cell::Cell::new(0_u64);
    let pairs = |had: &[usize], given: &[usize]| {
        weighed.set(0);
        let pairs = body_sequence_fold::paired(had, given, |at, to| {
            weighed.set(weighed.get() + 1);
            u64::from(had[at] != given[to]) << 40
        });
        (pairs, weighed.get())
    };
    let groups = |own: usize| -> Vec<usize> {
        let group = |n: usize| [vec![10 + n, own], vec![1; 498], vec![own + 1]].concat();
        (0..100).flat_map(group).collect()
    };
    let (found, count) = pairs(&groups(2), &groups(4));
    assert!(count < 1_100_000, "{count} pairs");
    assert_eq!(found.len(), 50_101);
    let empty_lines = [vec![2], vec![1; 4_200_000], vec![3]].concat();
    let (found, count) = pairs(&[2, 3], &empty_lines);
    assert_eq!(found, [(0, 0), (1, 4_200_001), (2, 4_200_002)]);
    assert!(count < 10, "{count} pairs");
}

/// What a peer's change of one setting and a save merge into, in both orders.
fn setting_beside(base: &str, save: &str, change: impl Fn(&Ydoc)) -> [String; 2] {
    let live = seeded(2, base);
    add_empty_line(&live);
    [[1, 2], [2, 1]].map(|order| {
        let [theirs, ours] = order.map(|client| copy(&live, CLIENTS[client]));
        change(&theirs);
        fold(&ours, save);
        let [here, there] = merged(&ours, &theirs);
        assert_eq!(here, there);
        here
    })
}

/// A part with very many lines to weigh leaves the small ones their share.
#[test]
fn a_huge_part_takes_no_work_from_a_small_one() {
    let equations = "$$\nx\n$$\n\n$$\nx\n$$\n\n";
    let file = |code: String, one: &str, last: &str| {
        format!("```\n{code}```\n\nDivider\n\n{one}\n\n{equations}{last}\n")
    };
    let equal = |first: &str, last: &str| format!("{first}\n{}{last}\n", "x\n".repeat(998));
    // Different lines, but none that stands only once.
    let twice = |first: &str, last: &str| {
        let lines = (0..499).map(|n| format!("line {n}\nline {n}\n"));
        format!("{first}\n{}{last}\n", lines.collect::<String>())
    };
    for (had, given) in [
        (equal("New", "Now"), equal("Old", "Was")),
        (twice("New", "Now"), twice("Old", "Was")),
    ] {
        let merged = setting_beside(&file(had, "P", "Q"), &file(given, "R", "S\n\nT"), |doc| {
            let mut lines = boundaries(doc).into_iter();
            let equation = lines.find(|line| {
                let _reading = doc.doc.transact();
                body_sequence::stored_under(line, "type") == Some(Any::from("mathBlock"))
            });
            let equation = equation.expect("an equation");
            edited(doc, |txn, _, _| {
                equation.insert_attribute(txn, "tex", "x + Orchid");
            });
        });
        for text in merged {
            assert!(
                text.contains("x + Orchid"),
                "{:?}",
                text.split("Divider").last()
            );
        }
    }
}

/// A line whose text is replaced is still the one in its own container.
#[test]
fn a_replaced_line_keeps_the_callout_it_is_in() {
    for first in ["> [!note] Red\n> cat", "fog"] {
        let base = format!("{first}\n\n> [!note] Blue\n> dog\n");
        let merged = setting_beside(&base, "> [!note] Blue\n> fox\n", |doc| {
            let containers = doc.doc.get_or_insert_map(ROOT_CONTAINERS);
            let title = containers
                .iter(&doc.doc.transact())
                .find_map(|(key, value)| {
                    (value == Out::Any(Any::from("Blue"))).then(|| key.to_string())
                })
                .expect("the title");
            edited(doc, |txn, _, containers| {
                containers.insert(txn, title, "Blue Orchid");
            });
        });
        let whole = "> [!note] Blue Orchid\n> fox\n";
        assert_eq!(merged, [whole, whole], "{first}");
    }
}

/// Images whose settings read alike one after the other are not the same.
#[test]
fn images_that_run_together_alike_keep_their_own_captions() {
    let images = [
        "![red](1234.png)",
        "![red1](234.png)",
        "![red12](34.png)",
        "![red123](4.png)",
    ];
    let file = |first: &str, images: &[&str], last: &str| {
        format!("{first}\n\n{}\n\n{last}\n", images.join("\n\n"))
    };
    let mut seen = images;
    seen[2] = "![red12](34.png) seen";
    assert_eq!(
        both_saves(
            &file("P", &images, "Q"),
            &file("New", &images[1..], "End"),
            &file("P", &seen, "Q"),
        ),
        file("New", &seen[1..], "End")
    );
}

/// Items, callouts, lists and cells that say the same differ by their settings.
#[test]
fn a_containers_settings_tell_equal_lines_apart() {
    for (base, mine, other, whole) in [
        (
            "- [ ] xx\n- [ ] xx\n- [x] xx\n- [ ] yy\n",
            "- [ ] xx\n- [x] xx\n- [ ] yy\n",
            "- [ ] xx\n- [ ] xx\n- [x] zz\n- [ ] yy\n",
            "- [ ] xx\n- [x] zz\n- [ ] yy\n",
        ),
        (
            "> [!note] A\n> xx\n\n> [!note] B\n> xx\n\n> [!tip] C\n> xx\n\nEnd\n",
            "> [!note] B\n> xx\n\n> [!tip] C\n> xx\n\nEnd\n",
            "> [!note] A\n> xx\n\n> [!note] B\n> xx\n\n> [!tip] C\n> zz\n\nEnd\n",
            "> [!note] B\n> xx\n\n> [!tip] C\n> zz\n\nEnd\n",
        ),
        (
            "1. xx\n\nP\n\n5. xx\n\nP\n\n9. xx\n\nEnd\n",
            "5. xx\n\nP\n\n9. xx\n\nEnd\n",
            "1. xx\n\nP\n\n5. xx\n\nP\n\n9. zz\n\nEnd\n",
            "5. xx\n\nP\n\n9. zz\n\nEnd\n",
        ),
    ] {
        assert_eq!(both_saves(base, mine, other), whole);
    }
}

/// An embed no reader shows at the start of a note doesn't shift which block
/// each line is in.
#[test]
fn an_unread_embed_at_the_start_leaves_each_line_in_its_block() {
    let live = seeded(2, "A\n\n# xx\n\nxx\n\n## xx\n\nZ\n");
    edited(&live, |txn, sequence, _| {
        sequence.insert_embed(txn, 0, Any::from("unread"));
    });
    let (ours, theirs) = peers(&live);
    fold(&ours, "B\n\nxx\n\n## xx\n\nY\n");
    fold(&theirs, "A\n\n# xx\n\nxx\n\n## zz\n\nZ\n");
    let whole = "B\n\nxx\n\n## zz\n\nY\n";
    assert_eq!(merged(&ours, &theirs), [whole, whole]);
}

/// A note's own last block can be empty too. The empty line below it is not it.
#[test]
fn words_typed_below_an_empty_last_block_stay_below_it() {
    let mut wrong = Vec::new();
    for end in EMPTY_ENDS {
        let file = |first: &str| format!("{first}\n\n{end}\n");
        let live = seeded(2, &file("One"));
        add_empty_line(&live);
        let (ours, theirs) = peers(&live);
        fold(&ours, &file("Two"));
        edited(&theirs, |txn, sequence, _| {
            let end = sequence.len(txn);
            sequence.insert(txn, end, "Typed");
        });
        let whole = markdown_of(&seeded(2, &(file("Two") + "\nTyped\n")));
        let merged = merged(&ours, &theirs);
        if merged != [whole.clone(), whole.clone()] {
            wrong.push(format!("{end:?}: {merged:?}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Saves two computers make of one live page, which keeps an empty line below
/// its last one. Merged in either order, both are whole.
#[test]
fn saves_beside_a_live_empty_line_and_equal_lines_come_out_whole() {
    let math = |tex: &[&str]| {
        let blocks = tex.iter().map(|tex| format!("$$\n{tex}\n$$\n"));
        blocks.collect::<Vec<_>>().join("\n")
    };
    let lines = |lines: &[&str]| lines.join("\n\n") + "\n";
    let cases = [
        (
            "a line added at the end",
            lines(&["A", "B", "C"]),
            [lines(&["A", "B", "C", "D"]), lines(&["X", "B", "C"])],
            lines(&["X", "B", "C", "D"]),
        ),
        (
            "an equation removed",
            math(&["x", "y", "z"]),
            [math(&["y", "z"]), math(&["x", "y", "w"])],
            math(&["y", "w"]),
        ),
        (
            "an equation added",
            math(&["x", "y", "z"]),
            [math(&["n", "x", "y", "z"]), math(&["x", "y", "w"])],
            math(&["n", "x", "y", "w"]),
        ),
        (
            "an image removed",
            lines(&["![](x.png)", "![](y.png)", "![](z.png)"]),
            [
                lines(&["![](y.png)", "![](z.png)"]),
                lines(&["![](x.png)", "![](y.png)", "![](w.png)"]),
            ],
            lines(&["![](y.png)", "![](w.png)"]),
        ),
        (
            "a repeated line changed and one added",
            lines(&["xx"; 5]),
            [
                lines(&["AA", "xx", "xx", "xx", "xx", "New"]),
                lines(&["xx", "xx", "BB", "xx", "xx"]),
            ],
            lines(&["AA", "xx", "BB", "xx", "xx", "New"]),
        ),
        (
            "headings that say the same as a line of a paragraph",
            "A\nxx\n\n# xx\n\n## xx\n\n### xx\n\nZ\n".to_owned(),
            [
                "N\n\nB\nY\n\n# xx\n\n## xx\n\n### xx\n\nM\n\nL\n\nC\n".to_owned(),
                "A\nxx\n\n# xx\n\n## BB\n\n### xx\n\nZ\n".to_owned(),
            ],
            "N\n\nB\nY\n\n# xx\n\n## BB\n\n### xx\n\nM\n\nL\n\nC\n".to_owned(),
        ),
        (
            "a line of code moved to the top",
            "```\nfirst\nkeep\nmoved\n```\n".to_owned(),
            [
                "```\nmoved\nadded\nkeep\n```\n".to_owned(),
                "```\nfirst\nkeep!\nmoved\n```\n".to_owned(),
            ],
            "```\nmoved\nadded\nkeep!\n```\n".to_owned(),
        ),
        (
            "a repeated line between others that change",
            lines(&["xx", "xx", "aa"]),
            [
                lines(&["cc", "xx", "dd", "ee"]),
                lines(&["xx", "xx!", "aa"]),
            ],
            lines(&["cc", "xx!", "dd", "ee"]),
        ),
        (
            "a line above one paragraph that repeats its first",
            "yy\nn1\nxx\nxx\nyy\n".to_owned(),
            [
                "New\nyy\nn1\nxx\nxx\nend\n".to_owned(),
                "yy\nn1\nBB\nxx\nyy\n".to_owned(),
            ],
            "New\nyy\nn1\nBB\nxx\nend\n".to_owned(),
        ),
    ];
    let mut wrong = Vec::new();
    for (name, base, saves, whole) in cases {
        for empty in [false, true] {
            for order in [[1, 2], [2, 1]] {
                let live = seeded(2, &base);
                if empty {
                    add_empty_line(&live);
                }
                let [ours, theirs] = order.map(|client| copy(&live, CLIENTS[client]));
                fold(&ours, &saves[0]);
                fold(&theirs, &saves[1]);
                let merged = merged(&ours, &theirs);
                if merged != [whole.clone(), whole.clone()] {
                    wrong.push(format!("{name}, empty line {empty}, {order:?}: {merged:?}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Random saves over every kind of line: each reads as its file, and what two
/// computers saved reads the same on both.
#[test]
fn random_saves_read_as_their_file_and_merge_alike() {
    let mut state = 0x2545_f491_u64;
    let mut random = |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let words = [
        "ab",
        "bc",
        "**ab** ca",
        "cab",
        "*b* a",
        "`ab`",
        "a[b](https://a.example)",
        "é😀",
        "**a**X",
    ];
    let mut checked = 0;
    for round in 0..600 {
        let block = |random: &mut dyn FnMut(usize) -> usize| {
            let word = |random: &mut dyn FnMut(usize) -> usize| {
                format!("{}{}", words[random(9)], random(9))
            };
            match random(18) {
                0 => format!("# {}", word(random)),
                1 => format!(
                    "- {}\n- {}\n  - {}",
                    word(random),
                    word(random),
                    word(random)
                ),
                2 => format!("- [ ] {}\n- [x] {}", word(random), word(random)),
                3 => format!("> {}\n>\n> {}", word(random), word(random)),
                4 => format!("```js\na{}\nb\n```", random(9)),
                5 => format!(
                    "| {} | b |\n| --- | --- |\n| {} | d |",
                    word(random),
                    word(random)
                ),
                6 => "---".to_owned(),
                9 => format!("> [!note] {}\n> {}", word(random), word(random)),
                10 => format!("3. {}\n4. {}", word(random), word(random)),
                11 => format!("$$\nx^{}\ny\n$$", random(9)),
                12 => format!("a{}  \nb", random(9)),
                13 => format!("![a{}](p{}.png)", random(3), random(3)),
                14 => format!("a{}\nb{}\nc{}", random(9), random(3), random(9)),
                16 => ["#", "```\n```", "- ", "&nbsp;"][random(4)].to_owned(),
                15 => format!("See [[Note {}]] and $x_{}$", random(3), random(3)),
                _ => word(random),
            }
        };
        let base: Vec<String> = (0..2 + random(6)).map(|_| block(&mut random)).collect();
        let save = |random: &mut dyn FnMut(usize) -> usize| {
            let mut blocks = base.clone();
            for _ in 0..1 + random(4) {
                let at = random(blocks.len());
                match random(4) {
                    0 if blocks.len() > 1 => drop(blocks.remove(at)),
                    1 => blocks.insert(at, block(random)),
                    2 => {
                        let to = random(blocks.len());
                        blocks.swap(at, to);
                    }
                    _ => blocks[at] = block(random),
                }
            }
            let front = ["", "---\ntitle: Plan\n---\n\n", "---\ntitle: Trip\n---\n\n"];
            front[random(3)].to_owned() + &blocks.join("\n\n") + "\n"
        };
        let saves = [save(&mut random), save(&mut random)];
        let note = seeded(2, &(base.join("\n\n") + "\n"));
        if random(2) == 0 {
            // Some lines lose their own boundary, as after a join.
            for _ in 0..1 + random(3) {
                let (mut lines, mut passed) = (Vec::new(), 0);
                let sequence = note.doc.get_or_insert_text(ROOT_SEQUENCE);
                let _ = sequence.try_visit_items(&note.doc.transact(), |item| {
                    passed += match item {
                        yrs::types::text::TextItem::Letters(text) => {
                            text.encode_utf16().count() as u32
                        }
                        yrs::types::text::TextItem::Format(..) => 0,
                        _ => {
                            lines.push(passed);
                            1
                        }
                    };
                    Ok::<_, ()>(())
                });
                if lines.is_empty() {
                    break;
                }
                let at = lines[random(lines.len())];
                edited(&note, |txn, sequence, _| sequence.remove_range(txn, at, 1));
            }
            if note.project(ContentKind::Richdoc).is_err() {
                continue;
            }
        }
        if round % 2 == 0 {
            add_empty_line(&note);
        }
        let (ours, theirs) = peers(&note);
        for (doc, file) in [(&ours, &saves[0]), (&theirs, &saves[1])] {
            fold(doc, file);
            assert_eq!(
                markdown_of(doc),
                markdown_of(&seeded(2, file)),
                "{round}: {base:?} to {file:?}"
            );
        }
        checked += 1;
        let [here, there] = merged(&ours, &theirs);
        assert_eq!(here, there, "{round}: {base:?} to {saves:?}");
    }
    assert!(checked > 300, "{checked} rounds");
}

#[test]
fn a_save_writes_only_the_lines_it_changes() {
    let lines: Vec<String> = (0..200).map(|n| format!("item {n} of the list")).collect();
    let file = |lines: &[String]| lines.join("\n\n") + "\n";
    let (doc, mut saved) = (seeded(2, &file(&lines)), lines);
    for at in [0, 99, 199] {
        saved[at].push('!');
    }
    let update = doc
        .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &file(&saved))
        .expect("the fold");
    assert!(update.len() < 100, "{} bytes", update.len());
}

/// A line without a boundary of its own takes no place in the sequence, so the
/// changes on either side of it share one offset.
#[test]
fn two_changes_beside_a_bare_line_leak_no_formatting() {
    use yrs::types::{text::TextItem, Attrs};
    let bold = || Attrs::from([(Arc::from("bold"), Any::from(HashMap::<String, Any>::new()))]);
    let items = |tag: &str, marks: Attrs, file: &str| {
        let doc = seeded(2, "x\n");
        edited(&doc, |txn, sequence, _| {
            boundary_becomes(txn, sequence, tag);
            sequence.remove_range(txn, 1, 1);
            sequence.insert_with_attributes(txn, 1, "ab", marks);
            let image = sequence.insert_embed(txn, 3, yrs::XmlElementPrelim::empty("image"));
            image.insert_attribute(txn, "src", "x.png");
        });
        assert_eq!(boundaries(&doc).len(), 1);
        fold(&doc, file);
        assert_eq!(markdown_of(&doc), markdown_of(&seeded(2, file)));
        let mut items = Vec::new();
        let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
        let _ = sequence.try_visit_items(&doc.doc.transact(), |item| {
            items.push(match item {
                TextItem::Letters(text) => text.to_string(),
                TextItem::Format(_, Any::Null) => "off".to_owned(),
                TextItem::Format(..) => "bold".to_owned(),
                _ => "*".to_owned(),
            });
            Ok::<_, ()>(())
        });
        items.join(" ")
    };
    let hidden = items("codeBlock", bold(), "ab!\n\n![a](y.png)\n");
    let shown = items("paragraph", Attrs::new(), "**ab**!\n\n![a](y.png)\n");
    assert_eq!(
        [hidden.as_str(), shown.as_str()],
        ["* ab ! * *", "* bold ab off ! * *"]
    );
}

fn boundary_becomes(txn: &mut yrs::TransactionMut, sequence: &yrs::TextRef, tag: &str) {
    let mut line = None;
    let _ = sequence.try_visit_items(txn, |item| {
        if let yrs::types::text::TextItem::Embed(Out::YXmlElement(element)) = item {
            line = Some(element);
        }
        Ok::<_, ()>(())
    });
    line.expect("the line").insert_attribute(txn, "type", tag);
}

/// Saves that a fold once refused, because the letters it wrote took marks that
/// begin or end just after them.
#[test]
fn letters_written_beside_marks_take_only_their_own() {
    for (before, after) in [
        ("One\n\n**ab**c\n", "Two\n\n**a**Xc\n"),
        ("One\n\nx**ab**c\n", "Two\n\nxYc\n"),
        ("**ab**c\n", "**a**Xc\n"),
        ("One\n\n`foo()` bar\n", "Two\n\n`foo`: bar\n"),
        ("One\n\nc**ab**\n", "Two\n\ncX**b**\n"),
        ("One\n\n*a***b***c*\n", "Two\n\n*a*X*c*\n"),
    ] {
        let doc = seeded(2, before);
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, after)
            .unwrap_or_else(|error| panic!("{before:?} to {after:?}: {error:?}"));
        assert_eq!(markdown_of(&doc), markdown_of(&seeded(2, after)));
    }
}

#[test]
fn bold_taken_off_by_a_peer_does_not_come_back_past_new_paragraphs() {
    let base = seeded(2, "**one\ntwo\nthree\nfour\nfive** end\n\nNext\n");
    let (ours, theirs) = peers(&base);
    fold(
        &ours,
        "**one**\n\n**two\nthree\nfour**\n\n**five** end\n\nNext\n",
    );
    fold(&theirs, "one\ntwo\nthree\nfour\nfive end\n\nNext\n");
    let whole = "one\n\ntwo\nthree\nfour\n\nfive end\n\nNext\n";
    assert_eq!(merged(&ours, &theirs), [whole, whole]);
}

/// Two saves whose changes stand at least two lines apart merge into exactly
/// both, in every kind of block that holds lines, also beside the empty line a live
/// editor keeps below the last one. Beside lines that repeat, a file can't always
/// say which of them changed, so there the lines may come in another order.
#[test]
fn random_saves_of_lines_apart_merge_into_exactly_both() {
    let mut state = 0x1234_5677_u64;
    let mut random = |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let marked = [
        "ab",
        "**ab** c",
        "a *b*",
        "`ab`",
        "**a**X",
        "a[b](https://a.example)",
        "é😀",
    ];
    let (mut wrong, mut checked) = (Vec::new(), 0);
    for round in 0..1_500 {
        let kind = round % 7;
        let file = |lines: &[String]| match kind {
            0 => lines.join("\n\n") + "\n",
            1 => format!("```js\n{}\n```\n", lines.join("\n")),
            2 => lines.join("\n") + "\n",
            3 => lines.join("  \n") + "\n",
            4 => lines.iter().map(|line| format!("- {line}\n")).collect(),
            5 => lines.iter().map(|line| format!("> {line}\n")).collect(),
            _ => format!("$$\n{}\n$$\n", lines.join("\n$$\n\n$$\n")),
        };
        let mut names = 0;
        let mut line = |random: &mut dyn FnMut(usize) -> usize| {
            names += 1;
            let word = match kind {
                1 | 6 => "ab",
                _ => marked[random(marked.len())],
            };
            format!("{word} n{names}")
        };
        let repeats = round % 3 == 0;
        let base: Vec<String> = (0..5 + random(5))
            .map(|_| match repeats && random(3) > 0 {
                true => ["xx", "yy"][random(2)].to_owned(),
                false => line(&mut random),
            })
            .collect();
        // What each save makes of each line: itself, nothing, another, or one more
        // above it or below the last. Which of some equal lines went, no file says.
        let mut edits: [Vec<Option<Vec<String>>>; 2] =
            [vec![None; base.len()], vec![None; base.len()]];
        for _ in 0..2 + random(4) {
            let (who, at) = (random(2), random(base.len()));
            let near = at.saturating_sub(1)..(at + 2).min(base.len());
            if edits[1 - who][near].iter().any(Option::is_some) {
                continue;
            }
            let once = base.iter().filter(|line| **line == base[at]).count() == 1;
            edits[who][at] = Some(match random(4) {
                0 if once => Vec::new(),
                0 | 1 => vec![line(&mut random)],
                2 if at + 1 == base.len() => vec![base[at].clone(), line(&mut random)],
                _ => vec![line(&mut random), base[at].clone()],
            });
        }
        let apply = |edits: &[&Vec<Option<Vec<String>>>]| -> Vec<String> {
            let edit = |at: usize| edits.iter().find_map(|edits| edits[at].clone());
            (0..base.len())
                .flat_map(|at| edit(at).unwrap_or_else(|| vec![base[at].clone()]))
                .collect()
        };
        let [mine, other] = [apply(&[&edits[0]]), apply(&[&edits[1]])];
        if mine == base || other == base || mine.is_empty() || other.is_empty() {
            continue;
        }
        let both = markdown_of(&seeded(2, &file(&apply(&[&edits[0], &edits[1]]))));
        let live = seeded(2, &file(&base));
        if round % 4 < 2 {
            add_empty_line(&live);
        }
        checked += 1;
        for order in [[1, 2], [2, 1]] {
            let [ours, theirs] = order.map(|client| copy(&live, CLIENTS[client]));
            fold(&ours, &file(&mine));
            fold(&theirs, &file(&other));
            let merged = merged(&ours, &theirs);
            let lines = |text: &str| {
                let mut lines: Vec<String> = text.lines().map(str::to_owned).collect();
                if repeats {
                    lines.sort_unstable();
                }
                lines
            };
            if merged[0] != merged[1] || lines(&merged[0]) != lines(&both) {
                wrong.push(format!("{round} kind {kind} {order:?}: {base:?}\n  {mine:?}\n  {other:?}\n  gave {:?}\n  want {both:?}", merged[0]));
            }
        }
    }
    let some = wrong.iter().take(6).cloned().collect::<Vec<_>>().join("\n");
    assert!(wrong.is_empty(), "{} of {checked}:\n{some}", wrong.len());
    assert!(checked > 700, "{checked} rounds");
}

/// Past the most changes a fold writes apart, it writes one range.
#[test]
fn a_save_of_very_many_lines_is_written_as_one_range() {
    for (lines, apart) in [(1_000, true), (1_001, false)] {
        let file = |end: &str| {
            (0..lines)
                .map(|n| format!("i{n}{end}\n\n"))
                .collect::<String>()
        };
        let doc = seeded(2, file("").trim_end());
        let update = doc
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, file("!").trim_end())
            .expect("the fold");
        assert_eq!(markdown_of(&doc).trim_end(), file("!").trim_end());
        assert_eq!(update.len() < 40 * lines, apart, "{} bytes", update.len());
    }
}

/// A block that takes too much work to change line by line is written as one
/// range, and the rest of the note still line by line.
#[test]
fn only_a_block_that_takes_too_much_work_is_written_as_one_range() {
    let words = "x".repeat(400);
    for (lines, apart) in [(400, true), (600, false)] {
        let file = |start: &str, mid: &str| {
            let code: String = (0..lines)
                .map(|n| format!("{start}{n} {words}\n"))
                .collect();
            format!("Aa{start}\n\n```\n{code}```\n\nMid{mid}\n\nZz{start}\n")
        };
        let (ours, theirs) = peers(&seeded(2, &file("", "")));
        let update = ours
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &file("!", ""))
            .expect("the fold");
        assert_eq!(update.len() < 400 * lines, apart, "{} bytes", update.len());
        fold(&theirs, &file("", " one"));
        let both = file("!", " one");
        assert_eq!(merged(&ours, &theirs), [both.clone(), both]);
    }
}

/// Changes of formatting alone count as work too.
#[test]
fn a_block_with_too_many_changes_of_formatting_is_written_as_one_range() {
    for (words, apart) in [(1_000, true), (8_000, false)] {
        let file = |bold: &str| {
            format!("word {bold}word{bold} ")
                .repeat(words)
                .trim_end()
                .to_owned()
                + "\n"
        };
        let doc = seeded(2, &file(""));
        let update = doc
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &file("**"))
            .expect("the fold");
        assert_eq!(markdown_of(&doc), file("**"));
        let letters = update.windows(4).any(|bytes| bytes == b"word");
        assert_eq!(letters, !apart, "{words} words");
    }
}

/// A line of a random note: how its block is written, and what it says.
type Said = (&'static str, String);

/// What a save makes of one line: blocks put above and below it, and what
/// stands in its place.
#[derive(Clone, Default)]
struct LineEdit {
    above: Vec<Said>,
    lines: Vec<Said>,
    below: Vec<Said>,
}

const ALONE: [&str; 11] = [
    "",
    "# ",
    "## ",
    "### ",
    "- ",
    "> ",
    "- [ ] ",
    "- [x] ",
    "> [!note] t\n> ",
    "> [!tip] t\n> ",
    "$",
];
const TOGETHER: [&str; 5] = ["```", "\n", "  \n", "|", "\n  - "];
const EMPTY_ENDS: [&str; 8] = [
    "- a\n- ",
    "- [ ] ",
    "> a\n>\n> &nbsp;",
    "> [!note] t\n>",
    "| h | c |\n| --- | --- |\n| t |  |",
    "```\n```",
    "- [x] a\n- [ ] ",
    "1. ",
];

fn written(blocks: &[Vec<Said>], end: &str) -> String {
    let block = |lines: &Vec<Said>| {
        let kind = lines[0].0;
        let said: Vec<&str> = lines.iter().map(|line| line.1.as_str()).collect();
        match kind {
            "$" => format!("$$\n{}\n$$", said[0]),
            "```" => format!("```\n{}\n```", said.join("\n")),
            "|" => said
                .join(" | b |\n| ")
                .replacen(" | b |", " | b |\n| --- | --- |", 1),
            "\n" | "  \n" => said.join(kind),
            // Each item below the first is one of its items.
            "\n  - " => format!("- {}", said.join(kind)),
            _ => format!("{kind}{}", said[0]),
        }
    };
    let block = |lines: &Vec<Said>| match lines[0].0 {
        "|" if lines.len() == 1 => format!("| {} | b |\n| --- | --- |", lines[0].1),
        "|" => format!("| {} | b |", block(lines)),
        _ => block(lines),
    };
    let mut blocks: Vec<String> = blocks.iter().map(block).collect();
    blocks.extend((!end.is_empty()).then(|| end.to_owned()));
    blocks.join("\n\n") + "\n"
}

/// The lines a note shows, in any order, each with the kind of its block and
/// every space that isn't a table's.
fn shown_lines(markdown: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut within = "";
    for line in markdown.lines() {
        let line = match line.starts_with('|') {
            true => line.split_whitespace().collect::<Vec<_>>().join(" "),
            // An empty item has no space after it at the note's end.
            false if line.ends_with(['.', ']', ' ']) && line.trim_end().ends_with(['.', ']']) => {
                line.trim_end().to_owned()
            }
            false => line.to_owned(),
        };
        if line.starts_with("```") || line == "$$" {
            let fence = if line == "$$" { "$" } else { "`" };
            within = if within.is_empty() { fence } else { "" };
        } else if !line.trim_matches(['|', '-', ' ', '>', '\\']).is_empty() {
            lines.push(format!("{within}{line}"));
        }
    }
    lines.sort_unstable();
    lines
}

/// Whether a save can only be read as leaving each line in `lines` where
/// `from` says it went, as the reading that changes the fewest lines.
fn says_where(had: &[Said], given: &[(Said, Option<usize>)], lines: &[usize]) -> bool {
    let (rows, columns) = (had.len() + 1, given.len() + 1);
    let costs = |same: &dyn Fn(usize, usize) -> bool| {
        let mut costs = vec![vec![0_usize; columns]; rows];
        for (at, to) in (0..rows).flat_map(|at| (0..columns).map(move |to| (at, to))) {
            costs[at][to] = match (at, to) {
                (0, _) | (_, 0) => at + to,
                _ => (costs[at - 1][to - 1] + usize::from(!same(at - 1, to - 1)))
                    .min(costs[at - 1][to] + 1)
                    .min(costs[at][to - 1] + 1),
            };
        }
        costs
    };
    let same = |at: usize, to: usize| had[at] == given[to].0;
    let ahead = costs(&same);
    let behind = costs(&|at, to| same(had.len() - 1 - at, given.len() - 1 - to));
    let least = ahead[had.len()][given.len()];
    let behind = |at: usize, to: usize| behind[had.len() - at][given.len() - to];
    lines.iter().all(|&at| {
        let Some(from) = given.iter().position(|line| line.1 == Some(at)) else {
            return false;
        };
        (0..=given.len()).all(|to| {
            let deleted = ahead[at][to] + 1 + behind(at + 1, to) == least;
            let step = usize::from(to == given.len() || !same(at, to));
            let paired = to < given.len() && ahead[at][to] + step + behind(at + 1, to + 1) == least;
            !deleted && paired == (to == from && step == 0)
        })
    })
}

/// How random saves of lines apart came out.
#[derive(Debug, Default)]
struct Tally {
    checked: usize,
    clear: usize,
    refused: Vec<String>,
    differ: Vec<String>,
    broken: Vec<String>,
    broken_unclear: Vec<String>,
}

fn random_mixed_saves(seed: u64, rounds: usize) -> Tally {
    let mut state = seed;
    let mut random = |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let marked = ["ab", "**ab** c", "a *b*", "`ab`", "**a**X", "é😀"];
    let mut tally = Tally::default();
    for round in 0..rounds {
        let mut names = 0;
        let mut fresh = |random: &mut dyn FnMut(usize) -> usize, kind: &str| {
            names += 1;
            if kind.starts_with('#') {
                return format!("Phase {names}.");
            }
            let word = match kind {
                "$" => "ab",
                "```" => ["ab", "  ab", "      ab"][random(3)],
                _ => marked[random(marked.len())],
            };
            format!("{word} n{names}")
        };
        let mut base: Vec<Vec<Said>> = Vec::new();
        for _ in 0..3 + random(5) {
            let (kind, count) = match random(3) {
                0 => (TOGETHER[random(5)], 1 + random(5)),
                _ => (ALONE[random(11)], 1),
            };
            let mut say = || match random(3) < round % 3 {
                true => ["xx", "yy"][random(2)].to_owned(),
                false => fresh(&mut random, kind),
            };
            base.push((0..count).map(|_| (kind, say())).collect());
        }
        let end = match random(2) {
            0 => EMPTY_ENDS[random(EMPTY_ENDS.len())],
            _ => "",
        };
        let flat: Vec<Said> = base.concat();
        let mut edits: [Vec<Option<LineEdit>>; 2] =
            [vec![None; flat.len()], vec![None; flat.len()]];
        for who in [1, 0] {
            // Sometimes every heading gets another level.
            let level = (random(6) == 0).then(|| ALONE[1 + random(3)]);
            for (at, (kind, said)) in flat.iter().enumerate() {
                let near = at.saturating_sub(1)..(at + 2).min(flat.len());
                let free = edits[1 - who][near].iter().all(Option::is_none);
                if let Some(level) = level.filter(|_| free && kind.starts_with('#')) {
                    edits[who][at] = Some(LineEdit {
                        lines: vec![(level, said.clone())],
                        ..LineEdit::default()
                    });
                }
            }
            for _ in 0..1 + random([6, 2][who]) {
                let (at, to) = (random(flat.len()), random(flat.len()));
                let taken = |at: usize| {
                    let near = at.saturating_sub(1)..(at + 2).min(flat.len());
                    edits[1 - who][near].iter().any(Option::is_some)
                };
                if taken(at) {
                    continue;
                }
                let (kind, said) = &flat[at];
                let alone = ALONE.contains(kind);
                let first = edits[who][at].is_none();
                let mut edit = edits[who][at].clone().unwrap_or_else(|| LineEdit {
                    lines: vec![flat[at].clone()],
                    ..LineEdit::default()
                });
                let block = {
                    let mut lines = 0;
                    base.iter().find_map(|block| {
                        lines += block.len();
                        (at < lines).then(|| (lines - block.len(), lines - 1))
                    })
                };
                let (start, last) = block.expect("its block");
                match random(7) {
                    0 if first => edit.lines.clear(),
                    1 if first => edit.lines = vec![(*kind, fresh(&mut random, kind))],
                    2 if first && *kind == "```" => {
                        edit.lines = vec![(*kind, format!("  {said}"))];
                    }
                    2 if first => edit.lines = vec![(*kind, format!("{said}!"))],
                    3 if alone || (at == start && random(2) == 0) => {
                        let kind = ALONE[random(11)];
                        edit.above.push((kind, fresh(&mut random, kind)));
                    }
                    3 => edit.lines.insert(0, (*kind, fresh(&mut random, kind))),
                    4 if alone || (at == last && random(2) == 0) => {
                        let kind = ALONE[random(11)];
                        edit.below.push((kind, fresh(&mut random, kind)));
                    }
                    4 => edit.lines.push((*kind, fresh(&mut random, kind))),
                    5 if first && alone => edit.lines = vec![(ALONE[random(10)], said.clone())],
                    6 if first && at.abs_diff(to) > 1 && !taken(to) && edits[who][to].is_none() => {
                        let place = flat[to].0;
                        let said = said.trim_start().to_owned();
                        let mut there = LineEdit::default();
                        match ALONE.contains(&place) {
                            true => {
                                let kind = if alone { *kind } else { "" };
                                there.above.push((kind, said));
                            }
                            false => there.lines.push((place, said)),
                        }
                        there.lines.push(flat[to].clone());
                        edits[who][to] = Some(there);
                        edit.lines.clear();
                    }
                    _ => continue,
                }
                edits[who][at] = Some(edit);
            }
        }
        let apply = |edits: &[&Vec<Option<LineEdit>>]| {
            let (mut blocks, mut from, mut at) = (Vec::new(), Vec::new(), 0);
            for block in &base {
                let (mut above, mut lines, mut below) = (Vec::new(), Vec::new(), Vec::new());
                for line in block {
                    match edits.iter().find_map(|edits| edits[at].clone()) {
                        None => lines.push((line.clone(), Some(at))),
                        Some(edit) => {
                            above.extend(edit.above.into_iter().map(|said| (said, None)));
                            lines.extend(edit.lines.into_iter().map(|said| {
                                let kept = said == *line;
                                (said, kept.then_some(at))
                            }));
                            below.extend(edit.below.into_iter().map(|said| (said, None)));
                        }
                    }
                    at += 1;
                }
                from.extend(above.iter().chain(&lines).chain(&below).cloned());
                let said = |lines: Vec<(Said, Option<usize>)>| -> Vec<Said> {
                    lines.into_iter().map(|line| line.0).collect()
                };
                blocks.extend(said(above).into_iter().map(|line| vec![line]));
                match ALONE.contains(&block[0].0) {
                    true => blocks.extend(said(lines).into_iter().map(|line| vec![line])),
                    false if lines.is_empty() => {}
                    false => blocks.push(said(lines)),
                }
                blocks.extend(said(below).into_iter().map(|line| vec![line]));
            }
            (blocks, from)
        };
        let [(mine, my_lines), (other, other_lines)] = [apply(&[&edits[0]]), apply(&[&edits[1]])];
        if mine == base || other == base || mine.is_empty() || other.is_empty() {
            continue;
        }
        let [mine, other] = [written(&mine, end), written(&other, end)];
        let mut both = shown_lines(&markdown_of(&seeded(
            2,
            &written(&apply(&[&edits[0], &edits[1]]).0, end),
        )));
        let types = random(3) == 0;
        if types {
            both.push("Typed".to_owned());
            both.sort_unstable();
        }
        // Each line one save changes, and the lines beside it.
        let changed = |who: usize| -> Vec<usize> {
            let near = |at: usize| at.saturating_sub(1)..(at + 2).min(flat.len());
            let changed = |at: &usize| edits[who][near(*at)].iter().any(Option::is_some);
            (0..flat.len()).filter(changed).collect()
        };
        let clear = says_where(&flat, &my_lines, &changed(1))
            && says_where(&flat, &other_lines, &changed(0));
        let live = seeded(2, &written(&base, end));
        add_empty_line(&live);
        tally.checked += 1;
        tally.clear += usize::from(clear);
        for order in [[1, 2], [2, 1]] {
            let [ours, theirs] = order.map(|client| copy(&live, CLIENTS[client]));
            let told = |gave: &dyn std::fmt::Debug| {
                format!(
                    "{round} {order:?} typed {types}: {:?}\n  {mine:?}\n  {other:?}\n  gave {gave:?}",
                    written(&base, end)
                )
            };
            let mut read = true;
            for (doc, file) in [(&ours, &mine), (&theirs, &other)] {
                read &= doc
                    .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, file)
                    .is_ok();
            }
            if !read {
                tally.refused.push(told(&"refused"));
                break;
            }
            if types {
                edited(&theirs, |txn, sequence, _| {
                    let at = sequence.len(txn);
                    sequence.insert(txn, at, "Typed");
                });
            }
            let merged = merged(&ours, &theirs);
            if merged[0] != merged[1] {
                tally.differ.push(told(&merged));
                break;
            }
            if shown_lines(&merged[0]) != both {
                match clear {
                    true => tally.broken.push(told(&merged[0])),
                    false => tally.broken_unclear.push(told(&merged[0])),
                }
                break;
            }
        }
    }
    tally
}

/// Two saves of a live page whose changes stand at least two lines apart merge
/// into both: each line somebody wrote, and no other. The lines are of every
/// kind, and many say the same. Where one save can be read in two ways that
/// change as few lines, and one of them touches a line beside the other save's,
/// it doesn't say that they stand apart, and isn't held to it.
#[test]
fn random_saves_of_mixed_lines_apart_merge_into_both() {
    let tally = random_mixed_saves(0x0bad_cafe_u64, 1_000);
    let some = |all: &[String]| all.iter().take(4).cloned().collect::<Vec<_>>().join("\n");
    println!(
        "MIXED checked {} clear {} refused {} differ {} broken {} unclear {}",
        tally.checked,
        tally.clear,
        tally.refused.len(),
        tally.differ.len(),
        tally.broken.len(),
        tally.broken_unclear.len()
    );
    assert!(tally.refused.is_empty(), "{}", some(&tally.refused));
    assert!(tally.differ.is_empty(), "{}", some(&tally.differ));
    assert!(tally.broken.is_empty(), "{}", some(&tally.broken));
    assert!(tally.clear > 400, "{tally:?}");
}

/// Both sides change words and spaces of a few lines, often of one line. A
/// join that asks nobody is exactly both changes, and they are of other words.
#[test]
fn a_random_join_that_asks_nobody_holds_both_changes_to_the_space() {
    // A line's indent, then each word with the space before it, and what
    // follows it.
    type Line = Vec<String>;
    let mut state = 0x0dd_ba11_u64;
    let mut random = |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let written = |code: bool, lines: &[Line]| {
        let line = |line: &Line| {
            let mark = if code { "" } else { "-" };
            format!("{}{mark}{}\n", line[0], line[1..].concat())
        };
        let lines: String = lines.iter().map(line).collect();
        let lines = if code {
            format!("```\n{lines}```\n")
        } else {
            lines
        };
        format!("Aa\n\n{lines}\nZz\n")
    };
    let (mut quiet, mut asked, mut clashes) = (0, 0, 0);
    for round in 0..1_500 {
        let code = round % 3 == 0;
        let deepest = if code { 2 } else { 1 };
        let mut words = 0;
        let mut fresh = |random: &mut dyn FnMut(usize) -> usize| {
            words += 1;
            match random(4) {
                0 => format!(" `c{words}  d{words}`"),
                _ => format!(" w{words}"),
            }
        };
        let base: Vec<Line> = (0..1 + random(3))
            .map(|at| {
                let mut line = vec!["  ".repeat(random(at + 1).min(deepest))];
                for _ in 0..1 + random(4) {
                    line.extend([fresh(&mut random), String::new()]);
                }
                line
            })
            .collect();
        let mut sides = [base.clone(), base.clone()];
        let mut moves = false;
        for side in &mut sides {
            for _ in 0..1 + random(2) {
                let line = random(base.len());
                let at = random(base[line].len());
                let to = random(base[line].len()) | 1;
                let near = at.saturating_sub(1)..(at + 2).min(base[line].len());
                if side[line][near.clone()] != base[line][near] {
                    continue;
                }
                let was = &base[line][at];
                // Sometimes a word moves within its line, or the line within
                // the note.
                if random(6) == 0 && at % 2 == 0 && at > 0 && to < base[line].len() {
                    if side[line][to].is_empty() && !(at..at + 2).contains(&(to + 1)) {
                        side[line][to] = std::mem::take(&mut side[line][at]);
                        moves = true;
                    }
                    continue;
                }
                side[line][at] = match (at, random(3)) {
                    (0, by) => "  ".repeat(by.min(line).min(deepest)),
                    _ if was.contains('`') => was.replace("  d", " d"),
                    (at, _) if at % 2 == 0 => fresh(&mut random),
                    (_, 0) if base[line].len() > 3 => String::new(),
                    (_, 1) if code => format!("  {was}"),
                    _ => fresh(&mut random),
                };
            }
        }
        // Each part as the side that changed it has it.
        let (mut both, mut clash) = (base.clone(), false);
        for (line, parts) in both.iter_mut().enumerate() {
            for (at, part) in parts.iter_mut().enumerate() {
                let [one, two] = [0, 1].map(|side| sides[side][line][at].clone());
                clash |= one != two && one != *part && two != *part;
                *part = if one == *part { two } else { one };
            }
        }
        // A line one side moves is one the other side may delete.
        if random(8) == 0 && base.len() == 3 && !clash {
            moves = true;
            sides[0].rotate_left(1);
            both = sides[1].clone();
            match random(2) {
                0 => drop(sides[1].remove(0)),
                _ => sides[1][2] = vec![String::new(), fresh(&mut random)],
            }
        }
        let live = seeded(2, &written(code, &base));
        let (ours, theirs) = peers(&live);
        fold(&ours, &written(code, &sides[0]));
        fold(&theirs, &written(code, &sides[1]));
        let [had, one, two] = [&live, &ours, &theirs].map(markdown_of);
        let [joined, _] = merged(&ours, &theirs);
        if one == had || two == had {
            continue;
        }
        let both = markdown_of(&seeded(2, &written(code, &both)));
        clashes += usize::from(clash);
        if dohc_engine_domain::holds_both_changes(&had, &one, &two, &joined) {
            quiet += 1;
            let told = format!("{round}: {had:?}\n  {one:?}\n  {two:?}\n  gave {joined:?}");
            assert!(moves || !clash && joined == both, "{told}\n  want {both:?}");
            let has = |text: &str, word| text.split_whitespace().any(|other| other == word);
            for word in had
                .split_whitespace()
                .filter(|word| word.starts_with(['w', '`']))
            {
                let gone = !has(&one, word) || !has(&two, word);
                assert!(!gone || !has(&joined, word), "{told}\n  brings back {word}");
            }
        } else {
            asked += usize::from(!clash && joined == both);
        }
    }
    println!("WORDS quiet {quiet}, clashes {clashes}, asked without need {asked}");
    assert!(quiet > 400 && clashes > 100, "{quiet} {clashes}");
}
