//! Folds a new tree onto a note stored as one sequence (format 2), keeping
//! every item the two share at either end and around each changed line. The
//! rules are section 4 of `docs/engineering/note-body-sequence.md`, and
//! `packages/ydoc-projection/src/fixtures/body-sequence-folds.json` pins what
//! each fold reads as.

use super::body_sequence::{
    self, Line, Slot, Stored, Trace, BOUNDARY, CONTAINERS, LEAVES, PARAGRAPH,
};
use super::body_sequence_writer::{self, NewBody, Piece};
use super::*;
use std::ops::Range;
use yrs::types::text::TextItem;
use yrs::types::{Attrs, Delta};

const FRESH_ID_LETTERS: usize = 12;

/// A save with more changes than this is written as one range.
const MOST_CHANGES: usize = 1_000;
/// Letters in one block can be one string, and each change in it copies what
/// follows. A block with more changes times letters is written as one range.
const MOST_BLOCK_WORK: usize = 100_000_000;

enum Wanted {
    Unit(u16, usize),
    Inline(usize),
    Line(usize),
}

struct WantedLine {
    tag: &'static str,
    attributes: Stored,
    frames: Vec<usize>,
}

struct WantedFrame {
    kind: &'static str,
    records: Vec<(String, Any)>,
}

#[derive(Default)]
struct Target {
    slots: Vec<Wanted>,
    marks: Vec<Attrs>,
    hidden: Vec<bool>,
    inline: Vec<(&'static str, Stored)>,
    lines: Vec<WantedLine>,
    frames: Vec<WantedFrame>,
}

impl Target {
    fn of(body: NewBody) -> Option<Target> {
        let mut target = Target::default();
        let mut numbers = HashMap::new();
        for (key, value) in body.records {
            match key.split_once('.') {
                Some((_, name)) => {
                    let frame = target.frames.last_mut()?;
                    frame.records.push((name.to_owned(), value));
                }
                None => {
                    let Any::String(kind) = &value else {
                        return None;
                    };
                    let kind = body_sequence::known(&CONTAINERS, kind)?;
                    numbers.insert(key, target.frames.len());
                    let records = Vec::new();
                    target.frames.push(WantedFrame { kind, records });
                }
            }
        }
        let mut code = false;
        for piece in body.pieces {
            let Delta::Inserted(piece, marks) = piece else {
                return None;
            };
            match piece {
                Piece::Letters(text) => {
                    let mut marks = marks.map_or_else(Attrs::new, |marks| *marks);
                    if marks.contains_key("code") {
                        marks.retain(|name, _| &**name == "code");
                    }
                    target.marks.push(marks);
                    target.hidden.push(code);
                    let marks = target.marks.len() - 1;
                    let units = text.encode_utf16().map(|unit| Wanted::Unit(unit, marks));
                    target.slots.extend(units);
                }
                Piece::Element {
                    tag: BOUNDARY,
                    attributes,
                } => {
                    let Some(Any::Array(ids)) = attributes.get("path") else {
                        return None;
                    };
                    let frame = |id: &Any| match id {
                        Any::String(id) => numbers.get(&**id).copied(),
                        _ => None,
                    };
                    let frames = ids.iter().map(frame).collect::<Option<Vec<_>>>()?;
                    let Some(Any::String(tag)) = attributes.get("type") else {
                        return None;
                    };
                    let tag = body_sequence::known(&LEAVES, tag)?;
                    code = tag == "codeBlock";
                    target.slots.push(Wanted::Line(target.lines.len()));
                    target.lines.push(WantedLine {
                        tag,
                        attributes,
                        frames,
                    });
                }
                Piece::Element { tag, attributes } => {
                    target.slots.push(Wanted::Inline(target.inline.len()));
                    target.inline.push((tag, attributes));
                }
            }
        }
        Some(target)
    }
}

fn same(before: &Trace, target: &Target, at: usize, wanted: usize) -> bool {
    match (&before.slots[at], &target.slots[wanted]) {
        (Slot::Unit(unit, _), Wanted::Unit(other, _)) => unit == other,
        (Slot::Inline(item), Wanted::Inline(other)) => {
            before.inline[*item] == target.inline[*other]
        }
        (Slot::Line(_), Wanted::Line(_)) => true,
        _ => false,
    }
}

fn lettered(tag: &str) -> bool {
    matches!(tag, PARAGRAPH | "heading" | "codeBlock")
}

/// `same`, but a block that holds no letters, such as an equation, is one only
/// with its own settings.
fn alike(before: &Trace, target: &Target, at: usize, wanted: usize) -> bool {
    let (Slot::Line(had), Wanted::Line(given)) = (&before.slots[at], &target.slots[wanted]) else {
        return same(before, target, at, wanted);
    };
    let (had, given) = (&before.lines[*had], &target.lines[*given]);
    let mut settings = given.attributes.iter();
    (lettered(had.tag) && lettered(given.tag))
        || had.tag == given.tag
            && settings.all(|(name, value)| {
                matches!(*name, "type" | "path") || had.attributes.get(name) == Some(value)
            })
}

type Same = fn(&Trace, &Target, usize, usize) -> bool;

/// Where the note's slots end for a fold: before the empty line a live editor
/// keeps below the last one, which no file shows.
fn end_of(before: &Trace, target: &Target) -> usize {
    let have = before.slots.len();
    let shown = match target.slots.last() {
        Some(Wanted::Line(line)) => !lettered(target.lines[*line].tag),
        last => last.is_some(),
    };
    match before.lines.last() {
        Some(line)
            if shown
                && before.lines.len() > 1
                && line.slot + 1 == have
                && line.tag == PARAGRAPH
                && line.frames.is_empty()
                && line.boundary.is_some() =>
        {
            have - 1
        }
        _ => have,
    }
}

fn unit_in(slot: &Slot, surrogates: Range<u16>) -> bool {
    matches!(slot, Slot::Unit(unit, _) if surrogates.contains(unit))
}

/// What a fold writes, worked out before anything is written.
pub(super) struct Fold {
    records: Vec<(String, Any)>,
    attributes: Vec<(yrs::XmlElementRef, &'static str, Any)>,
    formats: Vec<Delta<Piece>>,
    given: Vec<(u32, Stored)>,
    middle: Vec<Delta<Piece>>,
    placed: Vec<Delta<Piece>>,
}

/// The slots a change replaces, and the slots it writes for them.
#[derive(Clone)]
struct Change {
    had: Range<usize>,
    given: Range<usize>,
}

/// `change` without what both of its sides start and end with.
fn trimmed(before: &Trace, target: &Target, change: Change, same: Same) -> Change {
    let Change { had, given } = change;
    let shorter = had.len().min(given.len());
    let mut start = 0;
    while start < shorter && same(before, target, had.start + start, given.start + start) {
        start += 1;
    }
    start -=
        usize::from(start > 0 && unit_in(&before.slots[had.start + start - 1], 0xD800..0xDC00));
    let mut end = 0;
    while end < shorter - start && same(before, target, had.end - 1 - end, given.end - 1 - end) {
        end += 1;
    }
    end -= usize::from(end > 0 && unit_in(&before.slots[had.end - end], 0xDC00..0xE000));
    let at = |start: usize, end: usize| Change {
        had: had.start + start..had.end - end,
        given: given.start + start..given.end - end,
    };
    if start + end < shorter || had.len() == given.len() {
        return at(start, end);
    }
    let deletes = had.len() > given.len();
    let mut slid = 0;
    while slid < start && {
        let change = at(start - 1 - slid, end + slid);
        let (at, wanted) = match deletes {
            true => (change.had.end - 1, change.given.start),
            false => (change.had.start, change.given.end - 1),
        };
        same(before, target, at, wanted)
    } {
        slid += 1;
    }
    let clean = |slid: usize| {
        let change = at(start - slid, end + slid);
        match deletes {
            true => [change.had.start, change.had.end].iter().all(|&at| {
                let slot = before.slots.get(at);
                slot.is_none_or(|slot| matches!(slot, Slot::Line(_)))
            }),
            false => [change.given.start, change.given.end].iter().all(|&at| {
                let slot = target.slots.get(at);
                slot.is_none_or(|slot| matches!(slot, Wanted::Line(_)))
            }),
        }
    };
    let slid = (0..=slid).find(|&slid| clean(slid)).unwrap_or(0);
    at(start - slid, end + slid)
}

/// A slot of either side, as lines are compared by it.
enum Part<'a> {
    Boundary(&'static str, &'a Stored),
    Unit(u16),
    Item(&'static str, &'a Stored),
    Skipped,
}

impl Part<'_> {
    /// A line starts at a boundary, and inside a block at a line feed or a
    /// hard break.
    fn starts_a_line(&self) -> bool {
        match self {
            Part::Boundary(..) => true,
            Part::Unit(unit) => *unit == 0x0A,
            Part::Item(tag, _) => *tag == "hardBreak",
            Part::Skipped => false,
        }
    }

