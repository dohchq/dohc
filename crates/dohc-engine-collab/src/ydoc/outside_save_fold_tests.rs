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
fn a_one_line_outside_save_costs_the_same_in_a_short_and_a_long_note() {
    let short = fold_over(&note(50, ""), &note(50, " Edited."));
    let long = fold_over(&note(500, ""), &note(500, " Edited."));
    // Replacing the whole body made the long note's update ten times the
    // short one's; now both carry one changed paragraph.
    assert!(
        long.len() <= short.len() + 16,
        "short {}, long {}",
        short.len(),
        long.len()
    );
    assert!(long.len() < 200, "long {}", long.len());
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

fn json_keeps_block<A: ReadTxn, B: ReadTxn>(
    old_txn: &A,
    old: &XmlOut,
    new_txn: &B,
    new: &XmlOut,
) -> bool {
    fn plain<T: ReadTxn>(txn: &T, node: &XmlOut) -> bool {
        match node {
            XmlOut::Element(element) => {
                element
                    .attributes(txn)
                    .all(|(_, value)| matches!(value, Out::Any(_)))
                    && element.children(txn).count() as u32 == element.len(txn)
                    && element.children(txn).all(|child| plain(txn, &child))
            }
            XmlOut::Text(text) => text
                .diff(txn, YChange::identity)
                .iter()
                .all(|chunk| matches!(chunk.insert, Out::Any(_))),
            XmlOut::Fragment(_) => false,
        }
    }
    plain(old_txn, old) && xml_json(old_txn, old.clone()) == xml_json(new_txn, new.clone())
}

fn blocks_of(doc: &Ydoc) -> Vec<XmlOut> {
    let body = doc.doc.get_or_insert_xml_fragment(ROOT_BODY);
    let txn = doc.doc.transact();
    body.children(&txn).collect()
}

/// A note holding `markdown` after another note was folded into it first, so
/// its blocks sit among deleted ones, as a live note's do.
fn with_history(markdown: &str) -> Option<Ydoc> {
    let doc = folded("An earlier note.\n\n- with a list\n");
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .ok()?;
    Some(doc)
}

fn agree(old: &Ydoc, new: &Ydoc, tally: &mut [usize; 2]) {
    let (old_blocks, new_blocks) = (blocks_of(old), blocks_of(new));
    let (old_txn, new_txn) = (old.doc.transact(), new.doc.transact());
    for old in &old_blocks {
        for new in &new_blocks {
            let json = json_keeps_block(&old_txn, old, &new_txn, new);
            assert_eq!(
                same_xml(&old_txn, old, &new_txn, new),
                json,
                "{} vs {}",
                xml_json(&old_txn, old.clone()),
                xml_json(&new_txn, new.clone())
            );
            tally[usize::from(json)] += 1;
        }
    }
}

const NEAR_MISSES: &[&str] = &[
    "Kept.",
    "Kept!",
    "Kept. ",
    "## Kept.",
    "### Kept.",
    "**Kept.**",
    "*Kept.*",
    "`Kept.`",
    "~~Kept.~~",
    "[Kept.](https://a.example)",
    "[Kept.](https://b.example)",
    "[Kept.](https://a.example \"title\")",
    "Kept **and** bold.",
    "Kept *and* bold.",
    "Kept **and bold.**",
    "Line one  \nline two",
    "Line one\\\nline two",
    "![Kept.](a.png)",
    "![Kept!](a.png)",
    "- Kept.",
    "- Kept.\n- Two.",
    "- Kept.\n- Too.",
    "* Kept.",
    "1. Kept.",
    "3. Kept.",
    "1. Kept.\n2. Two.",
    "- [ ] Kept.",
    "- [x] Kept.",
    "- Kept.\n  - Nested.",
    "- Kept.\n  - Nested!",
    "- Kept.\n\n  More.",
    "> Kept.",
    "> Kept!",
    "> - Kept.",
    "```\nKept.\n```",
    "```rust\nKept.\n```",
    "```ts\nKept.\n```",
    "    Kept.",
    "| a | b |\n|---|---|\n| 1 | 2 |",
    "| a | b |\n|---|---|\n| 1 | 3 |",
    "| a | b |\n|:--|--:|\n| 1 | 2 |",
    "| a | c |\n|---|---|\n| 1 | 2 |",
    "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |",
    "Paragraph.\n\n---",
];

fn foldable_near_misses() -> Vec<&'static str> {
    NEAR_MISSES
        .iter()
        .copied()
        .filter(|markdown| {
            Ydoc::wire()
                .rewrite_content_to_markdown_for_fold(
                    ContentKind::Richdoc,
                    &format!("{markdown}\n"),
                )
                .is_ok()
        })
        .collect()
}

