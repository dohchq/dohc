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

/// How much a note has grown: every insert it ever held, deleted ones too.
fn clock(doc: &Ydoc) -> u64 {
    let txn = doc.doc.transact();
    txn.state_vector()
        .iter()
        .map(|(_, clock)| u64::from(*clock))
        .sum()
}

#[test]
fn a_hundred_block_note_saved_often_grows_by_what_changed() {
    let doc = folded(&note(100, ""));
    let fresh = clock(&doc);
    for save in 1..=20 {
        let markdown = note(100, &format!(" Save {save}."));
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &markdown)
            .expect(&markdown);
    }
    let grown = clock(&doc) - fresh;
    // Replacing the whole body would grow the note by all of it on every save.
    assert!(grown < fresh / 5, "fresh {fresh}, 20 saves added {grown}");
}

#[test]
fn a_block_holding_an_embedded_type_is_replaced() {
    let doc = folded("Placeholder.\n\nKept.\n");
    let text = doc.richdoc_block_text(0).unwrap();
    {
        let mut txn = doc.doc.transact_mut();
        let len = text.len(&txn);
        text.remove_range(&mut txn, 0, len);
        text.insert_embed(&mut txn, 0, yrs::ArrayPrelim::from([1, 2]));
    }
    // The block's structure spells the embed by its debug name, so a file
    // holding that name as text must still replace the block.
    let spelled = {
        let txn = doc.doc.transact();
        let delta = diffs_json(&txn, text.diff(&txn, YChange::identity));
        delta[0]["insert"].as_str().unwrap().to_owned()
    };
    let markdown = format!("{spelled}\n\nKept.\n");
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &markdown)
        .expect(&markdown);
    // The projection spells a kept embed the same way, so check the block
    // now holds the file's text rather than the embed.
    let text = doc.richdoc_block_text(0).unwrap();
    let txn = doc.doc.transact();
    let chunks = text.diff(&txn, YChange::identity);
    assert!(
        chunks
            .iter()
            .all(|chunk| matches!(chunk.insert, Out::Any(Any::String(_)))),
        "{chunks:?}"
    );
}

#[test]
fn a_body_holding_a_value_that_is_not_xml_is_replaced_whole() {
    // yrs's XML API can't hold a plain value in a body, so another type
    // writes one under the same root name.
    let source = yrs::Doc::new();
    let body = source.get_or_insert_array(ROOT_BODY);
    {
        let mut txn = source.transact_mut();
        let paragraph = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new("Kept."));
        body.push_back(&mut txn, 7);
    }
    let update = source
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let doc = Ydoc::wire();
    doc.doc
        .transact_mut()
        .apply_update(Update::decode_v1(&update).unwrap())
        .unwrap();
    assert_eq!(
        doc.doc
            .get_or_insert_xml_fragment(ROOT_BODY)
            .len(&doc.doc.transact()),
        2
    );
    let markdown = "Changed.\n\nKept.\n";
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    assert_eq!(body_json(&doc), body_json(&folded(markdown)));
}