    /// `hash` with this slot in it. Lines with one hash are still compared.
    fn hashed(&self, hash: u64) -> u64 {
        let mix =
            |hash: u64, next: u64| (hash.rotate_left(5) ^ next).wrapping_mul(0x517c_c1b7_2722_0a95);
        let text = |hash, text: &str| text.bytes().map(u64::from).fold(hash, mix);
        match self {
            Part::Boundary(tag, attributes) | Part::Item(tag, attributes) => {
                let settings = attributes.iter().filter_map(|(name, value)| match value {
                    Any::String(value) if !matches!(*name, "type" | "path") => Some(value),
                    _ => None,
                });
                settings.fold(text(hash, tag), |hash, value| text(hash, value))
            }
            Part::Unit(unit) => mix(hash, u64::from(*unit)),
            Part::Skipped => hash,
        }
    }
}

/// Where each line in `range` starts, and a hash lines of one content share: of
/// what a line holds, or of a block's own settings where it holds nothing. An
/// empty paragraph, and an empty line inside a block, has none.
fn lines_in<'a>(
    range: Range<usize>,
    part: impl Fn(usize) -> Part<'a>,
) -> Vec<(usize, Option<u64>)> {
    let starts = |at: &usize| *at == range.start || part(*at).starts_a_line();
    let mut starts: Vec<usize> = range.clone().filter(starts).collect();
    starts.push(range.end);
    let hashed = |line: &[usize]| {
        let (first, holds) = (part(line[0]), line[1] > line[0] + 1);
        let from = match first {
            _ if holds && first.starts_a_line() => line[0] + 1,
            Part::Boundary(tag, _) if tag != PARAGRAPH => line[0],
            _ if holds => line[0],
            _ => return (line[0], None),
        };
        let hash = (from..line[1]).fold(0, |hash, at| part(at).hashed(hash));
        (line[0], Some(hash))
    };
    starts.windows(2).map(hashed).collect()
}

