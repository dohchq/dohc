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

/// The most pairs of lines a fold weighs.
const MOST_PAIRS: usize = 1_000_000;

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

fn mixed(hash: u64, next: u64) -> u64 {
    (hash.rotate_left(5) ^ next).wrapping_mul(0x517c_c1b7_2722_0a95)
}

fn text_in(hash: u64, text: &str) -> u64 {
    let hash = mixed(hash, text.len() as u64);
    text.bytes().map(u64::from).fold(hash, mixed)
}

fn value_in(hash: u64, value: &Any) -> u64 {
    match value {
        Any::String(text) => text_in(mixed(hash, 1), text),
        Any::Number(number) => mixed(mixed(hash, 2), number.to_bits()),
        Any::BigInt(number) => mixed(mixed(hash, 3), *number as u64),
        Any::Bool(value) => mixed(mixed(hash, 4), u64::from(*value)),
        Any::Array(values) => values.iter().fold(mixed(hash, 5), value_in),
        _ => mixed(hash, 6),
    }
}

/// `hash` with the settings of a block, an item or a container in it.
fn settings_in<'a>(hash: u64, settings: impl Iterator<Item = (&'a str, &'a Any)>) -> u64 {
    settings.fold(hash, |hash, (name, value)| {
        value_in(text_in(hash, name), value)
    })
}

/// A block's own settings.
fn settings_of(attributes: &Stored) -> impl Iterator<Item = (&str, &Any)> {
    let settings = attributes.iter().map(|(name, value)| (*name, value));
    settings.filter(|(name, _)| !matches!(*name, "type" | "path"))
}

/// Two hashes for each block. The first is of its kind, its settings and the
/// families of the containers it is in. The second is of those containers' own
/// kinds and settings, such as a to-do's check mark or a callout's title.
struct Kinds {
    had: Vec<[u64; 2]>,
    given: Vec<[u64; 2]>,
}

impl Kinds {
    fn of(before: &Trace, target: &Target) -> Kinds {
        let had_in: Vec<[u64; 2]> = before
            .frames
            .iter()
            .map(|frame| {
                let settings = frame.attributes.iter().map(|(name, value)| (*name, value));
                container_kind(frame.kind, settings)
            })
            .collect();
        let given_in: Vec<[u64; 2]> = target
            .frames
            .iter()
            .map(|frame| {
                // A new container is given what its whole family can hold.
                let shown = body_sequence_writer::stored(frame.kind, |_| None);
                let settings = frame.records.iter();
                let settings = settings.map(|(name, value)| (name.as_str(), value));
                container_kind(
                    frame.kind,
                    settings.filter(|(name, _)| shown.contains_key(name)),
                )
            })
            .collect();
        let block = |tag: &str, attributes: &Stored, frames: &[usize], all: &[[u64; 2]]| {
            let own = settings_in(text_in(0, tag), settings_of(attributes));
            frames.iter().fold([own, 0], |[near, exact], frame| {
                let [family, kind] = all[*frame];
                [mixed(near, family), mixed(exact, kind)]
            })
        };
        let had = before.lines.iter();
        let given = target.lines.iter();
        Kinds {
            had: had
                .map(|line| block(line.tag, &line.attributes, &line.frames, &had_in))
                .collect(),
            given: given
                .map(|line| block(line.tag, &line.attributes, &line.frames, &given_in))
                .collect(),
        }
    }
}

fn container_kind<'a>(kind: &str, settings: impl Iterator<Item = (&'a str, &'a Any)>) -> [u64; 2] {
    let family = text_in(0, body_sequence_writer::family(kind));
    [family, settings_in(text_in(0, kind), settings)]
}