#[test]
fn a_block_added_in_the_middle_costs_only_that_block() {
    let before = note(500, "");
    let after = note(500, "\n\nA new paragraph in the middle.");
    let update = fold_over(&before, &after);
    assert!(update.len() < 200, "{}", update.len());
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
fn an_outside_save_keeps_lines_that_differ_only_by_an_empty_text_piece() {
    // An editor can leave an empty piece beside a line's text; the file
    // holds the same lines without them.
    let doc = Ydoc::wire();
    let body = doc.doc.get_or_insert_xml_fragment(ROOT_BODY);
    {
        let mut txn = doc.doc.transact_mut();
        let first = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        first.push_back(&mut txn, XmlTextPrelim::new("One."));
        first.push_back(&mut txn, XmlTextPrelim::new(""));
        let second = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        second.push_back(&mut txn, XmlTextPrelim::new(""));
        second.push_back(&mut txn, XmlTextPrelim::new("Two."));
        let last = body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        last.push_back(&mut txn, XmlTextPrelim::new("Three."));
    }
    let lines = || -> Vec<yrs::XmlElementRef> {
        let txn = doc.doc.transact();
        body.children(&txn)
            .map(|line| match line {
                XmlOut::Element(line) => line,
                other => panic!("{other:?}"),
            })
            .collect()
    };
    let before = lines();
    let markdown = doc.project_richdoc().unwrap();
    // The file reads back as the same three lines without their empty
    // pieces, so the save changes none.
    assert_eq!(
        body_json(&folded(&markdown))["children"]
            .as_array()
            .unwrap()
            .len(),
        3,
        "{markdown:?}"
    );
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &markdown)
        .unwrap();
    assert_eq!(lines(), before, "{markdown:?}");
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

fn judged(markdown: &str, old: impl Fn(&Ydoc), new: impl Fn(&Ydoc)) -> (bool, bool) {
    let (old_doc, new_doc) = (folded(markdown), folded(markdown));
    old(&old_doc);
    new(&new_doc);
    let (old_block, new_block) = (blocks_of(&old_doc).remove(0), blocks_of(&new_doc).remove(0));
    let (old_txn, new_txn) = (old_doc.doc.transact(), new_doc.doc.transact());
    (
        json_keeps_block(&old_txn, &old_block, &new_txn, &new_block),
        same_xml(&old_txn, &old_block, &new_txn, &new_block),
    )
}

fn set_attribute(doc: &Ydoc, key: &str, value: Any) {
    let XmlOut::Element(element) = blocks_of(doc).remove(0) else {
        panic!("not an element")
    };
    element.insert_attribute(&mut doc.doc.transact_mut(), key, value);
}

fn rewrite_text(doc: &Ydoc, write: impl Fn(&yrs::XmlTextRef, &mut yrs::TransactionMut)) {
    let text = doc.richdoc_block_text(0).unwrap();
    let mut txn = doc.doc.transact_mut();
    let len = text.len(&txn);
    text.remove_range(&mut txn, 0, len);
    write(&text, &mut txn);
}

fn bold() -> yrs::types::Attrs {
    yrs::types::Attrs::from([("bold".into(), Any::Bool(true))])
}

#[test]
fn where_the_comparisons_could_disagree_the_direct_one_keeps_nothing_json_would_not() {
    let unchanged = |_: &Ydoc| {};
    let attribute =
        |key: &'static str, value: Any| move |doc: &Ydoc| set_attribute(doc, key, value.clone());
    // 1 against 1.0: JSON spells both 1, the direct comparison calls it changed.
    assert_eq!(
        judged(
            "# Kept.\n",
            attribute("level", Any::BigInt(1)),
            attribute("level", Any::Number(1.0))
        ),
        (true, false)
    );
    assert_eq!(
        judged("# Kept.\n", attribute("extra", Any::Null), unchanged),
        (false, false)
    );
    // The two kinds of nothing: JSON spells both null, the direct comparison calls it changed.
    assert_eq!(
        judged(
            "# Kept.\n",
            attribute("extra", Any::Null),
            attribute("extra", Any::Undefined)
        ),
        (true, false)
    );
    // Attributes are a map, so the order they were set in is not part of the
    // block, and both keep it.
    let first_a = |doc: &Ydoc| {
        set_attribute(doc, "a", Any::Number(1.0));
        set_attribute(doc, "b", Any::Number(2.0));
    };
    let first_b = |doc: &Ydoc| {
        set_attribute(doc, "b", Any::Number(2.0));
        set_attribute(doc, "a", Any::Number(1.0));
    };
    assert_eq!(judged("# Kept.\n", first_a, first_b), (true, true));
    // Text written in two pieces reads as one run, so both keep it.
    let split = |doc: &Ydoc| {
        rewrite_text(doc, |text, txn| {
            text.insert(txn, 0, "Ke");
            text.insert(txn, 2, "pt.");
        })
    };
    assert_eq!(judged("Kept.\n", split, unchanged), (true, true));
    // A bold run written in two pieces against one written whole: whatever
    // the runs come out as, the two comparisons decide alike.
    let split_bold = |doc: &Ydoc| {
        rewrite_text(doc, |text, txn| {
            text.insert_with_attributes(txn, 0, "Ke", bold());
            text.insert_with_attributes(txn, 2, "pt.", bold());
        })
    };
    let whole_bold = |doc: &Ydoc| {
        rewrite_text(doc, |text, txn| {
            text.insert_with_attributes(txn, 0, "Kept.", bold())
        })
    };
    let (json, direct) = judged("Kept.\n", split_bold, whole_bold);
    assert_eq!(direct, json);
    assert_eq!(judged("Kept.\n", whole_bold, unchanged), (false, false));
    let embed = |doc: &Ydoc| {
        rewrite_text(doc, |text, txn| {
            text.insert_embed(txn, 0, Any::Number(7.0));
        })
    };
    let digits = |doc: &Ydoc| rewrite_text(doc, |text, txn| text.insert(txn, 0, "7"));
    assert_eq!(judged("Kept.\n", embed, digits), (false, false));
}

fn fold_work(doc: &Ydoc, markdown: &str) -> FoldWork {
    FOLD_WORK.with(|work| work.set(FoldWork::default()));
    doc.rewrite_content_to_markdown_checked::<true>(
        ContentKind::Richdoc,
        markdown,
        MarkdownReading::Projection,
        FileFold::Strict,
    )
    .expect(markdown);
    FOLD_WORK.with(|work| work.get())
}

fn nodes(doc: &Ydoc) -> usize {
    fn count<T: ReadTxn>(txn: &T, node: &XmlOut) -> usize {
        match node {
            XmlOut::Element(element) => {
                1 + element
                    .children(txn)
                    .map(|child| count(txn, &child))
                    .sum::<usize>()
            }
            _ => 1,
        }
    }
    let blocks = blocks_of(doc);
    let txn = doc.doc.transact();
    blocks.iter().map(|block| count(&txn, block)).sum()
}

/// Limits on the work an outside save's fold does to find what it keeps.
/// They are counts, so load can't fail them; lower one when the fold does
/// less, and never raise one.
#[test]
fn finding_what_an_outside_save_keeps_reads_each_block_once_and_serializes_nothing() {
    let mut every_block_changed = Vec::new();
    for blocks in [100, 2000] {
        // One line changed in the middle: each block is built and compared
        // once, from one end or the other, and the changed heading (two
        // nodes) from both.
        let doc = folded(&note(blocks, ""));
        let body = nodes(&doc);
        let work = fold_work(&doc, &note(blocks, " Edited."));
        assert!(work.built <= blocks + 1, "{blocks} blocks: {work:?}");
        assert!(
            work.compared <= body + 2,
            "{blocks} blocks, {body} nodes: {work:?}"
        );
        assert_eq!(work.serialized, 0, "{blocks} blocks: {work:?}");
        // Every block changed: the fold stops at the first block from each
        // end, however long the note is.
        let doc = folded(&note(blocks, ""));
        let changed = note(blocks, "")
            .replace("Paragraph", "Line")
            .replace("Section", "Part")
            .replace("item", "entry");
        let work = fold_work(&doc, &changed);
        assert!(
            work.built <= 2 && work.compared <= 4 && work.serialized == 0,
            "{blocks} blocks: {work:?}"
        );
        every_block_changed.push(work);
    }
    assert_eq!(every_block_changed[0], every_block_changed[1]);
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

fn lines_of(doc: &Ydoc) -> Vec<yrs::XmlElementRef> {
    blocks_of(doc)
        .into_iter()
        .map(|line| match line {
            XmlOut::Element(line) => line,
            other => panic!("{other:?}"),
        })
        .collect()
}

fn edited_in_place(before: &str, after: &str) {
    let doc = folded(before);
    let base = Ydoc::wire();
    base.apply(&doc.encode_full_state()).unwrap();
    let lines = lines_of(&doc);
    let update = doc
        .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, after)
        .expect(after);
    crate::validate_replay_parity(&base, &update)
        .unwrap_or_else(|error| panic!("{before:?} -> {after:?}: {error}"));
    assert_eq!(doc.project_richdoc().unwrap(), after, "{before:?}");
    assert_eq!(
        body_json(&doc),
        body_json(&folded(after)),
        "{before:?} -> {after:?}"
    );
    assert_eq!(lines_of(&doc), lines, "{before:?} -> {after:?}");
}

#[test]
fn a_paragraph_saved_from_outside_line_by_line_grows_by_its_lines() {
    let doc = folded("# Long history\n\nTyped by the owner.\n");
    let mut file = "# Long history\n\nTyped by the owner.\n".to_owned();
    for save in 1..=300 {
        file.push_str(&format!("Line {save} saved on its own.\n"));
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &file)
            .expect(&file);
        if save % 100 == 0 {
            let state = doc.encode_full_state().len();
            assert!(
                state < 2 * file.len() + 4096,
                "{save} saves: {state} bytes of state for a {}-byte file",
                file.len()
            );
        }
    }
    assert_eq!(doc.project_richdoc().unwrap(), file);
}

