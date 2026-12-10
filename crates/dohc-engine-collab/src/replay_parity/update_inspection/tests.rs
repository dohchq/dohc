use yrs::block::{BLOCK_ITEM_STRING_REF_NUMBER, HAS_ORIGIN, HAS_RIGHT_ORIGIN};
use yrs::updates::decoder::Decode;
use yrs::{
    Doc, Map, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, TransactionMut, Update,
    XmlElementPrelim, XmlElementRef, XmlFragment, XmlFragmentRef, XmlTextPrelim, XmlTextRef,
};

use super::super::scan_v2;
use super::*;
use crate::{merge_updates, ContentKind, ROOT_BODY, ROOT_FRONTMATTER, ROOT_PLAINTEXT};

use StructuralHold::*;
use UpdateInspection::{Admissible, Hold};

/// A peer with the durable document's options.
fn peer(client: u64) -> Doc {
    Doc::with_options(Options {
        client_id: ClientID::new(client),
        offset_kind: OffsetKind::Utf16,
        skip_gc: true,
        ..Options::default()
    })
}

/// Edit `doc` in one transaction and return the update `Ydoc::with_delta`
/// journals for it: everything after the prior state vector, with the whole
/// store's delete set.
fn delta(doc: &Doc, edit: impl FnOnce(&mut TransactionMut)) -> Vec<u8> {
    let before = doc.transact().state_vector();
    edit(&mut doc.transact_mut());
    doc.transact().encode_state_as_update_v1(&before)
}

fn head(doc: &Doc) -> Ydoc {
    let head = Ydoc::wire();
    head.apply(&full_state(doc)).unwrap();
    head
}

fn full_state(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn apply(doc: &Doc, update: &[u8]) {
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).unwrap())
        .unwrap();
}

fn append(
    body: &XmlFragmentRef,
    txn: &mut TransactionMut,
    text: &str,
) -> (XmlElementRef, XmlTextRef) {
    let index = body.len(txn);
    let element = body.insert(txn, index, XmlElementPrelim::empty("paragraph"));
    let text = element.insert(txn, 0, XmlTextPrelim::new(text));
    (element, text)
}

fn with_paragraph(client: u64, text: &str) -> (Doc, XmlElementRef, XmlTextRef) {
    let doc = peer(client);
    let body = doc.get_or_insert_xml_fragment(ROOT_BODY);
    let (element, text) = append(&body, &mut doc.transact_mut(), text);
    (doc, element, text)
}

fn append_update(doc: &Doc, text: &str) -> Vec<u8> {
    let body = doc.get_or_insert_xml_fragment(ROOT_BODY);
    delta(doc, |txn| {
        append(&body, txn, text);
    })
}

fn has_deletions(update: &[u8]) -> bool {
    !scan_v2(update).unwrap().deleted_ranges.is_empty()
}

fn has_skip(update: &[u8]) -> bool {
    scan_v2(update)
        .unwrap()
        .blocks
        .values()
        .flatten()
        .any(|block| block.kind == BlockKind::Skip)
}

fn first_text(doc: &Doc) -> XmlTextRef {
    let body = doc.get_or_insert_xml_fragment(ROOT_BODY);
    let txn = doc.transact();
    let element = body.get(&txn, 0).unwrap().into_xml_element().unwrap();
    element.get(&txn, 0).unwrap().into_xml_text().unwrap()
}

/// A hand-encoded v1 update of client `sections`, with no deletions.
fn wire(sections: &[Vec<u8>]) -> Vec<u8> {
    let mut update = vec![sections.len() as u8];
    update.extend(sections.concat());
    update.push(0);
    update
}

/// A client section of `blocks`, the first at `clock`.
fn section(client: u8, clock: u8, blocks: &[Vec<u8>]) -> Vec<u8> {
    let mut section = vec![blocks.len() as u8, client, clock];
    section.extend(blocks.concat());
    section
}

/// A short v1 string: its length, then its bytes.
fn wire_string(text: &str) -> Vec<u8> {
    let mut bytes = vec![text.len() as u8];
    bytes.extend_from_slice(text.as_bytes());
    bytes
}

/// A string block after `left`, and before `right` if given.
fn string_between(left: (u8, u8), right: Option<(u8, u8)>, text: &str) -> Vec<u8> {
    let mut block = vec![HAS_ORIGIN | BLOCK_ITEM_STRING_REF_NUMBER, left.0, left.1];
    if let Some((client, clock)) = right {
        block[0] |= HAS_RIGHT_ORIGIN;
        block.extend([client, clock]);
    }
    block.extend(wire_string(text));
    block
}

fn note_and_title() -> Ydoc {
    let (note, title) = (peer(1), peer(2));
    let text = note.get_or_insert_text(ROOT_PLAINTEXT);
    text.insert(&mut note.transact_mut(), 0, "a");
    let frontmatter = title.get_or_insert_map(ROOT_FRONTMATTER);
    frontmatter.insert(&mut title.transact_mut(), "title", "Draft");
    let head = head(&note);
    head.apply(&full_state(&title)).unwrap();
    head
}