/// Where the note's slots end for a fold: before the empty line a live editor
/// keeps below the last one, which no file shows.
fn end_of(before: &Trace, target: &Target) -> usize {
    let have = before.slots.len();
    let shown = match target.slots.last() {
        Some(Wanted::Line(line)) => {
            let line = &target.lines[*line];
            line.tag != PARAGRAPH || !line.frames.is_empty()
        }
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
fn trimmed(
    before: &Trace,
    target: &Target,
    change: Change,
    same: impl Fn(usize, usize) -> bool,
) -> Change {
    let Change { had, given } = change;
    let shorter = had.len().min(given.len());
    let mut start = 0;
    while start < shorter && same(had.start + start, given.start + start) {
        start += 1;
    }
    start -=
        usize::from(start > 0 && unit_in(&before.slots[had.start + start - 1], 0xD800..0xDC00));
    let mut end = 0;
    while end < shorter - start && same(had.end - 1 - end, given.end - 1 - end) {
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
        same(at, wanted)
    } {
        slid += 1;
    }
    let clean = |slid: usize| {
        let change = at(start - slid, end + slid);
        match deletes {
            true => [change.had.start, change.had.end]
                .iter()
                .all(|&at| at == before.slots.len() || had_part(before, at).starts_a_line()),
            false => [change.given.start, change.given.end]
                .iter()
                .all(|&at| at == target.slots.len() || given_part(target, at).starts_a_line()),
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
        match self {
            Part::Boundary(tag, attributes) | Part::Item(tag, attributes) => {
                settings_in(text_in(hash, tag), settings_of(attributes))
            }
            Part::Unit(unit) => mixed(hash, u64::from(*unit)),
            Part::Skipped => hash,
        }
    }

    fn holds_what(&self, other: &Part) -> bool {
        match (self, other) {
            (Part::Unit(unit), Part::Unit(other)) => unit == other,
            (Part::Boundary(tag, had), Part::Boundary(other, given))
            | (Part::Item(tag, had), Part::Item(other, given)) => {
                tag == other && settings_of(had).eq(settings_of(given))
            }
            _ => false,
        }
    }
}

fn had_part(before: &Trace, at: usize) -> Part<'_> {
    match &before.slots[at] {
        Slot::Line(at) => Part::Boundary(before.lines[*at].tag, &before.lines[*at].attributes),
        Slot::Unit(unit, _) => Part::Unit(*unit),
        Slot::Inline(at) => Part::Item(before.inline[*at].0, &before.inline[*at].1),
        Slot::Skipped => Part::Skipped,
    }
}

fn given_part(target: &Target, at: usize) -> Part<'_> {
    match &target.slots[at] {
        Wanted::Line(at) => Part::Boundary(target.lines[*at].tag, &target.lines[*at].attributes),
        Wanted::Unit(unit, _) => Part::Unit(*unit),
        Wanted::Inline(at) => Part::Item(target.inline[*at].0, &target.inline[*at].1),
    }
}

/// A line, as lines are weighed against each other.
struct Weighed {
    at: usize,
    /// How many boundaries stand before its end.
    block: usize,
    /// What it holds, or the boundary itself of a block that holds no letters.
    holds: Range<usize>,
    hash: u64,
    /// Its first and last letter or item.
    ends: [u64; 2],
}

/// Each line in `range`, which starts one after `block` boundaries.
fn lines_in<'a>(
    range: Range<usize>,
    mut block: usize,
    part: impl Fn(usize) -> Part<'a>,
) -> Vec<Weighed> {
    let starts = |at: &usize| *at == range.start || part(*at).starts_a_line();
    let mut starts: Vec<usize> = range.clone().filter(starts).collect();
    starts.push(range.end);
    let weighed = |line: &[usize]| {
        let (at, first) = (line[0], part(line[0]));
        block += usize::from(matches!(first, Part::Boundary(..)));
        let own = matches!(first, Part::Boundary(tag, _)
            if !matches!(tag, PARAGRAPH | "heading" | "codeBlock"));
        let holds = at + usize::from(first.starts_a_line() && !own)..line[1];
        let slot = |at: usize| part(at).hashed(0);
        Weighed {
            at,
            block,
            hash: holds.clone().fold(0, |hash, at| part(at).hashed(hash)),
            ends: match holds.is_empty() {
                true => [0; 2],
                false => [slot(holds.start), slot(holds.end - 1)],
            },
            holds,
        }
    };
    starts.windows(2).map(weighed).collect()
}