/// How often a line stands on the two sides.
#[derive(Clone, Copy)]
enum Standing {
    Once,
    AsOften,
    More,
}

/// Every range the fold replaces, in order. Lines that hold the same on both
/// sides stay and split what changed around them: first each line that stands
/// once on each side, then, between two of those, each one that stands as
/// often on both. Where lines were added or taken away, one that stands more
/// often on one side stays too: matched from both ends, or where it stands from
/// the start or the end when that changes fewer lines. Between two lines that
/// stay, as many lines as there were are each changed on their own.
fn changed(before: &Trace, target: &Target, have: usize) -> Vec<Change> {
    let whole = Change {
        had: 0..have,
        given: 0..target.slots.len(),
    };
    let whole = trimmed(before, target, whole, alike);
    if whole.had.is_empty() || whole.given.is_empty() {
        let changes = whole.had.len() != whole.given.len();
        let changes = Vec::from_iter(changes.then_some(whole));
        return within_work(before, target, changes, have);
    }
    let had = |at: usize| match &before.slots[at] {
        Slot::Line(at) => Part::Boundary(before.lines[*at].tag, &before.lines[*at].attributes),
        Slot::Unit(unit, _) => Part::Unit(*unit),
        Slot::Inline(at) => Part::Item(before.inline[*at].0, &before.inline[*at].1),
        Slot::Skipped => Part::Skipped,
    };
    let given = |at: usize| match &target.slots[at] {
        Wanted::Line(at) => Part::Boundary(target.lines[*at].tag, &target.lines[*at].attributes),
        Wanted::Unit(unit, _) => Part::Unit(*unit),
        Wanted::Inline(at) => Part::Item(target.inline[*at].0, &target.inline[*at].1),
    };
    let starts = |at: &usize| had(*at).starts_a_line();
    let start = (0..whole.had.start).rev().find(starts).unwrap_or(0);
    let end = (whole.had.end..have).find(starts).unwrap_or(have);
    let given_end = whole.given.end + end - whole.had.end;
    let had = lines_in(start..end, had);
    let given = lines_in(start..given_end, given);
    let had_at = |line: usize| had.get(line).map_or(end, |line| line.0);
    let given_at = |line: usize| given.get(line).map_or(given_end, |line| line.0);
    let equal = |&(line, wanted): &(usize, usize)| {
        let (at, to) = (had_at(line), given_at(wanted));
        let length = had_at(line + 1) - at;
        length == given_at(wanted + 1) - to
            && (0..length).all(|slot| alike(before, target, at + slot, to + slot))
    };
    let stay = |lines: Range<usize>, wanted: Range<usize>, by: Standing| {
        if matches!(by, Standing::More) && lines.len() == wanted.len() {
            return Vec::new();
        }
        let mut places: HashMap<u64, [Vec<usize>; 2]> = HashMap::new();
        for (side, lines, all) in [(0, lines.clone(), &had), (1, wanted.clone(), &given)] {
            for line in lines {
                if let Some(hash) = all[line].1 {
                    places.entry(hash).or_default()[side].push(line);
                }
            }
        }
        let mut from_ends: Vec<(usize, usize)> = places
            .into_values()
            .filter(|[had, given]| match by {
                Standing::Once => (had.len(), given.len()) == (1, 1),
                Standing::AsOften => had.len() == given.len(),
                Standing::More => true,
            })
            .flat_map(|[had, given]| {
                let both = had.len().min(given.len());
                let past = [had.len() - both, given.len() - both];
                (0..both).map(move |at| match at < both.div_ceil(2) {
                    true => (had[at], given[at]),
                    false => (had[past[0] + at], given[past[1] + at]),
                })
            })
            .collect();
        from_ends.sort_unstable();
        let mut stays = in_order(&from_ends);
        if matches!(by, Standing::More) {
            let held = |&(line, wanted): &(usize, usize)| {
                had[line].1.is_some() && had[line].1 == given[wanted].1
            };
            let from_start = lines.clone().zip(wanted.clone()).filter(held).collect();
            let from_end = lines.clone().rev().zip(wanted.clone().rev());
            let mut from_end: Vec<_> = from_end.filter(held).collect();
            from_end.reverse();
            let changed = |stays: &Vec<(usize, usize)>| {
                let (mut line, mut to, mut changed) = (lines.start, wanted.start, 0);
                for &(stay, stay_wanted) in stays.iter().chain([&(lines.end, wanted.end)]) {
                    changed += (stay - line).max(stay_wanted - to);
                    (line, to) = (stay + 1, stay_wanted + 1);
                }
                changed
            };
            for other in [from_start, from_end] {
                if changed(&other) < changed(&stays) {
                    stays = other;
                }
            }
        }
        stays.retain(equal);
        stays
    };
    let past = (had.len(), given.len());
    let mut stays = vec![past];
    for by in [Standing::Once, Standing::AsOften, Standing::More] {
        let (mut line, mut wanted) = (0, 0);
        let between = |next: (usize, usize)| {
            let mut found = stay(line..next.0, wanted..next.1, by);
            found.push(next);
            (line, wanted) = (next.0 + 1, next.1 + 1);
            found
        };
        stays = stays.into_iter().flat_map(between).collect();
    }
    let mut changes: Vec<Change> = Vec::new();
    let mut add = |lines: Range<usize>, wanted: Range<usize>| {
        let change = Change {
            had: had_at(lines.start)..had_at(lines.end),
            given: given_at(wanted.start)..given_at(wanted.end),
        };
        let change = trimmed(before, target, change, same);
        match changes.last_mut() {
            Some(last)
                if (last.had.end, last.given.end) == (change.had.start, change.given.start) =>
            {
                (last.had.end, last.given.end) = (change.had.end, change.given.end);
            }
            _ if change.had.is_empty() && change.given.is_empty() => {}
            _ => changes.push(change),
        }
    };
    let (mut line, mut wanted) = (0, 0);
    for (stay, stay_wanted) in stays {
        if stay - line == stay_wanted - wanted {
            for (line, wanted) in (line..stay).zip(wanted..) {
                add(line..line + 1, wanted..wanted + 1);
            }
        } else {
            add(line..stay, wanted..stay_wanted);
        }
        (line, wanted) = (stay + 1, stay_wanted + 1);
    }
    let changes = within_work(before, target, changes, have);
    match changes.len() > MOST_CHANGES {
        true => {
            let whole = trimmed(before, target, whole, same);
            within_work(before, target, vec![whole], have)
        }
        false => changes,
    }
}

