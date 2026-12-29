use yrs::stored_items::{
    first_inexact_item, first_misplaced_item, has_skipped_clocks, item_checks, ItemChecks,
};
use yrs::updates::decoder::Decode;
use yrs::{
    ClientID, Doc, GetString, Map, MapPrelim, OffsetKind, Options, ReadTxn, Text, Transact, Update,
    ID,
};

fn keeping(offset_kind: OffsetKind) -> Doc {
    Doc::with_options(Options {
        skip_gc: true,
        offset_kind,
        ..Options::default()
    })
}

fn apply(doc: &Doc, update: &[u8]) {
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).expect("the update decodes"))
        .expect("the update applies");
}

/// `text` of `client` at clock 0 under the root `t`.
fn typed(client: u8, text: &str) -> Vec<u8> {
    let mut update = vec![1, 1, client, 0, 0x04, 1, 1, b't'];
    update.push(u8::try_from(text.len()).expect("a short text"));
    update.extend_from_slice(text.as_bytes());
    update.push(0);
    update
}

/// An emoji and a letter of client 1 at clock 0, placed before client 2's
/// first item, so they wait until that item arrives.
fn emoji_and_letter_waiting_for_client_two() -> Vec<u8> {
    let mut update = vec![1, 1, 1, 0, 0x44, 2, 0];
    update.push(5);
    update.extend_from_slice("\u{1f600}x".as_bytes());
    update.push(0);
    update
}

#[test]
fn every_item_of_an_edited_document_holds_its_length() {
    for offset_kind in [OffsetKind::Utf16, OffsetKind::Bytes] {
        let doc = keeping(offset_kind);
        let text = doc.get_or_insert_text("t");
        {
            let mut txn = doc.transact_mut();
            text.insert(&mut txn, 0, "h\u{e9}llo \u{1f600} w\u{f6}rld");
        }
        {
            // Deletes the emoji whole, then types another after "hé". Both
            // cut the first item, at offsets counted in the document's unit.
            let mut txn = doc.transact_mut();
            let (emoji_at, emoji_len, after_he) = match offset_kind {
                OffsetKind::Utf16 => (6, 2, 2),
                OffsetKind::Bytes => (7, 4, 3),
            };
            text.remove_range(&mut txn, emoji_at, emoji_len);
            text.insert(&mut txn, after_he, "\u{1f600}");
        }
        let txn = doc.transact();
        assert_eq!(first_inexact_item(&txn), None, "{offset_kind:?}");
        assert!(!has_skipped_clocks(&txn));
    }
}

#[test]
fn an_item_waiting_for_another_holds_its_length() {
    let doc = keeping(OffsetKind::Utf16);
    apply(&doc, &emoji_and_letter_waiting_for_client_two());
    let txn = doc.transact();
    assert_eq!(first_inexact_item(&txn), None);
    assert!(!has_skipped_clocks(&txn));
}

#[test]
fn an_item_cut_inside_a_surrogate_pair_does_not_hold_its_length() {
    let doc = keeping(OffsetKind::Utf16);
    apply(&doc, &emoji_and_letter_waiting_for_client_two());
    // Client 2's item, and a collected block over the emoji's first clock.
    // The waiting text is cut where that block ends, inside the pair.
    let mut update = vec![2, 1, 2, 0, 0x04, 1, 1, b't', 1, b'b'];
    update.extend_from_slice(&[1, 1, 0, 0, 1, 0]);
    apply(&doc, &update);
    let txn = doc.transact();
    assert_eq!(first_inexact_item(&txn), Some(ID::new(ClientID::new(1), 1)));
}

#[test]
fn clocks_stored_past_a_gap_are_reported_until_the_gap_fills() {
    let doc = keeping(OffsetKind::Utf16);
    // Client 1's second letter, placed before client 2's item.
    apply(&doc, &[1, 1, 1, 1, 0x44, 2, 0, 1, b'b', 0]);
    assert!(!has_skipped_clocks(&doc.transact()));
    apply(&doc, &typed(2, "t"));
    assert!(has_skipped_clocks(&doc.transact()));
    assert_eq!(first_inexact_item(&doc.transact()), None);
    apply(&doc, &typed(1, "a"));
    assert!(!has_skipped_clocks(&doc.transact()));
}