/// One number for all lines on both sides that hold the same.
fn numbered<'a>(
    sides: [&[Weighed]; 2],
    part: impl Fn(usize, usize) -> Part<'a>,
) -> [Vec<usize>; 2] {
    let mut known: HashMap<u64, Vec<(usize, Range<usize>, usize)>> = HashMap::new();
    let mut count = 0;
    [0, 1].map(|side| {
        let number = |line: &Weighed| {
            let alike = known.entry(line.hash).or_default();
            let found = alike.iter().find(|(other, holds, _)| {
                let mut slots = holds.clone().zip(line.holds.clone());
                holds.len() == line.holds.len()
                    && slots.all(|(at, to)| part(*other, at).holds_what(&part(side, to)))
            });
            if let Some((.., number)) = found {
                return *number;
            }
            count += 1;
            alike.push((side, line.holds.clone(), count));
            count
        };
        sides[side].iter().map(number).collect()
    })
}

/// What a line that is added, taken away or changed costs. No number of ties
/// adds up to one, nor all lines of a save past the type.
const CHANGED: u64 = 1 << 40;
/// What a pair of lines that hold something else costs on top.
const UNLIKE: u64 = 1 << 20;

/// The lines of `had` and `given`, by what they hold, that stand for each other
/// when as few lines as can be are added, taken away or changed. Of two ways
/// that change as many, the one that costs less.
pub(super) fn paired(
    had: &[usize],
    given: &[usize],
    cost: impl Fn(usize, usize) -> u64,
) -> Vec<(usize, usize)> {
    let (mut line, mut wanted) = (0, 0);
    let mut pairs = Vec::new();
    // Past the most pairs, lines that stand once on each side split the rest.
    let mut splits = Vec::new();
    if had.len().saturating_mul(given.len()) > MOST_PAIRS {
        let mut places: HashMap<usize, [Vec<usize>; 2]> = HashMap::new();
        for (side, lines) in [(0, had), (1, given)] {
            for (at, holds) in lines.iter().enumerate() {
                places.entry(*holds).or_default()[side].push(at);
            }
        }
        let once = places.into_values().filter_map(|[line, wanted]| {
            let (&[line], &[wanted]) = (&line[..], &wanted[..]) else {
                return None;
            };
            (cost(line, wanted) < CHANGED).then_some((line, wanted))
        });
        splits.extend(once);
        splits.sort_unstable();
        splits = in_order(&splits);
    }
    splits.push((had.len(), given.len()));
    let mut gaps = Vec::new();
    for (to, wanted_to) in splits {
        let equal = |&(at, wanted): &(usize, usize)| cost(at, wanted) == 0;
        let start = (line..to).zip(wanted..wanted_to).take_while(equal).count();
        pairs.extend((line..line + start).zip(wanted..));
        (line, wanted) = (line + start, wanted + start);
        let end = (line..to).rev().zip((wanted..wanted_to).rev());
        let end = end.take_while(equal).count();
        gaps.push((line..to - end, wanted..wanted_to - end));
        pairs.extend((to - end..=to).zip(wanted_to - end..));
        (line, wanted) = (to + 1, wanted_to + 1);
    }
    // The smallest first, so that one huge gap leaves the others their share.
    let weighs = |gap: &(Range<usize>, Range<usize>)| gap.0.len().saturating_mul(gap.1.len());
    gaps.sort_by_key(weighs);
    let mut left = MOST_PAIRS;
    for gap in gaps {
        let weighed = weighs(&gap);
        let (lines, wanted) = gap;
        let (rows, columns) = (lines.len(), wanted.len());
        if weighed > left {
            if rows == columns {
                pairs.extend(lines.zip(wanted));
            }
        } else if weighed > 0 {
            left -= weighed;
            let row = columns + 1;
            let mut costs = vec![0_u64; (rows + 1) * row];
            let step = |at: usize, to: usize| cost(lines.start + at, wanted.start + to);
            for at in 0..=rows {
                for to in 0..=columns {
                    costs[at * row + to] = match (at, to) {
                        (0, _) | (_, 0) => (at + to) as u64 * CHANGED,
                        _ => {
                            let above = (at - 1) * row + to;
                            let one = costs[above].min(costs[at * row + to - 1]) + CHANGED;
                            one.min(costs[above - 1] + step(at - 1, to - 1))
                        }
                    };
                }
            }
            let (mut at, mut to) = (rows, columns);
            while at > 0 && to > 0 {
                let here = costs[at * row + to];
                if here == costs[at * row + to - 1] + CHANGED {
                    to -= 1;
                } else if here == costs[(at - 1) * row + to] + CHANGED {
                    at -= 1;
                } else {
                    (at, to) = (at - 1, to - 1);
                    pairs.push((lines.start + at, wanted.start + to));
                }
            }
        }
    }
    pairs.sort_unstable();
    pairs
}