/// `changes`, with those of a block that takes too much work made one. Letters
/// that stay but change their marks are cut out of the string too.
fn within_work(before: &Trace, target: &Target, changes: Vec<Change>, have: usize) -> Vec<Change> {
    let mut cuts: Vec<(Change, bool)> = Vec::new();
    let mut last = None;
    for (at, wanted) in kept(&changes, have) {
        let (Slot::Unit(_, had), Wanted::Unit(_, given)) =
            (&before.slots[at], &target.slots[wanted])
        else {
            continue;
        };
        if before.marks[*had as usize] == target.marks[*given] {
            continue;
        }
        let marks = Some((had, given));
        match cuts.last_mut() {
            Some((run, _)) if marks == last && run.had.end == at => {
                (run.had.end, run.given.end) = (at + 1, wanted + 1);
            }
            _ => {
                let (had, given) = (at..at + 1, wanted..wanted + 1);
                cuts.push((Change { had, given }, false));
            }
        }
        last = marks;
    }
    cuts.extend(changes.into_iter().map(|change| (change, true)));
    cuts.sort_by_key(|(change, _)| (change.had.start, change.given.start));
    let block = |(change, _): &(Change, bool)| {
        before
            .lines
            .partition_point(|line| line.slot <= change.had.start)
    };
    let end = |block: usize| before.lines.get(block).map_or(have, |line| line.slot);
    let mut bounded = Vec::new();
    for group in cuts.chunk_by(|a, b| block(a) == block(b)) {
        let line = block(&group[0]);
        let letters = end(line) - line.checked_sub(1).map_or(0, end);
        let (first, last) = (&group[0].0, &group[group.len() - 1].0);
        match group.len() > 1 && group.len() * letters > MOST_BLOCK_WORK {
            true => bounded.push(Change {
                had: first.had.start..last.had.end,
                given: first.given.start..last.given.end,
            }),
            false => {
                let changes = group.iter().filter(|(_, change)| *change);
                bounded.extend(changes.map(|(change, _)| change.clone()));
            }
        }
    }
    bounded
}