/// `len` collected clocks of client 1 from `clock`.
fn collected(clock: u8, len: u8) -> Vec<u8> {
    vec![1, 1, 1, clock, 0, len, 0]
}

/// An update is cut around the clocks the document already has, and what is
/// left on each side of a cut still has to arrive.
#[test]
fn an_update_around_clocks_the_document_has_leaves_no_gap() {
    let doc = keeping(OffsetKind::Utf16);
    for update in [collected(2, 1), collected(5, 1)] {
        apply(&doc, &update);
        assert!(has_skipped_clocks(&doc.transact()));
    }
    apply(&doc, &collected(0, 8));
    let txn = doc.transact();
    assert!(!has_skipped_clocks(&txn));
    assert_eq!(txn.state_vector().get(&ClientID::new(1)), 8);
}

/// Before the fix this read freed memory, which a normal run can miss.
/// AddressSanitizer reports it.
#[test]
fn a_text_whose_end_the_document_has_keeps_its_start() {
    let doc = keeping(OffsetKind::Utf16);
    let text = doc.get_or_insert_text("t");
    apply(&doc, &collected(5, 3));
    apply(&doc, &typed(1, "abcdefgh"));
    let txn = doc.transact();
    assert_eq!(text.get_string(&txn), "abcde");
    assert!(!has_skipped_clocks(&txn));
    assert_eq!(first_inexact_item(&txn), None);
}

/// Like the test above, this needs AddressSanitizer to catch the old fault.
#[test]
fn a_text_whose_middle_the_document_has_keeps_both_sides() {
    let doc = keeping(OffsetKind::Utf16);
    let text = doc.get_or_insert_text("t");
    apply(&doc, &collected(2, 3));
    apply(&doc, &typed(1, "abcdefgh"));
    let txn = doc.transact();
    // The right side's neighbour is collected, so only what is kept is
    // checked, not where it lands.
    let mut kept: Vec<char> = text.get_string(&txn).chars().collect();
    kept.sort_unstable();
    assert_eq!(kept, ['a', 'b', 'f', 'g', 'h']);
    assert!(!has_skipped_clocks(&txn));
    assert_eq!(first_inexact_item(&txn), None);
}

#[test]
fn a_block_without_a_length_is_refused() {
    // Collected clocks, then a Skip, each of length zero.
    assert!(Update::decode_v1(&collected(0, 0)).is_err());
    assert!(Update::decode_v1(&[1, 1, 1, 0, 10, 0, 0]).is_err());
}

#[test]
fn every_item_of_a_document_of_texts_and_keys_sits_with_its_neighbours() {
    let doc = keeping(OffsetKind::Utf16);
    let first = doc.get_or_insert_text("t");
    let second = doc.get_or_insert_text("u");
    let map = doc.get_or_insert_map("m");
    {
        let mut txn = doc.transact_mut();
        first.insert(&mut txn, 0, "hello");
        second.insert(&mut txn, 0, "world");
        map.insert(&mut txn, "k", "one");
        map.insert(&mut txn, "l", "two");
        let nested = map.insert(&mut txn, "n", MapPrelim::default());
        nested.insert(&mut txn, "k", "inner");
    }
    {
        // A key written again, and text typed inside and removed.
        let mut txn = doc.transact_mut();
        map.insert(&mut txn, "k", "three");
        first.insert(&mut txn, 2, "\u{1f600}");
        second.remove_range(&mut txn, 1, 3);
    }
    assert_eq!(first_misplaced_item(&doc.transact()), None);
}