#[test]
fn an_outside_edit_beside_an_emoji_passes_replay_parity_and_reads_back_exactly() {
    for (before, after) in [
        ("😀 middle 😀\n", "😁 middle 😁\n"),
        ("😀 middle 😀\n", "😀😀 middle 😀😀\n"),
        ("😀 middle 😀\n", "middle 😀 more\n"),
        ("a😀b\n", "a😁b\n"),
        ("😀\n", "😁\n"),
        ("x😀\n", "x\n"),
        ("**😀 bold** 😀\n", "**😁 bold** 😁\n"),
    ] {
        edited_in_place(before, after);
    }
}

#[test]
fn an_outside_edit_inside_a_line_keeps_the_marks_around_it() {
    for (before, after) in [
        (
            "Plain **bold** and *italic* end.\n",
            "Plain **bolder** and *italic* end.\n",
        ),
        ("**Bold**\n", "**Bolder** still\n"),
        (
            "Start [link](https://a.example) end.\n",
            "Start [link](https://a.example) end. More.\n",
        ),
        ("`code` and text\n", "`code` and more text\n"),
        ("~~gone~~ kept\n", "~~gone~~ kept, more\n"),
        ("Line one  \nline two\n", "Line one  \nline two and three\n"),
        ("# Title\n", "# Title two\n"),
    ] {
        edited_in_place(before, after);
    }
    for (before, after) in [
        ("- one\n- two\n", "- one\n- two more\n"),
        ("> Quoted.\n", "> Quoted, still.\n"),
        ("**Bold** text\n", "Bold text\n"),
        ("Bold text\n", "**Bold** text\n"),
        ("- one\n", "- one\n- two\n"),
        ("Text\n", "# Text\n"),
        ("![a](a.png) text\n", "text ![a](a.png)\n"),
    ] {
        fold_over(before, after);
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
fn a_quote_whose_second_line_changes_kind_is_replaced_without_editing_its_first() {
    let added = "and more ".repeat(100);
    let before = "> The first line of the quote.\n>\n> Second.\n";
    let after = format!("> The first line of the quote, {added}\n>\n> # Second.\n");
    let doc = folded(before);
    let start = clock(&doc);
    fold_over(before, &after);
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &after)
        .expect(&after);
    let grown = clock(&doc) - start;
    assert!(grown < added.len() as u64 + 200, "grew {grown}");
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

#[test]
fn a_save_that_shifts_paragraphs_in_a_quote_does_not_move_a_collaborators_typing() {
    let doc = folded("> Apples.\n>\n> Bananas.\n");
    let peer = Ydoc::wire();
    peer.apply(&doc.encode_full_state()).unwrap();
    let text = {
        let body = peer.doc.get_or_insert_xml_fragment(ROOT_BODY);
        let txn = peer.doc.transact();
        let Some(XmlOut::Element(quote)) = body.get(&txn, 0) else {
            panic!("no quote");
        };
        let Some(XmlOut::Element(apples)) = quote.get(&txn, 0) else {
            panic!("no paragraph");
        };
        let Some(XmlOut::Text(text)) = apples.get(&txn, 0) else {
            panic!("no text");
        };
        text
    };
    {
        let mut txn = peer.doc.transact_mut();
        text.insert(&mut txn, 6, " from the orchard");
    }
    let markdown = "> Cherries.\n>\n> Apples in the basket.\n";
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    doc.apply(&peer.encode_full_state()).unwrap();
    let merged = doc.project_richdoc().unwrap();
    assert!(!merged.contains("Cherries from the orchard"), "{merged}");
}

#[test]
fn a_line_holding_a_string_embed_is_replaced_rather_than_edited() {
    let doc = folded("Placeholder.\n\nKept.\n");
    let text = doc.richdoc_block_text(0).unwrap();
    {
        let mut txn = doc.doc.transact_mut();
        let len = text.len(&txn);
        text.remove_range(&mut txn, 0, len);
        text.insert_embed(&mut txn, 0, Any::from("hello"));
    }
    let markdown = "X\n\nKept.\n";
    doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .expect(markdown);
    assert_eq!(body_json(&doc), body_json(&folded(markdown)));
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
        let run = || {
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
        };
        if two {
            reading_body_sequence_here(run);
        } else {
            run();
        }
    }
    let base = Ydoc::wire();
    fold(&base, ContentKind::Plaintext, "one\ntwo\n");
    taken_in_twice(&base, ContentKind::Plaintext, "one\nthree\n", None);
}

#[test]
fn two_computers_write_a_save_the_note_reads_differently_or_only_its_frontmatter_once() {
    let base = folded("Before.\n");
    let starred = taken_in_twice(&base, ContentKind::Richdoc, "* * *\n\nfollowing\n", None);
    let underscored = taken_in_twice(&base, ContentKind::Richdoc, "_ _ _\n\nfollowing\n", None);
    assert_ne!(writers(&starred), writers(&underscored));
    let settled = "---\nstatus: open\n---\n- parent\n  - child\n";
    let base = Ydoc::wire();
    base.rewrite_content_to_markdown(ContentKind::Richdoc, settled)
        .unwrap();
    let saved = settled.replace("open", "done");
    assert!(matches!(
        elsewhere(&base).fold_outside_save_derived(ContentKind::Richdoc, &saved, None),
        Err(CollabError::MarkdownNotRepresentable)
    ));
    taken_in_twice(&base, ContentKind::Richdoc, &saved, Some(settled));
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

#[test]
fn two_notes_that_differ_only_in_what_they_deleted_get_different_writers() {
    let base = folded(&note(20, ""));
    let deleted = |at: u32| {
        let typist = Ydoc::with_client_id(77);
        typist.apply(&base.encode_full_state()).unwrap();
        let text = typist.richdoc_block_text(1).unwrap();
        {
            let mut txn = typist.doc.transact_mut();
            text.insert(&mut txn, 0, "aa");
        }
        text.remove_range(&mut typist.doc.transact_mut(), at, 1);
        elsewhere(&typist)
    };
    let (first, second) = (deleted(0), deleted(1));
    assert_eq!(first.encode_state_vector(), second.encode_state_vector());
    assert_ne!(first.encode_delete_set(), second.encode_delete_set());
    let saved =
        first
            .project_richdoc()
            .unwrap()
            .replacen("Paragraph 12 says", "Paragraph 12 now says", 1);
    assert_eq!(
        second.project_richdoc().unwrap(),
        first.project_richdoc().unwrap()
    );
    assert_ne!(
        writers(&fold(&first, ContentKind::Richdoc, &saved)),
        writers(&fold(&second, ContentKind::Richdoc, &saved))
    );
}

#[test]
fn a_note_waiting_on_an_update_or_holding_the_placeholder_writes_a_save_under_its_own_client() {
    let base = folded(&note(20, ""));
    let saved = note(20, " Edited.");
    let typist = elsewhere(&base);
    typist.richdoc_append_paragraph("First.");
    let second = typist.richdoc_append_paragraph("Second.");
    let waiting = elsewhere(&base);
    waiting.apply(&second).unwrap();
    assert!(waiting.has_pending_dependencies());
    let placeholder = Ydoc::with_client_id(FOLD_PLACEHOLDER_CLIENT);
    placeholder.apply(&base.encode_full_state()).unwrap();
    let holding = elsewhere(&base);
    holding
        .apply(&placeholder.richdoc_append_paragraph("Typed under the placeholder."))
        .unwrap();
    for doc in [waiting, holding] {
        let own = vec![doc.doc.client_id().get()];
        assert_eq!(writers(&fold(&doc, ContentKind::Richdoc, &saved)), own);
    }
}