#[test]
fn the_direct_comparison_decides_as_the_json_one_did() {
    let mut tally = [0, 0];
    // Every near miss the fold can hold against every other, each from a
    // note with history against a fresh fold. A note the fold can't hold,
    // such as a nested list, never reaches the comparison.
    let foldable = foldable_near_misses();
    assert!(foldable.len() >= 10, "{foldable:?}");
    let fresh: Vec<Ydoc> = foldable
        .iter()
        .map(|markdown| folded(&format!("{markdown}\n")))
        .collect();
    for old in &foldable {
        let old = with_history(&format!("{old}\n")).expect(old);
        for new in &fresh {
            agree(&old, new, &mut tally);
        }
    }
    let corpus: Value = serde_json::from_str(include_str!(
        "../../../../tools/rust-engine-program/nested-markdown-contract.json"
    ))
    .unwrap();
    let pairs: Vec<(Ydoc, Ydoc)> = corpus["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|case| {
            let source = case["source"].as_str().unwrap();
            let fresh = Ydoc::wire();
            fresh
                .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, source)
                .ok()?;
            Some((with_history(source)?, fresh))
        })
        .collect();
    assert!(pairs.len() > 100, "{} sources fold", pairs.len());
    for (index, (old, _)) in pairs.iter().enumerate() {
        for (_, new) in pairs.iter().skip(index).take(3) {
            agree(old, new, &mut tally);
        }
    }
    let [different, same] = tally;
    assert!(same > foldable.len() + pairs.len(), "same {same}");
    assert!(different > same, "different {different}, same {same}");
}

#[test]
fn the_direct_comparison_never_keeps_a_block_holding_a_shared_type_or_value() {
    let paragraph_with_plain_number_child = folded("Kept.\n");
    let XmlOut::Element(paragraph) = blocks_of(&paragraph_with_plain_number_child).remove(0) else {
        panic!("not a paragraph")
    };
    {
        let mut txn = paragraph_with_plain_number_child.doc.transact_mut();
        let branch = yrs::branch::BranchPtr::from(AsRef::<yrs::branch::Branch>::as_ref(&paragraph));
        yrs::ArrayRef::from(branch).push_back(&mut txn, 7);
    }
    let attribute = folded("## Kept.\n");
    let XmlOut::Element(element) = blocks_of(&attribute).remove(0) else {
        panic!("not a heading")
    };
    {
        let mut txn = attribute.doc.transact_mut();
        element.insert_attribute(&mut txn, "level", yrs::ArrayPrelim::from([2]));
    }
    let embed = folded("Kept.\n");
    let text = embed.richdoc_block_text(0).unwrap();
    {
        let mut txn = embed.doc.transact_mut();
        let len = text.len(&txn);
        text.remove_range(&mut txn, 0, len);
        text.insert_embed(&mut txn, 0, yrs::ArrayPrelim::from([1, 2]));
    }
    for doc in [&paragraph_with_plain_number_child, &attribute, &embed] {
        let same_block = blocks_of(doc).remove(0);
        let txn = doc.doc.transact();
        assert!(!json_keeps_block(&txn, &same_block, &txn, &same_block));
        assert!(!same_xml(&txn, &same_block, &txn, &same_block));
    }
}

#[test]
fn a_paragraph_saved_above_an_edited_one_does_not_take_in_a_collaborators_typing() {
    let doc = folded("Apples.\n");
    let peer = Ydoc::wire();
    peer.apply(&doc.encode_full_state()).unwrap();
    let text = peer.richdoc_block_text(0).unwrap();
    {
        let mut txn = peer.doc.transact_mut();
        text.insert(&mut txn, 6, " from the orchard");
    }
    let markdown = "Cherries.\n\nApples in the basket.\n";
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    doc.apply(&peer.encode_full_state()).unwrap();
    let merged = doc.project_richdoc().unwrap();
    assert!(!merged.contains("Cherries from the orchard"), "{merged}");
}

#[test]
fn a_save_that_shifts_paragraphs_does_not_move_a_collaborators_typing() {
    let doc = folded("Apples.\n\nBananas.\n");
    let peer = Ydoc::wire();
    peer.apply(&doc.encode_full_state()).unwrap();
    let text = peer.richdoc_block_text(0).unwrap();
    {
        let mut txn = peer.doc.transact_mut();
        text.insert(&mut txn, 6, " from the orchard");
    }
    let markdown = "Cherries.\n\nApples in the basket.\n";
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    doc.apply(&peer.encode_full_state()).unwrap();
    let merged = doc.project_richdoc().unwrap();
    assert!(!merged.contains("Cherries from the orchard"), "{merged}");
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