/// Every range the fold replaces, in order: each line that is added, taken away
/// or changed, by the reading of the save that has the fewest of those.
fn changed(before: &Trace, target: &Target, have: usize) -> Vec<Change> {
    let kinds = Kinds::of(before, target);
    let same = |at: usize, wanted: usize| same(before, target, at, wanted);
    // Also of one kind, in containers alike.
    let alike = |at: usize, wanted: usize| match (&before.slots[at], &target.slots[wanted]) {
        (Slot::Line(had), Wanted::Line(given)) => kinds.had[*had] == kinds.given[*given],
        _ => same(at, wanted),
    };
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
    let had = |at: usize| had_part(before, at);
    let given = |at: usize| given_part(target, at);
    let starts = |at: &usize| had(*at).starts_a_line();
    let start = (0..whole.had.start).rev().find(starts).unwrap_or(0);
    let end = (whole.had.end..have).find(starts).unwrap_or(have);
    let given_end = whole.given.end + end - whole.had.end;
    // What stands before `start` is alike on both sides, block for block.
    let blocks = before.lines.partition_point(|line| line.slot < start);
    let had = lines_in(start..end, blocks, had);
    let given = lines_in(start..given_end, blocks, given);
    let [had_holds, given_holds] = numbered([&had, &given], |side, at| match side {
        0 => had_part(before, at),
        _ => given_part(target, at),
    });
    let cost = |line: usize, wanted: usize| {
        let equal = had_holds[line] == given_holds[wanted];
        let (line, wanted) = (&had[line], &given[wanted]);
        let kind = |kinds: &[[u64; 2]], block: usize| block.checked_sub(1).map(|at| kinds[at]);
        let kinds = (
            kind(&kinds.had, line.block),
            kind(&kinds.given, wanted.block),
        );
        let (near, exact) = match kinds {
            (Some(had), Some(given)) => (had[0] != given[0], had[1] != given[1]),
            _ => (false, false),
        };
        let moved = near || !same(line.at, wanted.at);
        if equal {
            return if moved { CHANGED } else { u64::from(exact) };
        }
        // At most 14: its kind and containers count for more than its ends.
        let apart = |end: usize| u64::from(line.ends[end] != wanted.ends[end]);
        let kind = u64::from(moved) * 8 + u64::from(exact) * 4;
        CHANGED + UNLIKE + kind + apart(0) + apart(1)
    };
    let pairs = paired(&had_holds, &given_holds, cost);
    let had_at = |line: usize| had.get(line).map_or(end, |line| line.at);
    let given_at = |line: usize| given.get(line).map_or(given_end, |line| line.at);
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
    for (at, to) in pairs {
        add(line..at, wanted..to);
        if at < had.len() {
            add(at..at + 1, to..to + 1);
        }
        (line, wanted) = (at + 1, to + 1);
    }
    let changes = changes
        .into_iter()
        .map(|change| trimmed(before, target, change, same))
        .collect();
    let changes = within_work(before, target, changes, have);
    match changes.len() > MOST_CHANGES {
        true => {
            let whole = trimmed(before, target, whole, same);
            within_work(before, target, vec![whole], have)
        }
        false => changes,
    }
}

/// Whether a letter that stays gets other marks. Nobody sees marks in a code
/// block, nor beside inline code.
fn restyled(before: &Trace, target: &Target, had: u32, given: usize) -> bool {
    let (had, shown) = (&before.marks[had as usize], &target.marks[given]);
    let coded = had.contains_key("code") && shown.contains_key("code");
    had != shown && !target.hidden[given] && !coded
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
        if !restyled(before, target, *had, *given) {
            continue;
        }
        let marks = Some((had, given));
        match cuts.last_mut() {
            Some((run, _)) if marks == last && run.had.end == at && run.given.end == wanted => {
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
        if !self::restyled(&before, &target, *had, *given) {
            continue;
        }
        let (had, shown) = (&before.marks[*had as usize], &target.marks[*given]);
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