#[test]
fn an_item_placed_between_two_collections_does_not_sit_with_its_neighbours() {
    let doc = keeping(OffsetKind::Utf16);
    // A value under the key `k` of the root `m`, and a letter under `t`.
    let mut keyed_and_letter = vec![2, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
    keyed_and_letter.extend_from_slice(&[1, 10, 0, 0x04, 1, 1, b't', 1, b'a', 0]);
    apply(&doc, &keyed_and_letter);
    assert_eq!(first_misplaced_item(&doc.transact()), None);
    // A letter placed after that letter and before that value.
    apply(&doc, &[1, 1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0]);
    assert!(first_misplaced_item(&doc.transact()).is_some());
}

/// Whether reading only what changed answers as reading every item does.
fn checks(doc: &Doc) -> ItemChecks {
    let txn = doc.transact();
    let checks = item_checks(&txn);
    let every_item = ItemChecks {
        exact: first_inexact_item(&txn).is_none(),
        placed: first_misplaced_item(&txn).is_none(),
    };
    assert_eq!(checks, every_item);
    checks
}

struct Rng(u64);

impl Rng {
    fn below(&mut self, bound: u32) -> u32 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        u32::try_from((self.0 >> 33) % u64::from(bound)).expect("below a u32")
    }

    fn one_in(&mut self, n: u32) -> bool {
        self.below(n) == 0
    }

    fn words(&mut self) -> &'static str {
        ["a", "bc", "\u{1f600}", "x\u{1f600}y", "\u{1f600}\u{1f680}"][self.below(5) as usize]
    }
}

/// One ordinary edit of `doc`, as the update it sends.
fn edit(doc: &Doc, rng: &mut Rng) -> Vec<u8> {
    let text = doc.get_or_insert_text(["t", "u"][rng.below(2) as usize]);
    let map = doc.get_or_insert_map("m");
    let before = doc.transact().state_vector();
    let mut txn = doc.transact_mut();
    // Whole characters only, as an editor does.
    let written = text.get_string(&txn);
    let mut ends = vec![0];
    for c in written.chars() {
        ends.push(ends[ends.len() - 1] + u32::try_from(c.len_utf16()).expect("1 or 2"));
    }
    let from = rng.below(u32::try_from(ends.len()).expect("a short text")) as usize;
    match rng.below(5) {
        0 | 1 => text.insert(&mut txn, ends[from], rng.words()),
        2 => {
            let to = (from + 1 + rng.below(4) as usize).min(ends.len() - 1);
            text.remove_range(&mut txn, ends[from], ends[to] - ends[from]);
        }
        3 => {
            // A move: the text goes and comes back elsewhere.
            let to = (from + 2).min(ends.len() - 1);
            text.remove_range(&mut txn, ends[from], ends[to] - ends[from]);
            text.insert(&mut txn, 0, "moved");
        }
        _ => {
            let key = ["k", "l"][rng.below(2) as usize];
            if rng.one_in(3) {
                let nested = map.insert(&mut txn, key, MapPrelim::default());
                nested.insert(&mut txn, "k", "inner");
            } else {
                map.insert(&mut txn, key, "value");
            }
        }
    }
    drop(txn);
    doc.transact().encode_state_as_update_v1(&before)
}