/// Each slot the fold keeps, and the slot it is on the other side.
fn kept(changes: &[Change], have: usize) -> impl Iterator<Item = (usize, usize)> + '_ {
    let ends = changes
        .iter()
        .map(|change| (change.had.end, change.given.end));
    let starts = changes.iter().map(|change| change.had.start).chain([have]);
    std::iter::once((0, 0))
        .chain(ends)
        .zip(starts)
        .flat_map(|((at, wanted), to)| (at..to).zip(wanted..))
}

/// The longest run of `pairs`, sorted by their first, that also rises in
/// their second.
fn in_order(pairs: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut tails: Vec<usize> = Vec::new();
    let mut previous = vec![None; pairs.len()];
    for (at, pair) in pairs.iter().enumerate() {
        let length = tails.partition_point(|&tail| pairs[tail].1 < pair.1);
        previous[at] = length.checked_sub(1).map(|length| tails[length]);
        match tails.get_mut(length) {
            Some(tail) => *tail = at,
            None => tails.push(at),
        }
    }
    let mut run = Vec::with_capacity(tails.len());
    let mut at = tails.last().copied();
    while let Some(pair) = at {
        run.push(pairs[pair]);
        at = previous[pair];
    }
    run.reverse();
    run
}

pub(super) fn plan<T: ReadTxn>(
    txn: &T,
    client: yrs::ClientID,
    sequence: &yrs::TextRef,
    containers: &MapRef,
    body: NewBody,
) -> Result<Fold, CollabError> {
    let refused = || CollabError::MarkdownNotRepresentable;
    let before = body_sequence::traced(txn, sequence, containers)?;
    let target = Target::of(body).ok_or_else(refused)?;
    if before.unknown_width {
        return Err(refused());
    }
    let have = end_of(&before, &target);
    let changes = changed(&before, &target, have);
    let mut offsets = Vec::with_capacity(before.slots.len() + 1);
    let mut offset = 0_u32;
    for slot in &before.slots {
        offsets.push(offset);
        offset += match slot {
            Slot::Line(line) => u32::from(before.lines[*line].boundary.is_some()),
            _ => 1,
        };
    }
    offsets.push(offset);
    let starts: BTreeSet<u32> = changes
        .iter()
        .map(|change| offsets[change.had.start])
        .collect();
    let (mut formats, mut cursor, mut last) = (Vec::new(), 0, HashMap::new());
    let mut restyled = BTreeSet::new();
    for (at, wanted) in kept(&changes, have) {
        let (Slot::Unit(_, had), Wanted::Unit(_, given)) =
            (&before.slots[at], &target.slots[wanted])
        else {
            continue;
        };
        let (had, shown) = (&before.marks[*had as usize], &target.marks[*given]);
        let coded = had.contains_key("code") && shown.contains_key("code");
        if had == shown || target.hidden[*given] || coded {
            continue;
        }
        restyled.insert(before.lines.partition_point(|line| line.slot <= at));
        let mut diff: Attrs = shown
            .iter()
            .filter(|(name, value)| had.get(*name) != Some(*value))
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        diff.extend(
            had.keys()
                .filter(|name| !shown.contains_key(*name))
                .map(|name| (name.clone(), Any::Null)),
        );
        if starts.contains(&(offsets[at] + 1)) {
            last.insert(offsets[at] + 1, diff.clone());
        }
        let offset = offsets[at];
        match formats.last_mut() {
            Some(Delta::Retain(length, Some(run))) if cursor == offset && **run == diff => {
                *length += 1
            }
            _ => {
                if offset > cursor {
                    formats.push(Delta::Retain(offset - cursor, None));
                }
                formats.push(Delta::Retain(1, Some(Box::new(diff))));
            }
        }
        cursor = offset + 1;
    }
    let pairs: Vec<(usize, usize)> = kept(&changes, have)
        .filter_map(
            |(at, wanted)| match (&before.slots[at], &target.slots[wanted]) {
                (Slot::Line(line), Wanted::Line(given)) => Some((*line, *given)),
                _ => None,
            },
        )
        .collect();
    let ids = Ids::of(txn, client, containers, &before, &target, &pairs);
    let mut fold = Fold {
        records: ids.records(txn, containers, &before, &target),
        attributes: Vec::new(),
        formats,
        given: Vec::new(),
        middle: Vec::new(),
        placed: Vec::new(),
    };
    let boundary = |wanted: &WantedLine| {
        let mut attributes = wanted.attributes.clone();
        attributes.insert("path", ids.path(&wanted.frames));
        attributes
    };
    let mut written = vec![false; before.lines.len()];
    for &(line, wanted) in &pairs {
        let (had, given) = (&before.lines[line], &target.lines[wanted]);
        let Some(element) = &had.boundary else {
            continue;
        };
        for (name, value) in settings(had, given, &before, &ids) {
            fold.attributes.push((element.clone(), name, value));
            written[line] = true;
        }
    }
    let span = |line: usize| {
        let next = before.lines.get(line + 1).map_or(have, |next| next.slot);
        (before.lines[line].slot, next)
    };
    let mut given_slots = Vec::new();
    for &(line, wanted) in &pairs {
        let (had, given) = (&before.lines[line], &target.lines[wanted]);
        if had.boundary.is_some() {
            continue;
        }
        let (mut from, mut to) = span(line);
        if let Some(owner) = had.owner {
            let (owner_from, owner_to) = span(owner);
            (from, to) = (from.min(owner_from), to.max(owner_to));
        }
        let owner = had.owner.unwrap_or(line);
        let near = changes.partition_point(|change| change.had.end < from);
        let given_again = had.owner.is_some_and(|owner| written[owner])
            || changes
                .get(near)
                .is_some_and(|change| change.had.start <= to)
            || restyled
                .range(line.min(owner) + 1..=line.max(owner) + 1)
                .next()
                .is_some()
            || !settings(had, given, &before, &ids).is_empty();
        if given_again {
            fold.given.push((offsets[had.slot], boundary(given)));
            given_slots.push(had.slot);
        }
    }
    fold.given.reverse();
    let places_items = |change: &Change| {
        let middle = &target.slots[change.given.clone()];
        middle.iter().any(|slot| !matches!(slot, Wanted::Unit(..)))
    };
    let asked = changes
        .iter()
        .filter(|change| places_items(change))
        .flat_map(|change| {
            [
                (offsets[change.had.start], false),
                (offsets[change.had.end], true),
            ]
        });
    let formatting = formatting_at(txn, sequence, asked.collect());
    // Offsets once the given boundaries stand: `read` is how far the first pass
    // is, `retained` how far the second one is, and `grown` what the changes
    // before this one added.
    let (mut read, mut retained, mut grown) = (0, 0, 0_i64);
    for change in &changes {
        let boundaries = given_slots.partition_point(|&slot| slot < change.had.start) as u32;
        let (from, to) = (offsets[change.had.start], offsets[change.had.end]);
        let middle = &target.slots[change.given.clone()];
        if from + boundaries > read {
            fold.middle
                .push(Delta::Retain(from + boundaries - read, None));
        }
        if to > from {
            fold.middle.push(Delta::Deleted(to - from));
        }
        read = to + boundaries;
        let mut in_force = Attrs::new();
        let mut placed = false;
        if places_items(change) {
            in_force = formatting[&(from, false)].clone();
            for (name, value) in last.get(&from).into_iter().flatten() {
                match value {
                    Any::Null => in_force.remove(name),
                    value => in_force.insert(name.clone(), value.clone()),
                };
            }
            placed = !in_force.is_empty()
                || middle.iter().chain(target.slots.get(change.given.end)).any(
                    |slot| matches!(slot, Wanted::Unit(_, marks) if !target.marks[*marks].is_empty()),
                )
                || (to > from && !formatting[&(to, true)].is_empty());
        }
        let mut position = (i64::from(from + boundaries) + grown) as u32;
        grown += middle.len() as i64 - i64::from(to - from);
        let mut at = 0;
        while at < middle.len() {
            let piece = match &middle[at] {
                Wanted::Unit(_, marks) => {
                    let mut units = Vec::new();
                    while let Some(Wanted::Unit(unit, _)) = middle
                        .get(at)
                        .filter(|slot| matches!(slot, Wanted::Unit(_, other) if other == marks))
                    {
                        units.push(*unit);
                        at += 1;
                    }
                    position += units.len() as u32;
                    let letters = String::from_utf16(&units).map_err(|_| refused())?;
                    in_force = target.marks[*marks].clone();
                    let marks = Box::new(in_force.clone());
                    fold.middle
                        .push(Delta::Inserted(Piece::Letters(letters), Some(marks)));
                    continue;
                }
                Wanted::Inline(item) => {
                    let (tag, attributes) = target.inline[*item].clone();
                    Piece::Element { tag, attributes }
                }
                Wanted::Line(line) => Piece::Element {
                    tag: BOUNDARY,
                    attributes: boundary(&target.lines[*line]),
                },
            };
            match placed {
                true => {
                    if position > retained {
                        fold.placed.push(Delta::Retain(position - retained, None));
                    }
                    let formatting = Some(Box::new(in_force.clone()));
                    fold.placed.push(Delta::Inserted(piece, formatting));
                    retained = position + 1;
                }
                false => fold.middle.push(Delta::Inserted(piece, None)),
            }
            (at, position) = (at + 1, position + 1);
        }
    }
    Ok(fold)
}