/// The production desktop fold over canonical Markdown with no metadata writes
/// deletes text the head holds; the delete set alone holds it.
#[test]
fn a_desktop_fold_holds_on_its_deletions_alone() {
    let markdown = "First paragraph.\n\nSecond paragraph.\n";
    let doc = Ydoc::wire();
    doc.rewrite_content_to_markdown(ContentKind::Richdoc, markdown)
        .unwrap();
    assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, markdown);
    let head = Ydoc::wire();
    head.apply(&doc.encode_full_state()).unwrap();
    let fold = doc
        .rewrite_content_to_markdown_for_fold(
            ContentKind::Richdoc,
            "First paragraph.\n\nSecond line, edited.",
        )
        .unwrap();
    assert_eq!(inspect_update(&head, &fold), Hold(LiveDeletion));
}

#[test]
fn a_safe_append_after_historical_deletions_is_admissible() {
    let (doc, _, _) = with_paragraph(1, "Kept");
    let body = doc.get_or_insert_xml_fragment(ROOT_BODY);
    append(&body, &mut doc.transact_mut(), "Gone");
    body.remove_range(&mut doc.transact_mut(), 1, 1);
    let head = head(&doc);
    let append_with_old_deletions = append_update(&doc, "Typed after");
    assert!(has_deletions(&append_with_old_deletions));
    assert_eq!(
        inspect_update(&head, &append_with_old_deletions),
        Admissible
    );
    head.apply(&append_with_old_deletions).unwrap();
    assert_eq!(
        inspect_update(&head, &append_with_old_deletions),
        Admissible,
        "redelivery"
    );
}

/// A skipped range is absent from both sides, so deleting it is unproven
/// even though the same peer created it.
#[test]
fn a_skip_cannot_prove_its_deletion_fresh() {
    let (doc, _, _) = with_paragraph(1, "Kept");
    let body = doc.get_or_insert_xml_fragment(ROOT_BODY);
    let head = head(&doc);
    let first = append_update(&doc, "A");
    append_update(&doc, "B");
    let removal = delta(&doc, |txn| {
        body.remove_range(txn, 2, 1);
        let element = body.insert(txn, 0, XmlElementPrelim::empty("paragraph"));
        element.insert(txn, 0, XmlTextPrelim::new("C"));
    });
    let update = merge_updates(&[first, removal]).unwrap();
    assert!(has_skip(&update));
    assert_eq!(inspect_update(&head, &update), Hold(UnprovenDeletion));
}

#[test]
fn a_map_keyed_overwrite_of_an_existing_value_holds() {
    let doc = peer(1);
    let frontmatter = doc.get_or_insert_map(ROOT_FRONTMATTER);
    frontmatter.insert(&mut doc.transact_mut(), "title", "Draft");
    let head = head(&doc);
    let update = delta(&doc, |txn| {
        frontmatter.insert(txn, "title", "Final");
    });
    assert_eq!(inspect_update(&head, &update), Hold(LiveDeletion));
}

fn unrelated_note() -> Vec<u8> {
    let doc = peer(3);
    let note = doc.get_or_insert_text(ROOT_PLAINTEXT);
    delta(&doc, |txn| note.insert(txn, 0, "note"))
}

#[test]
fn a_head_with_pending_updates_holds() {
    let (doc, _, _) = with_paragraph(1, "Kept");
    let head = head(&doc);
    assert_eq!(inspect_update(&head, &unrelated_note()), Admissible);
    append_update(&doc, "Missing");
    head.apply(&append_update(&doc, "Parked")).unwrap();
    assert!(head.pending_update_v1().is_some());
    assert_eq!(inspect_update(&head, &unrelated_note()), Hold(PendingState));
}

/// Client 3 types "x" after the note's "a" and before the title.
/// yrs takes the parent from the left and the key from the right, so the
/// string would replace the "a".
#[test]
fn a_right_origin_in_another_parent_holds() {
    let head = note_and_title();
    let update = [1, 1, 3, 0, 196, 1, 0, 2, 0, 1, 120, 0];
    assert_eq!(
        update.to_vec(),
        wire(&[section(3, 0, &[string_between((1, 0), Some((2, 0)), "x")])])
    );
    assert_eq!(inspect_update(&head, &update), Hold(Unclassifiable));
    let typed = wire(&[section(3, 0, &[string_between((1, 0), None, "x")])]);
    assert_eq!(inspect_update(&head, &typed), Admissible);
}

#[test]
fn an_honest_concurrent_update_from_two_peers_is_admissible() {
    let (doc, _, _) = with_paragraph(1, "Kept");
    let head = head(&doc);
    let updates: Vec<Vec<u8>> = [(2, "X", "Two"), (3, "Y", "Three")]
        .into_iter()
        .map(|(client, typed, appended)| {
            let other = peer(client);
            apply(&other, &full_state(&doc));
            let text = first_text(&other);
            let body = other.get_or_insert_xml_fragment(ROOT_BODY);
            delta(&other, |txn| {
                text.insert(txn, 2, typed);
                append(&body, txn, appended);
            })
        })
        .collect();
    let update = merge_updates(&updates).unwrap();
    assert_eq!(scan_v2(&update).unwrap().blocks.len(), 2);
    assert_eq!(inspect_update(&head, &update), Admissible);
    head.apply(&update).unwrap();
    assert_eq!(inspect_update(&head, &update), Admissible, "redelivery");
}
