use super::*;

fn note(blocks: usize, edit: &str) -> String {
    let mut text = String::new();
    for n in 0..blocks {
        if n > 0 {
            text.push_str("\n\n");
        }
        match n % 10 {
            0 => text.push_str(&format!("## Section {n}")),
            7 => text.push_str(&format!("- item {n} one\n- item {n} two")),
            _ => text.push_str(&format!(
                "Paragraph {n} says something ordinary about the week."
            )),
        }
        if n == blocks / 2 {
            text.push_str(edit);
        }
    }
    text.push('\n');
    text
}

fn folded(markdown: &str) -> Ydoc {
    let doc = Ydoc::wire();
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    doc
}

fn body_json(doc: &Ydoc) -> Value {
    let body = doc.doc.get_or_insert_xml_fragment(ROOT_BODY);
    let txn = doc.doc.transact();
    xml_json(&txn, XmlOut::Fragment(body))
}

fn fold_over(before: &str, after: &str) -> Vec<u8> {
    let doc = folded(before);
    let update = doc
        .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, after)
        .expect(after);
    let fresh = folded(after);
    assert_eq!(
        doc.project_richdoc().unwrap(),
        fresh.project_richdoc().unwrap(),
        "{before:?} -> {after:?}"
    );
    assert_eq!(
        body_json(&doc),
        body_json(&fresh),
        "{before:?} -> {after:?}"
    );
    update
}

#[test]
fn an_unchanged_outside_save_changes_nothing() {
    let markdown = note(50, "");
    let doc = folded(&markdown);
    let before = doc.encode_state_vector();
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &markdown)
        .unwrap();
    assert_eq!(doc.encode_state_vector(), before);
}

#[test]
fn folding_over_another_note_reads_as_a_fresh_fold() {
    let corpus: Value = serde_json::from_str(include_str!(
        "../../../../tools/rust-engine-program/nested-markdown-contract.json"
    ))
    .unwrap();
    let sources: Vec<&str> = corpus["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| case["fileFold"] == true)
        .map(|case| case["source"].as_str().unwrap())
        .collect();
    assert!(sources.len() > 1);
    let folds = |markdown: &str| {
        Ydoc::wire()
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
            .is_ok()
    };
    let shared = "Shared paragraph.";
    let mut checked = 0;
    for pair in sources.windows(2) {
        // As they are, then with a block both share at the start, and at the end.
        let pairs = [
            (pair[0].to_owned(), pair[1].to_owned()),
            (
                format!("{shared}\n\n{}", pair[0]),
                format!("{shared}\n\n{}", pair[1]),
            ),
            (
                format!("{}\n\n{shared}\n", pair[0].trim_end()),
                format!("{}\n\n{shared}\n", pair[1].trim_end()),
            ),
        ];
        for (before, after) in pairs {
            if folds(&before) && folds(&after) {
                fold_over(&before, &after);
                checked += 1;
            }
        }
    }
    assert!(
        checked >= sources.len(),
        "{checked} of {} pairs",
        3 * (sources.len() - 1)
    );
    for (before, after) in [
        ("One.\n\nTwo.\n", "Two.\n"),
        ("Two.\n", "One.\n\nTwo.\n"),
        ("One.\n\nTwo.\n\nThree.\n", "One.\n\nThree.\n"),
        ("One.\n\nTwo.\n", "Two.\n\nOne.\n"),
    ] {
        fold_over(before, after);
    }
}

fn writers(update: &[u8]) -> Vec<u64> {
    let update = Update::decode_v1(update).expect("an update");
    let mut clients: Vec<u64> = update.state_vector().iter().map(|(c, _)| c.get()).collect();
    clients.sort_unstable();
    clients
}

fn elsewhere(doc: &Ydoc) -> Ydoc {
    let copy = Ydoc::wire();
    copy.apply(&doc.encode_full_state()).expect("the copy");
    copy
}

fn fold(doc: &Ydoc, kind: ContentKind, file: &str) -> Vec<u8> {
    doc.fold_outside_save_derived(kind, file, None).expect(file)
}

fn in_format(two: bool, markdown: &str) -> Ydoc {
    let doc = Ydoc::wire();
    if two {
        let meta = doc.doc.get_or_insert_map(ROOT_META);
        meta.insert(&mut doc.doc.transact_mut(), "schemaVersion", 2.0);
    }
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    assert_eq!(doc.note_schema_version(), if two { 2 } else { 1 });
    doc
}

fn taken_in_twice(base: &Ydoc, kind: ContentKind, saved: &str, settled: Option<&str>) -> Vec<u8> {
    let (here, there) = (elsewhere(base), elsewhere(base));
    let mine = here
        .fold_outside_save_derived(kind, saved, settled)
        .expect(saved);
    let theirs = there
        .fold_outside_save_derived(kind, saved, settled)
        .expect(saved);
    assert_eq!(mine, theirs, "{saved:?}");
    assert_eq!(writers(&mine).len(), 1, "{saved:?}");
    here.apply(&theirs).expect("their fold");
    there.apply(&mine).expect("my fold");
    assert_eq!(here.encode_full_state(), there.encode_full_state());
    let read = here.project(kind).unwrap().content;
    let read = if kind == ContentKind::Richdoc {
        here.settled_markdown_source(&read, || Ok::<_, ()>(settled.map(str::to_owned)))
            .unwrap()
            .unwrap_or(read)
    } else {
        read
    };
    assert_eq!(read, saved);
    mine
}

#[test]
fn two_computers_that_take_in_the_same_outside_save_write_it_once() {
    for two in [false, true] {
        for blocks in [20, 5000] {
            let base = in_format(two, &note(blocks, ""));
            if blocks > 20 {
                assert!(
                    base.encode_full_state().len() > 256 * 1024,
                    "{blocks} blocks"
                );
            }
            taken_in_twice(&base, ContentKind::Richdoc, &note(blocks, " Edited."), None);
        }
    }
    let base = Ydoc::wire();
    fold(&base, ContentKind::Plaintext, "one\ntwo\n");
    taken_in_twice(&base, ContentKind::Plaintext, "one\nthree\n", None);
}

#[test]
fn different_outside_saves_onto_one_note_never_share_a_writer() {
    let base = folded(&note(20, ""));
    let edited = note(20, " Edited.");
    let fewer = edited.replacen(
        "Paragraph 3 says something ordinary about the week.\n\n",
        "",
        1,
    );
    let writer = |file: &str| writers(&fold(&elsewhere(&base), ContentKind::Richdoc, file));
    let (one, other, shorter) = (
        writer(&edited),
        writer(&note(20, " Changed.")),
        writer(&fewer),
    );
    assert_eq!(one.len(), 1);
    assert_ne!(one, other);
    assert_ne!(one, shorter);
    let doc = elsewhere(&base);
    let first = writers(&fold(&doc, ContentKind::Richdoc, &edited));
    fold(&doc, ContentKind::Richdoc, &note(20, ""));
    let again = writers(&fold(&doc, ContentKind::Richdoc, &edited));
    assert_ne!(first, again);
    assert_eq!(doc.project_richdoc().unwrap(), edited);
    let merged = elsewhere(&base);
    for file in [&edited, &note(20, " Changed.")] {
        merged
            .apply(&fold(&elsewhere(&base), ContentKind::Richdoc, file))
            .expect("a fold");
    }
    merged.project_richdoc().expect("the merged note reads");
}