/// The formatting in force after each number of units asked for. With `true`,
/// it also takes the formatting items that stand right after them.
fn formatting_at<T: ReadTxn>(
    txn: &T,
    sequence: &yrs::TextRef,
    asked: BTreeSet<(u32, bool)>,
) -> BTreeMap<(u32, bool), Attrs> {
    let (mut attrs, mut passed, mut found) = (Attrs::new(), 0_u32, BTreeMap::new());
    let mut asked = asked.into_iter().peekable();
    let _ = sequence.try_visit_items(txn, |item| {
        let formats = matches!(item, TextItem::Format(..));
        while let Some(at) =
            asked.next_if(|&(at, standing)| passed > at || (passed == at && !(standing && formats)))
        {
            found.insert(at, attrs.clone());
        }
        if asked.peek().is_none() {
            return Err(());
        }
        match item {
            TextItem::Letters(text) => passed += text.encode_utf16().count() as u32,
            TextItem::Format(key, Any::Null) => drop(attrs.remove(key)),
            TextItem::Format(key, value) => drop(attrs.insert(Arc::from(key), value.clone())),
            TextItem::Embed(_) | TextItem::Other => passed += 1,
        }
        Ok(())
    });
    found.extend(asked.map(|at| (at, attrs.clone())));
    found
}

