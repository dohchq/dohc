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
    ];
    let mut checked = 0;
    for round in 0..600 {
        let block = |random: &mut dyn FnMut(usize) -> usize| {
            let word = |random: &mut dyn FnMut(usize) -> usize| {
                format!("{}{}", words[random(8)], random(9))
            };
            match random(17) {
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