/// An update no editor sends: blocks of one client with any neighbours and
/// parents, at, before or past the clock `doc` expects, and any deletions.
fn forged(doc: &Doc, rng: &mut Rng) -> Vec<u8> {
    fn var(out: &mut Vec<u8>, mut n: u32) {
        while n > 127 {
            out.push(u8::try_from(n & 127).expect("seven bits") | 128);
            n >>= 7;
        }
        out.push(u8::try_from(n).expect("seven bits"));
    }
    let held = doc.transact().state_vector();
    let clock_of = |client: u32| held.get(&ClientID::new(u64::from(client)));
    let any_id = |rng: &mut Rng, out: &mut Vec<u8>| {
        let client = 1 + rng.below(5);
        var(out, client);
        var(out, rng.below(clock_of(client) + 1));
    };
    let client = 1 + rng.below(5);
    let next = clock_of(client);
    let at = match rng.below(6) {
        0 => rng.below(next + 1),
        1 => next + 1 + rng.below(3),
        _ => next,
    };
    let blocks = 1 + rng.below(3);
    let mut out = vec![1];
    for n in [blocks, client, at] {
        var(&mut out, n);
    }
    for _ in 0..blocks {
        if rng.one_in(6) {
            out.push(0);
            var(&mut out, 1 + rng.below(3));
            continue;
        }
        let neighbours = [0x80, 0x40, 0xC0, 0][rng.below(4) as usize];
        let keyed = neighbours == 0 && rng.one_in(2);
        let content = if rng.one_in(5) { 1 } else { 4 };
        out.push(neighbours | content | if keyed { 0x20 } else { 0 });
        for side in [0x80, 0x40] {
            if neighbours & side != 0 {
                any_id(rng, &mut out);
            }
        }
        if neighbours == 0 {
            out.extend_from_slice(&[1, 1, [b't', b'u', b'm'][rng.below(3) as usize]]);
            if keyed {
                out.extend_from_slice(&[1, b'k']);
            }
        }
        if content == 1 {
            var(&mut out, 1 + rng.below(3));
        } else {
            let words = rng.words();
            var(&mut out, u32::try_from(words.len()).expect("a short text"));
            out.extend_from_slice(words.as_bytes());
        }
    }
    let deletes = rng.below(3);
    var(&mut out, u32::from(deletes > 0));
    if deletes > 0 {
        // Often inside what the update itself brings, to cut it.
        let (client, from) = if rng.one_in(2) {
            (client, at + rng.below(4))
        } else {
            let client = 1 + rng.below(5);
            (client, rng.below(clock_of(client) + 1))
        };
        for n in [client, 1, from, deletes] {
            var(&mut out, n);
        }
    }
    out
}

/// Several people edit at once. What they send arrives late, twice, merged
/// and out of order, between forged updates. After each, the checks that read
/// only what changed must answer as the ones that read every item.
#[test]
fn reading_only_what_changed_finds_what_reading_every_item_finds() {
    let (mut inexact, mut misplaced, mut waited) = (0, 0, 0);
    for seed in 0..3000 {
        let mut rng = Rng(seed);
        let note = keeping(OffsetKind::Utf16);
        let people: Vec<Doc> = (1..=3)
            .map(|client| {
                Doc::with_options(Options {
                    client_id: ClientID::new(client),
                    skip_gc: true,
                    offset_kind: OffsetKind::Utf16,
                    ..Options::default()
                })
            })
            .collect();
        let mut sent: Vec<Vec<u8>> = Vec::new();
        let mut was = checks(&note);
        for _ in 0..40 {
            let writer = &people[rng.below(3) as usize];
            sent.push(edit(writer, &mut rng));
            if rng.one_in(4) {
                let other = &people[rng.below(3) as usize];
                let missing = other.transact().state_vector();
                let update = writer.transact().encode_state_as_update_v1(&missing);
                apply(other, &update);
            }
            let any = |rng: &mut Rng| {
                let count = u32::try_from(sent.len()).expect("a short history");
                sent[rng.below(count) as usize].clone()
            };
            let update = match rng.below(8) {
                0 | 1 => forged(&note, &mut rng),
                2 => yrs::merge_updates_v1([any(&mut rng), any(&mut rng)]).expect("updates merge"),
                3 | 4 => any(&mut rng),
                _ => sent[sent.len() - 1].clone(),
            };
            // yrs may refuse a forged update, or unwind on it. The engine
            // drops the note then.
            let applied = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                note.transact_mut()
                    .apply_update(Update::decode_v1(&update).ok()?)
                    .ok()
            }));
            if !matches!(applied, Ok(Some(()))) {
                break;
            }
            let now = checks(&note);
            inexact += u32::from(was.exact && was.placed && !now.exact);
            misplaced += u32::from(was.exact && was.placed && !now.placed);
            waited += u32::from(note.transact().has_missing_updates());
            was = now;
        }
    }
    // Updates of every kind the engine refuses or holds back were among them.
    println!("inexact {inexact}, misplaced {misplaced}, waited {waited}");
    assert!(inexact > 50 && misplaced > 50 && waited > 50);
}