fn settings(had: &Line, given: &WantedLine, before: &Trace, ids: &Ids) -> Vec<(&'static str, Any)> {
    let retyped = had.tag != given.tag;
    let ids_had = had
        .frames
        .iter()
        .map(|frame| before.frames[*frame].id.as_str());
    let moved = !ids_had.eq(given.frames.iter().map(|frame| ids.ids[*frame].as_str()));
    let mut changes = Vec::new();
    for (name, value) in &given.attributes {
        let not_stored = || {
            had.boundary.as_ref().is_none_or(|element| {
                body_sequence::stored_under(element, name).as_ref() != Some(value)
            })
        };
        let changed = match *name {
            "type" => retyped,
            "path" => moved,
            _ if retyped => not_stored(),
            _ => had.attributes.get(name) != Some(value) && not_stored(),
        };
        if changed {
            let value = match *name {
                "path" => ids.path(&given.frames),
                _ => value.clone(),
            };
            changes.push((*name, value));
        }
    }
    changes
}

struct Ids {
    ids: Vec<String>,
    kept: Vec<Option<usize>>,
    origin: Vec<Option<usize>>,
}

impl Ids {
    fn of<T: ReadTxn>(
        txn: &T,
        client: yrs::ClientID,
        containers: &MapRef,
        before: &Trace,
        target: &Target,
        pairs: &[(usize, usize)],
    ) -> Ids {
        let mut kept: Vec<Option<usize>> = vec![None; target.frames.len()];
        for &(line, wanted) in pairs {
            let (had, given) = (&before.lines[line].frames, &target.lines[wanted].frames);
            let (mut at, mut to) = (0, 0);
            while let (Some(&frame), Some(&wanted)) = (had.get(at), given.get(to)) {
                let kind = (before.frames[frame].kind, target.frames[wanted].kind);
                let family = body_sequence_writer::same_family(kind.0, kind.1);
                let (added, removed) = (given.len() - to, had.len() - at);
                match kept[wanted] {
                    Some(_) if family => {}
                    None if family => kept[wanted] = Some(frame),
                    _ if !family && added > removed => {
                        to += 1;
                        continue;
                    }
                    _ if !family && removed > added => {
                        at += 1;
                        continue;
                    }
                    _ => break,
                }
                (at, to) = (at + 1, to + 1);
            }
        }
        let origin = kept.clone();
        let mut used = BTreeSet::new();
        for frame in &mut kept {
            if frame.is_some_and(|frame| !used.insert(frame)) {
                *frame = None;
            }
        }
        let changed = |wanted: usize| match kept[wanted] {
            None => true,
            Some(frame) => {
                let (had, given) = (&before.frames[frame], &target.frames[wanted]);
                let differs = |(name, value): &(String, Any)| {
                    had.attributes
                        .get(name.as_str())
                        .is_some_and(|had| had != value)
                };
                had.kind != given.kind || given.records.iter().any(differs)
            }
        };
        let mut sharing: HashMap<&str, usize> = HashMap::new();
        for frame in kept.iter().flatten() {
            *sharing
                .entry(before.frames[*frame].id.as_str())
                .or_default() += 1;
        }
        let shared: Vec<bool> = (0..kept.len())
            .map(|wanted| {
                kept[wanted].is_some_and(|frame| sharing[before.frames[frame].id.as_str()] > 1)
                    && changed(wanted)
            })
            .collect();
        for (wanted, shared) in shared.into_iter().enumerate() {
            if shared {
                kept[wanted] = None;
            }
        }
        let id = |kept: &[Option<usize>], wanted: usize| {
            kept[wanted].map(|frame| before.frames[frame].id.as_str())
        };
        for pair in target.lines.windows(2) {
            let (above, below) = (&pair[0].frames, &pair[1].frames);
            let shared = above.iter().zip(below).take_while(|(a, b)| a == b).count();
            if let (Some(&above), Some(&below)) = (above.get(shared), below.get(shared)) {
                if id(&kept, above).is_some() && id(&kept, above) == id(&kept, below) {
                    kept[below] = None;
                }
            }
        }
        for line in &target.lines {
            for (depth, &inner) in line.frames.iter().enumerate() {
                let outer = &line.frames[..depth];
                let twice = |held| outer.iter().any(|&outer| id(&kept, outer) == Some(held));
                if id(&kept, inner).is_some_and(twice) {
                    kept[inner] = None;
                }
            }
        }
        let clock = txn.state_vector().get(&client);
        let mut counter = 0_u32;
        let mut fresh = || loop {
            counter += 1;
            let seed = format!("{client}:{clock}:{counter}");
            let id = crate::hex_sha256(seed.as_bytes())[..FRESH_ID_LETTERS].to_owned();
            if !containers.contains_key(txn, &id) {
                return id;
            }
        };
        let ids = (0..kept.len())
            .map(|wanted| match id(&kept, wanted) {
                Some(id) => id.to_owned(),
                None => fresh(),
            })
            .collect();
        Ids { ids, kept, origin }
    }

    fn path(&self, frames: &[usize]) -> Any {
        let ids: Vec<Any> = frames
            .iter()
            .map(|frame| Any::from(self.ids[*frame].as_str()))
            .collect();
        Any::from(ids)
    }

    fn records<T: ReadTxn>(
        &self,
        txn: &T,
        containers: &MapRef,
        before: &Trace,
        target: &Target,
    ) -> Vec<(String, Any)> {
        let mut records = Vec::new();
        let stored = |key: &str| match containers.get(txn, key) {
            Some(Out::Any(value)) => Some(value),
            _ => None,
        };
        for (wanted, frame) in target.frames.iter().enumerate() {
            let id = &self.ids[wanted];
            let kept = self.kept[wanted].is_some();
            let copied = self.origin[wanted]
                .filter(|_| !kept)
                .map(|frame| before.frames[frame].id.as_str());
            let shown = body_sequence_writer::stored(frame.kind, |_| None);
            let kind = (id.clone(), true, Any::from(frame.kind));
            let named = frame.records.iter().map(|(name, given)| {
                let shown = shown.contains_key(name.as_str());
                let value = match copied {
                    Some(copied) if !shown => stored(&format!("{copied}.{name}")),
                    _ => None,
                };
                (
                    format!("{id}.{name}"),
                    shown,
                    value.unwrap_or_else(|| given.clone()),
                )
            });
            for (key, shown, value) in std::iter::once(kind).chain(named) {
                if !kept || (shown && stored(&key).as_ref() != Some(&value)) {
                    records.push((key, value));
                }
            }
        }
        records
    }
}

impl Fold {
    pub(super) fn write(
        self,
        txn: &mut yrs::TransactionMut,
        sequence: &yrs::TextRef,
        containers: &MapRef,
    ) {
        for (key, value) in self.records {
            containers.insert(txn, key, value);
        }
        for (element, name, value) in self.attributes {
            element.insert_attribute(txn, name, value);
        }
        sequence.apply_delta(txn, self.formats);
        let promote = |txn: &mut yrs::TransactionMut, (offset, attributes): (u32, Stored)| {
            let element =
                sequence.insert_embed(txn, offset, yrs::XmlElementPrelim::empty(BOUNDARY));
            for (name, value) in attributes {
                element.insert_attribute(txn, name, value);
            }
        };
        for given in self.given {
            promote(txn, given);
        }
        sequence.apply_delta(txn, self.middle);
        sequence.apply_delta(txn, self.placed);
    }
}

pub(super) enum Written {
    New(NewBody),
    Folded(Fold),
}

impl Written {
    pub(super) fn write(
        self,
        txn: &mut yrs::TransactionMut,
        sequence: &yrs::TextRef,
        containers: &MapRef,
    ) {
        match self {
            Written::New(body) => body_sequence_writer::write(txn, sequence, containers, body),
            Written::Folded(fold) => fold.write(txn, sequence, containers),
        }
    }
}

/// What a new note of `read` reads as, where format 2 holds `read` only
/// as the nearest reading it can hold.
pub(super) fn nearest_reading(
    read: &[MarkdownNode],
) -> ProjectionResult<Option<Vec<MarkdownNode>>> {
    let Some(body) = body_sequence_writer::new_body(read) else {
        return Ok(None);
    };
    let scratch = Ydoc::wire();
    let sequence = scratch.doc.get_or_insert_text(ROOT_SEQUENCE);
    let containers = scratch.doc.get_or_insert_map(ROOT_CONTAINERS);
    body_sequence_writer::write(
        &mut scratch.doc.transact_mut(),
        &sequence,
        &containers,
        body,
    );
    let (mut nodes, mut bytes) = (MAX_PROJECTION_NODES, 0);
    let txn = scratch.doc.transact();
    body_sequence::blocks(&txn, &sequence, &containers, &mut nodes, &mut bytes).map(Some)
}
