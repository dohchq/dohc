use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use super::{is_js_whitespace, ProjectionBuffer, ProjectionResult};

pub(super) const OPAQUE_OPEN: char = '\u{e000}';
pub(super) const OPAQUE_CLOSE: char = '\u{e001}';
pub(super) const SCOPE_OPEN: char = '\u{e002}';
pub(super) const SCOPE_CLOSE: char = '\u{e003}';
pub(super) const TYPED: char = '\u{e004}';
pub(super) const LITERAL: char = '\u{e005}';
pub(super) const BOLD_OPEN: char = '\u{e006}';
pub(super) const BOLD_CLOSE: char = '\u{e007}';
pub(super) const ITALIC_OPEN: char = '\u{e008}';
pub(super) const ITALIC_CLOSE: char = '\u{e009}';
/// Holds literal punctuation, as [`TYPED`] holds other typed text.
pub(super) const TYPED_LITERAL: char = '\u{e00a}';

const PAIRING_WORK_PER_CELL: usize = 256;
const PAIRING_MINIMUM_CELLS: usize = 256;
const PAIRING_WORK_LIMIT: usize = 1 << 21;
const PAIRING_CELL_LIMIT: usize = 1 << 16;
// Where a Markdown edit looks for a punctuation character's place, it puts this in its stead,
// so a typed slash before it is doubled the same way.
const PUNCTUATION_PROBE: char = '\u{E0FF}';

pub(super) fn is_marker(character: char) -> bool {
    (OPAQUE_OPEN..=TYPED_LITERAL).contains(&character)
}

pub(super) fn written_len(text: &str) -> usize {
    let lead = OPAQUE_OPEN.encode_utf8(&mut [0; 4]).as_bytes()[0];
    if !text.as_bytes().contains(&lead) {
        return text.len();
    }
    text.chars()
        .filter(|&character| !is_marker(character))
        .map(char::len_utf8)
        .sum()
}

pub(super) fn escape_markers(text: String) -> String {
    if !text.chars().any(is_marker) {
        return text;
    }
    let mut escaped = String::with_capacity(text.len() + 3);
    for character in text.chars() {
        if is_marker(character) {
            escaped.push(LITERAL);
        }
        escaped.push(character);
    }
    escaped
}

pub(super) fn hold_typed(text: &str, highlighted: bool) -> String {
    let mut held = String::with_capacity(text.len());
    let mut depth = 0usize;
    let mut characters = text.chars();
    while let Some(character) = characters.next() {
        match character {
            LITERAL | TYPED_LITERAL => {
                held.push(character);
                held.extend(characters.next());
                continue;
            }
            OPAQUE_OPEN => depth += 1,
            OPAQUE_CLOSE => depth = depth.saturating_sub(1),
            '*' | '_' | '`' | '\\' | '~' | '+' if depth == 0 => held.push(TYPED),
            '=' if depth == 0 && !highlighted => held.push(TYPED),
            _ => {}
        }
        held.push(character);
    }
    held
}

/// Holds each `*`, `_`, backtick, and backslash `literal` picks, in order, as literal
/// punctuation. One a block escape already wrote after its backslash, in opaque text, still
/// takes its turn.
pub(super) fn hold_literal(text: &str, mut literal: impl FnMut() -> bool) -> String {
    let mut held = String::with_capacity(text.len());
    let (mut depth, mut escape) = (0usize, false);
    let mut characters = text.chars();
    while let Some(character) = characters.next() {
        match character {
            LITERAL => {
                held.push(character);
                held.extend(characters.next());
                continue;
            }
            OPAQUE_OPEN => (depth, escape) = (depth + 1, true),
            OPAQUE_CLOSE => depth = depth.saturating_sub(1),
            '*' | '_' | '`' | '\\' if depth > 0 => {
                if !std::mem::take(&mut escape) {
                    literal();
                }
            }
            '*' | '_' | '`' | '\\' if literal() => held.push(TYPED_LITERAL),
            _ => escape = false,
        }
        held.push(character);
    }
    held
}

pub(super) fn resolved(text: &str) -> String {
    let mut written = String::with_capacity(text.len());
    let mut characters = text.chars();
    while let Some(character) = characters.next() {
        match character {
            TYPED | TYPED_LITERAL | LITERAL => written.extend(characters.next()),
            _ if is_marker(character) => {}
            _ => written.push(character),
        }
    }
    written
}

fn class(pattern: &str) -> Vec<(char, char)> {
    use regex_syntax::hir::{Class, HirKind};
    let hir = regex_syntax::Parser::new()
        .parse(pattern)
        .expect("a Unicode class parses");
    match hir.kind() {
        HirKind::Class(Class::Unicode(class)) => class
            .ranges()
            .iter()
            .map(|range| (range.start(), range.end()))
            .collect(),
        _ => unreachable!("a Unicode class"),
    }
}

fn in_class(ranges: &[(char, char)], character: char) -> bool {
    ranges
        .binary_search_by(|&(start, end)| {
            if end < character {
                std::cmp::Ordering::Less
            } else if start > character {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

pub(super) fn is_punctuation(character: char) -> bool {
    static PUNCTUATION: OnceLock<Vec<(char, char)>> = OnceLock::new();
    if character.is_ascii() {
        return character.is_ascii_punctuation();
    }
    in_class(
        PUNCTUATION.get_or_init(|| class(r"[\p{P}\p{S}]")),
        character,
    )
}

pub(super) fn is_letter_number_or_mark(character: char) -> bool {
    static LETTERS: OnceLock<Vec<(char, char)>> = OnceLock::new();
    if character.is_ascii() {
        return character.is_ascii_alphanumeric();
    }
    in_class(
        LETTERS.get_or_init(|| class(r"[\p{L}\p{N}\p{M}]")),
        character,
    )
}

pub(super) fn is_letter_or_number(character: char) -> bool {
    static LETTERS: OnceLock<Vec<(char, char)>> = OnceLock::new();
    if character.is_ascii() {
        return character.is_ascii_alphanumeric();
    }
    in_class(LETTERS.get_or_init(|| class(r"[\p{L}\p{N}]")), character)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shown {
    Reference,
    Character(char),
}

impl Shown {
    fn is(self, expected: char) -> bool {
        self == Shown::Character(expected)
    }

    fn space(self) -> bool {
        matches!(self, Shown::Character(character) if is_js_whitespace(character))
    }

    fn punctuation(self) -> bool {
        matches!(self, Shown::Character(character) if is_punctuation(character))
    }

    fn character(self) -> Option<char> {
        match self {
            Shown::Reference => None,
            Shown::Character(character) => Some(character),
        }
    }
}

enum Cell {
    Text {
        first: Shown,
        last: Shown,
    },
    Delimiter(char, Option<usize>),
    Held {
        character: char,
        at: usize,
        literal: bool,
    },
    Opaque {
        written: String,
        shapes: Box<[OnceCell<BacktickShape>; 2]>,
    },
    Open {
        close: usize,
    },
    Close,
}

#[derive(Clone, Copy)]
enum Side {
    First,
    Last,
}

pub(super) fn write_held_characters(markdown: String, judged: bool) -> ProjectionResult<Written> {
    let holds = markdown.contains([TYPED, TYPED_LITERAL]);
    let addresses =
        judged && (markdown.contains("++") || markdown.contains("==")) && markdown.contains("](");
    let (decided, strands) = if holds || addresses || (judged && markdown.contains(['*', '_', '~']))
    {
        cells_of(&markdown)
            .and_then(|cells| {
                let (decided, paired) = decide(&cells, holds)?;
                Some((decided, paired || (addresses && closes_in_address(&cells))))
            })
            .map_or((None, false), |(decided, strands)| (Some(decided), strands))
    } else {
        (Some(Vec::new()), false)
    };
    if !markdown.chars().any(is_marker) {
        return Ok(Written {
            text: markdown,
            strands,
        });
    }
    let mut written = ProjectionBuffer::with_capacity(written_len(&markdown))?;
    let mut at = 0usize;
    let mut characters = markdown.chars();
    while let Some(character) = characters.next() {
        match character {
            LITERAL => {
                written.push(LITERAL)?;
                if let Some(literal) = characters.next() {
                    written.push(literal)?;
                }
            }
            typed @ (TYPED | TYPED_LITERAL) => {
                let held = characters.next().expect("a held character follows");
                match decided
                    .as_ref()
                    .map(|decided| decided.get(at).and_then(Option::as_deref))
                {
                    Some(Some(decision)) => {
                        for character in decision.chars() {
                            push_held(&mut written, character)?;
                        }
                    }
                    // Past the work bound, literal punctuation, whose role nothing proved, is
                    // written in a spelling that reads back as text anywhere.
                    None if typed == TYPED_LITERAL && held == '\\' => written.push_str("\\\\")?,
                    None if MARKERS.contains(&held) || typed == TYPED_LITERAL => {
                        written.push_str(&format!("&#{};", u32::from(held)))?;
                    }
                    _ => push_held(&mut written, held)?,
                }
                at += 1;
            }
            _ => written.push(character)?,
        }
    }
    Ok(Written {
        text: written.into_string(),
        strands,
    })
}

fn push_held(written: &mut ProjectionBuffer, held: char) -> ProjectionResult<()> {
    if matches!(held, '*' | '_') {
        written.push(LITERAL)?;
    }
    written.push(held)
}

pub(super) struct Written {
    pub(super) text: String,
    pub(super) strands: bool,
}

fn closes_in_address(cells: &[Cell]) -> bool {
    let mut open: Vec<&str> = Vec::new();
    for cell in cells {
        let Cell::Opaque { written, .. } = cell else {
            continue;
        };
        if written == "++" || written == "==" {
            match open.iter().position(|delimiter| delimiter == written) {
                Some(at) => {
                    open.remove(at);
                }
                None => open.push(written),
            }
        } else if written.starts_with("](")
            && open.iter().any(|delimiter| written.contains(delimiter))
        {
            return true;
        }
    }
    false
}

fn decide(cells: &[Cell], holds: bool) -> Option<(Vec<Option<String>>, bool)> {
    let mut escaped = vec![false; cells.len()];
    escape_literal_beside_bare(cells, &mut escaped);
    escape_backticks_beside_code(cells, &mut escaped);
    escape_marker_runs(cells, &mut escaped);
    let mut pairing = Pairing::new(cells, escaped);
    let strands = pairing.escape_pairs().ok()?;
    if !holds {
        return Some((Vec::new(), strands));
    }
    let escaped = pairing.escaped;
    let mut decided = Vec::new();
    for (index, cell) in cells.iter().enumerate() {
        let Cell::Held { character, at, .. } = *cell else {
            continue;
        };
        let decision = if escaped[index] {
            format!("&#{};", u32::from(character))
        } else if character == '\\' && escapes_next(cells, &escaped, index) {
            "\\\\".to_owned()
        } else {
            character.to_string()
        };
        if decided.len() <= at {
            decided.resize(at + 1, None);
        }
        decided[at] = Some(decision);
    }
    Some((decided, strands))
}

// Spelling one typed `*`, `_` or backtick as a reference changes how the bare ones beside it
// pair, so where the block shows the same character bare, every typed copy is a reference.
// One touching a formatting delimiter is left to the pairing, as a reference there can end the
// formatting.
fn escape_literal_beside_bare(cells: &[Cell], escaped: &mut [bool]) {
    let mut bare = HashSet::new();
    for cell in cells {
        match *cell {
            Cell::Delimiter(character, _)
            | Cell::Held {
                character,
                literal: false,
                ..
            } => {
                bare.insert(character);
            }
            Cell::Text {
                first: Shown::Character('`'),
                ..
            } => {
                bare.insert('`');
            }
            _ => {}
        }
    }
    let delimits = |index: Option<usize>| {
        matches!(
            index.and_then(|index| cells.get(index)),
            Some(Cell::Delimiter(..))
        )
    };
    for (index, cell) in cells.iter().enumerate() {
        if let Cell::Held {
            character,
            literal: true,
            ..
        } = *cell
        {
            if character != '\\'
                && bare.contains(&character)
                && !delimits(index.checked_sub(1))
                && !delimits(Some(index + 1))
            {
                escaped[index] = true;
            }
        }
    }
}

fn holds_past_cell_limit(markdown: &str) -> bool {
    let mut held = 0usize;
    let mut characters = markdown.chars();
    while let Some(character) = characters.next() {
        match character {
            LITERAL => {
                characters.next();
            }
            TYPED | TYPED_LITERAL => {
                held += 1;
                if held > PAIRING_CELL_LIMIT {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn cells_of(markdown: &str) -> Option<Vec<Cell>> {
    if holds_past_cell_limit(markdown) {
        return None;
    }
    let mut cells = Vec::new();
    let mut scopes: Vec<usize> = Vec::new();
    let mut groups: [Vec<usize>; 2] = Default::default();
    let mut group_count = 0usize;
    let mut tagged: Option<Tag> = None;
    let mut plain = String::new();
    let mut opaque = String::new();
    let mut depth = 0usize;
    let mut at = 0usize;
    let mut characters = markdown.chars();
    while let Some(character) = characters.next() {
        if cells.len() > PAIRING_CELL_LIMIT {
            return None;
        }
        let written = match character {
            typed @ (TYPED | TYPED_LITERAL) => {
                let held = characters.next().expect("a held character follows");
                if depth > 0 {
                    opaque.push(held);
                } else {
                    flush(&mut cells, &mut plain, &mut tagged);
                    cells.push(Cell::Held {
                        character: held,
                        at,
                        literal: typed == TYPED_LITERAL,
                    });
                }
                at += 1;
                continue;
            }
            LITERAL => characters.next(),
            OPAQUE_OPEN => {
                if depth == 0 {
                    flush(&mut cells, &mut plain, &mut tagged);
                }
                depth += 1;
                continue;
            }
            OPAQUE_CLOSE => {
                if depth == 0 {
                    flush(&mut cells, &mut plain, &mut tagged);
                } else {
                    depth -= 1;
                    if depth == 0 {
                        cells.push(Cell::Opaque {
                            written: std::mem::take(&mut opaque),
                            shapes: Default::default(),
                        });
                    }
                }
                continue;
            }
            SCOPE_OPEN | SCOPE_CLOSE | BOLD_OPEN..=ITALIC_CLOSE if depth > 0 => continue,
            BOLD_OPEN..=ITALIC_CLOSE => {
                flush(&mut cells, &mut plain, &mut tagged);
                let open = &mut groups[usize::from(character >= ITALIC_OPEN)];
                let group = if matches!(character, BOLD_OPEN | ITALIC_OPEN) {
                    open.push(group_count);
                    group_count += 1;
                    Some(group_count - 1)
                } else {
                    open.pop()
                };
                tagged = Some(Tag {
                    group,
                    character: None,
                });
                continue;
            }
            SCOPE_OPEN => {
                flush(&mut cells, &mut plain, &mut tagged);
                scopes.push(cells.len());
                cells.push(Cell::Open { close: usize::MAX });
                continue;
            }
            SCOPE_CLOSE => {
                flush(&mut cells, &mut plain, &mut tagged);
                if let Some(open) = scopes.pop() {
                    let close = cells.len();
                    cells[open] = Cell::Open { close };
                    cells.push(Cell::Close);
                }
                continue;
            }
            _ => Some(character),
        };
        if let Some(written) = written {
            if depth > 0 {
                opaque.push(written);
            } else {
                plain.push(written);
            }
        }
    }
    flush(&mut cells, &mut plain, &mut tagged);
    if cells.len() > PAIRING_CELL_LIMIT {
        return None;
    }
    for open in scopes {
        cells[open] = Cell::Close;
    }
    Some(cells)
}

fn reference_len(text: &str) -> Option<usize> {
    let rest = text
        .strip_prefix("&amp;#")
        .or_else(|| text.strip_prefix("&#"))?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    (digits > 0 && rest.as_bytes().get(digits) == Some(&b';'))
        .then(|| text.len() - rest.len() + digits + 1)
}

struct Tag {
    group: Option<usize>,
    character: Option<char>,
}

fn flush(cells: &mut Vec<Cell>, plain: &mut String, tagged: &mut Option<Tag>) {
    let mut tagging = tagged.take();
    let mut rest = plain.as_str();
    while let Some(character) = rest.chars().next() {
        if cells.len() > PAIRING_CELL_LIMIT {
            break;
        }
        let width = if character == '&' {
            reference_len(rest)
        } else if rest.starts_with("\\=") {
            Some(2)
        } else {
            None
        };
        rest = &rest[width.unwrap_or(character.len_utf8())..];
        let shown = if width.is_some() {
            Shown::Reference
        } else {
            Shown::Character(character)
        };
        let delimiter = match shown {
            Shown::Character(delimiter @ ('*' | '_')) => Some(delimiter),
            _ => None,
        };
        match tagging.as_mut() {
            Some(tag)
                if delimiter.is_some()
                    && tag.character.is_none_or(|kept| Some(kept) == delimiter) =>
            {
                tag.character = delimiter;
            }
            _ => tagging = None,
        }
        let joins_run = matches!(shown, Shown::Character(next) if !matches!(next, '*' | '_' | '`'))
            && matches!(
                cells.last(),
                Some(Cell::Text { first: Shown::Character(first), .. }) if *first != '`'
            );
        if joins_run {
            if let Some(Cell::Text { last, .. }) = cells.last_mut() {
                *last = shown;
            }
        } else {
            cells.push(match shown {
                Shown::Character(delimiter @ ('*' | '_')) => {
                    Cell::Delimiter(delimiter, tagging.as_ref().and_then(|tag| tag.group))
                }
                _ => Cell::Text {
                    first: shown,
                    last: shown,
                },
            });
        }
    }
    plain.clear();
}

fn escapes_next(cells: &[Cell], escaped: &[bool], index: usize) -> bool {
    if ends_underline(cells, index) {
        return false;
    }
    match char_after(cells, escaped, index + 1, cells.len()) {
        Some(Shown::Reference) => true,
        // Before a newline, a backslash would make a hard break.
        Some(Shown::Character(next)) => {
            next.is_ascii_punctuation() || next == '\n' || next == PUNCTUATION_PROBE
        }
        None => false,
    }
}

fn ends_underline(cells: &[Cell], index: usize) -> bool {
    matches!(cells.get(index + 1), Some(Cell::Opaque { written, .. }) if written == "++")
        && matches!(cells.get(index + 2), Some(Cell::Close))
}

fn shown(cell: &Cell, escaped: &[bool], index: usize, side: Side) -> Option<Shown> {
    match cell {
        Cell::Text { first, last } => Some(match side {
            Side::First => *first,
            Side::Last => *last,
        }),
        Cell::Delimiter(character, _) => Some(Shown::Character(*character)),
        Cell::Held { character, .. } => Some(if escaped[index] {
            Shown::Reference
        } else {
            Shown::Character(*character)
        }),
        Cell::Opaque { written, .. } => match side {
            Side::First => written.chars().next(),
            Side::Last => written.chars().next_back(),
        }
        .map(Shown::Character),
        Cell::Open { .. } | Cell::Close => None,
    }
}

fn char_after(cells: &[Cell], escaped: &[bool], from: usize, to: usize) -> Option<Shown> {
    (from..to).find_map(|index| shown(&cells[index], escaped, index, Side::First))
}

fn char_before(cells: &[Cell], escaped: &[bool], end: usize) -> Option<Shown> {
    (0..end)
        .rev()
        .find_map(|index| shown(&cells[index], escaped, index, Side::Last))
}

const MARKERS: [char; 3] = ['~', '=', '+'];

struct MarkerRun {
    width: usize,
    typed: Vec<usize>,
    written: bool,
    lexed: bool,
    before: Option<Shown>,
    after: Option<Shown>,
}

fn marker_runs(cells: &[Cell], escaped: &[bool], character: char) -> Vec<MarkerRun> {
    let mut runs: Vec<MarkerRun> = Vec::new();
    let mut open = false;
    let mut previous: Option<Shown> = None;
    let mut push = |shown: Shown, held: Option<usize>, lexed: bool| {
        if shown.is(character) {
            if !open {
                runs.push(MarkerRun {
                    width: 0,
                    typed: Vec::new(),
                    written: false,
                    lexed: true,
                    before: previous,
                    after: None,
                });
                open = true;
            }
            let run = runs.last_mut().expect("an open run");
            run.width += 1;
            match held {
                Some(index) => run.typed.push(index),
                None => run.written = true,
            }
            run.lexed &= lexed;
        } else {
            if open {
                runs.last_mut().expect("an open run").after = Some(shown);
            }
            open = false;
        }
        previous = Some(shown);
    };
    for (index, cell) in cells.iter().enumerate() {
        match cell {
            Cell::Text { first, last } => {
                push(*first, None, true);
                push(*last, None, true);
            }
            Cell::Delimiter(delimiter, _) => push(Shown::Character(*delimiter), None, true),
            Cell::Held {
                character: held, ..
            } => {
                if escaped[index] {
                    push(Shown::Reference, None, true);
                } else {
                    push(Shown::Character(*held), Some(index), true);
                }
            }
            Cell::Opaque { written, .. } => {
                let lexed = written.chars().eq([character, character]);
                for shown in written.chars() {
                    push(Shown::Character(shown), None, lexed);
                }
            }
            Cell::Open { .. } | Cell::Close => {}
        }
    }
    runs
}

fn escape_marker_runs(cells: &[Cell], escaped: &mut [bool]) {
    let filled = |side: Option<Shown>| side.is_some_and(|side| !side.space());
    let escape = |escaped: &mut [bool], run: &MarkerRun| {
        for &index in &run.typed {
            escaped[index] = true;
        }
    };
    for character in MARKERS {
        for run in marker_runs(cells, escaped, character) {
            if run.written || (character == '~' && run.after.is_some_and(|after| after.is('`'))) {
                escape(escaped, &run);
            }
        }
        let runs = marker_runs(cells, escaped, character);
        match character {
            '+' | '=' => {
                let mut next: Option<&MarkerRun> = None;
                for run in runs.iter().filter(|run| run.width >= 2).rev() {
                    let opens = !run.typed.is_empty()
                        && (character == '+'
                            || run.width == 3
                            || (run.width == 2 && filled(run.after)));
                    let pairs = if character == '+' {
                        next.is_some() || run.width >= 5
                    } else {
                        filled(next.and_then(|next| next.before))
                    };
                    if opens && pairs {
                        escape(escaped, run);
                    } else {
                        next = Some(run);
                    }
                }
            }
            _ => {
                let narrow: Vec<&MarkerRun> = runs.iter().filter(|run| run.width <= 2).collect();
                let opens = |run: &MarkerRun| {
                    run.lexed
                        && filled(run.after)
                        && (!run.after.is_some_and(Shown::punctuation)
                            || !filled(run.before)
                            || run.before.is_some_and(Shown::punctuation))
                };
                let mut closers = [0usize; 3];
                let mut openers = [0usize; 3];
                for run in &narrow {
                    if filled(run.before) {
                        closers[run.width] += 1;
                    }
                }
                for run in &narrow {
                    let closes = filled(run.before);
                    if closes {
                        closers[run.width] -= 1;
                    }
                    if (opens(run) && closers[run.width] > 0) || (closes && openers[run.width] > 0)
                    {
                        escape(escaped, run);
                    }
                    if opens(run) {
                        openers[run.width] += 1;
                    }
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
struct Backtick {
    index: usize,
    held: bool,
}

#[derive(Default)]
struct Run {
    backticks: Vec<Backtick>,
    width: usize,
}

struct BacktickShape {
    head: usize,
    inner: Vec<usize>,
    inner_widths: HashSet<usize>,
    tail: usize,
    split: bool,
}

fn backtick_shape(written: &str, escapes: bool) -> BacktickShape {
    let mut inner = Vec::new();
    let (mut head, mut width, mut split) = (0, 0, false);
    let mut characters = written.chars().peekable();
    while let Some(character) = characters.next() {
        if character == '`' {
            width += 1;
            continue;
        }
        if escapes && character == '\\' && characters.peek().is_some_and(char::is_ascii_punctuation)
        {
            characters.next();
        }
        if !split {
            head = width;
        } else if width > 0 {
            inner.push(width);
        }
        split = true;
        width = 0;
    }
    if !split {
        return BacktickShape {
            head: width,
            inner,
            inner_widths: HashSet::new(),
            tail: 0,
            split,
        };
    }
    let inner_widths = inner.iter().copied().collect();
    BacktickShape {
        head,
        inner,
        inner_widths,
        tail: width,
        split,
    }
}

struct Runs {
    found: Vec<Run>,
    run: Run,
    partner: bool,
}

impl Runs {
    fn add(&mut self, index: usize, held: bool, width: usize) {
        self.run.backticks.push(Backtick { index, held });
        self.run.width += width;
    }

    fn end(&mut self) -> bool {
        if self.run.width > 0 {
            let run = std::mem::take(&mut self.run);
            if !self.partner
                || self
                    .found
                    .first()
                    .is_none_or(|first| first.width == run.width)
            {
                self.found.push(run);
            }
        }
        self.partner && self.found.len() > 1
    }
}

fn backtick_runs(
    cells: &[Cell],
    escaped: &[bool],
    from: usize,
    to: usize,
    masking: bool,
    partner: bool,
) -> Vec<Run> {
    let mut runs = Runs {
        found: Vec::new(),
        run: Run::default(),
        partner,
    };
    for index in from..to {
        match &cells[index] {
            Cell::Held { character, .. } => {
                if *character == '`' && !escaped[index] {
                    runs.add(index, true, 1);
                } else if runs.end() {
                    return runs.found;
                }
            }
            Cell::Opaque { written, shapes } => {
                let escapes = masking || !written.starts_with('`');
                let shape =
                    shapes[usize::from(escapes)].get_or_init(|| backtick_shape(written, escapes));
                if shape.head > 0 {
                    runs.add(index, false, shape.head);
                }
                if !shape.split {
                    continue;
                }
                if runs.end() {
                    return runs.found;
                }
                match runs
                    .found
                    .first()
                    .filter(|_| partner)
                    .map(|first| first.width)
                {
                    Some(width) => {
                        if shape.inner_widths.contains(&width) {
                            runs.add(index, false, width);
                            runs.end();
                            return runs.found;
                        }
                    }
                    None => {
                        for &width in &shape.inner {
                            runs.add(index, false, width);
                            if runs.end() {
                                return runs.found;
                            }
                        }
                    }
                }
                if shape.tail > 0 {
                    runs.add(index, false, shape.tail);
                }
            }
            Cell::Text { first, .. } => {
                if first.is('`') {
                    runs.add(index, false, 1);
                } else if runs.end() {
                    return runs.found;
                }
            }
            Cell::Delimiter(..) => {
                if runs.end() {
                    return runs.found;
                }
            }
            Cell::Open { .. } | Cell::Close => {}
        }
    }
    runs.end();
    runs.found
}

fn escape_backticks_beside_code(cells: &[Cell], escaped: &mut [bool]) {
    for Run { backticks, .. } in backtick_runs(cells, escaped, 0, cells.len(), false, false) {
        if backticks.iter().any(|backtick| backtick.held)
            && backticks.iter().any(|backtick| !backtick.held)
        {
            for backtick in backticks.iter().filter(|backtick| backtick.held) {
                escaped[backtick.index] = true;
            }
        }
    }
}

struct PairingTooLong;

type Pairs<T> = Result<T, PairingTooLong>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Flank {
    Open,
    Close,
    Both,
}

struct Match {
    from: usize,
    width: usize,
    end: usize,
}

struct Pairing<'a> {
    cells: &'a [Cell],
    escaped: Vec<bool>,
    consumed: Vec<bool>,
    matched: Vec<(usize, usize, usize)>,
    blockers: Vec<bool>,
    broken: bool,
    work: isize,
}

impl<'a> Pairing<'a> {
    fn new(cells: &'a [Cell], escaped: Vec<bool>) -> Self {
        let work = (cells.len().max(PAIRING_MINIMUM_CELLS) * PAIRING_WORK_PER_CELL)
            .min(PAIRING_WORK_LIMIT);
        Self {
            cells,
            escaped,
            consumed: vec![false; cells.len()],
            matched: Vec::new(),
            blockers: vec![false; cells.len()],
            broken: false,
            work: isize::try_from(work).unwrap_or(isize::MAX),
        }
    }

    fn spend(&mut self, from: usize, to: usize) -> Pairs<()> {
        self.work -= to as isize - from as isize;
        if self.work < 0 {
            Err(PairingTooLong)
        } else {
            Ok(())
        }
    }

    fn delimits(&self, index: usize, character: char) -> bool {
        match self.cells[index] {
            Cell::Delimiter(delimiter, _) => delimiter == character,
            Cell::Held {
                character: held, ..
            } => held == character && !self.escaped[index],
            _ => false,
        }
    }

    fn shown(&self, index: usize, side: Side) -> Option<Shown> {
        shown(&self.cells[index], &self.escaped, index, side)
    }

    fn after(&self, from: usize, to: usize) -> Option<Shown> {
        char_after(self.cells, &self.escaped, from, to)
    }

    fn before(&self, end: usize) -> Option<Shown> {
        char_before(self.cells, &self.escaped, end)
    }

    fn close_of(&self, open: usize) -> usize {
        match self.cells[open] {
            Cell::Open { close } => close,
            _ => unreachable!("a scope opens here"),
        }
    }

    fn inner(&self, open: usize) -> (usize, usize) {
        let close = self.close_of(open);
        let opaque = |index: Option<usize>| {
            matches!(
                index.and_then(|index| self.cells.get(index)),
                Some(Cell::Opaque { .. })
            )
        };
        (
            open + 1 + usize::from(opaque(Some(open + 1))),
            close - usize::from(opaque(close.checked_sub(1))),
        )
    }

    fn is_link(&self, open: usize) -> bool {
        matches!(self.cells.get(open + 1), Some(Cell::Opaque { written, .. }) if written.starts_with('['))
    }

    fn opens_strike(&self, index: usize) -> bool {
        matches!(self.cells.get(index), Some(Cell::Open { .. }))
            && matches!(self.cells.get(index + 1), Some(Cell::Opaque { written, .. }) if written == "~~")
    }

    fn runs(&self, from: usize, to: usize) -> Vec<Run> {
        backtick_runs(self.cells, &self.escaped, from, to, false, false)
    }

    fn code_spans(&self, from: usize, to: usize) -> Vec<Vec<Backtick>> {
        let runs = backtick_runs(self.cells, &self.escaped, from, to, true, false);
        let mut spans = Vec::new();
        let mut at = 0;
        while at + 1 < runs.len() {
            if runs[at].width == runs[at + 1].width {
                spans.push(
                    [
                        runs[at].backticks.as_slice(),
                        runs[at + 1].backticks.as_slice(),
                    ]
                    .concat(),
                );
                at += 1;
            }
            at += 1;
        }
        spans
    }

    fn mask_code_spans(&self, from: usize, to: usize) -> HashSet<usize> {
        let mut hidden = HashSet::new();
        for span in self.code_spans(from, to) {
            let last = span.last().expect("a span holds a backtick").index;
            hidden.extend(span[0].index..=last);
        }
        hidden
    }

    fn backticks_hiding_loose(&self) -> Vec<usize> {
        let mut loose_before = vec![0];
        for (index, cell) in self.cells.iter().enumerate() {
            let loose = matches!(cell, Cell::Delimiter(..)) && !self.consumed[index];
            loose_before.push(loose_before[index] + usize::from(loose));
        }
        self.code_spans(0, self.cells.len())
            .into_iter()
            .filter(|span| {
                let last = span.last().expect("a span holds a backtick").index;
                loose_before[last] > loose_before[span[0].index + 1]
            })
            .flatten()
            .filter_map(|backtick| backtick.held.then_some(backtick.index))
            .collect()
    }

    fn past_orphan_in_strong(
        &self,
        from: usize,
        to: usize,
        character: char,
        masked: &HashSet<usize>,
    ) -> usize {
        let strong = if character == '*' { '_' } else { '*' };
        let mut index = from;
        let plain = |index: &mut usize| {
            while *index < to
                && (masked.contains(index)
                    || (!self.delimits(*index, '*') && !self.delimits(*index, '_')))
            {
                *index = match self.cells[*index] {
                    Cell::Open { close } if close < to && self.is_link(*index) => close + 1,
                    _ => *index + 1,
                };
            }
        };
        let pair = |index: usize| {
            index + 1 < to && self.delimits(index, strong) && self.delimits(index + 1, strong)
        };
        plain(&mut index);
        if !pair(index) {
            return from;
        }
        index += 2;
        plain(&mut index);
        if !(index < to && self.delimits(index, character)) {
            return from;
        }
        index += 1;
        plain(&mut index);
        if pair(index) {
            index
        } else {
            from
        }
    }

    fn classify(star: bool, before: Option<Shown>, after: Option<Shown>) -> Option<Flank> {
        let punctuation = |shown: Shown| shown.punctuation() && !(star && shown.is('~'));
        let space_after = after.is_none_or(Shown::space);
        let Some(before) = before.filter(|before| !before.space()) else {
            return (!space_after).then_some(Flank::Open);
        };
        if punctuation(before) {
            if space_after {
                return Some(Flank::Close);
            }
            return Some(if after.is_some_and(punctuation) {
                Flank::Both
            } else {
                Flank::Open
            });
        }
        if space_after || after.is_some_and(punctuation) {
            return Some(Flank::Close);
        }
        star.then_some(Flank::Both)
    }

    fn em_strong(
        &mut self,
        from: usize,
        to: usize,
        before: Option<Shown>,
        masked: &HashSet<usize>,
    ) -> Pairs<Option<Match>> {
        let Some(Shown::Character(character)) = self.shown(from, Side::First) else {
            unreachable!("a delimiter opens here");
        };
        let star = character == '*';
        let mut end = from;
        while end < to && self.delimits(end, character) {
            end += 1;
        }
        self.spend(from, end)?;
        let length = end - from;
        let Some(after) = self.after(end, to).filter(|after| !after.space()) else {
            return Ok(None);
        };
        let punctuation_after = after.punctuation() && !after.is('~');
        if !star
            && !punctuation_after
            && before
                .and_then(Shown::character)
                .is_some_and(is_letter_or_number)
        {
            return Ok(None);
        }
        if punctuation_after
            && before.is_some_and(|before| {
                before.is('*') || before.is('_') || !(before.space() || before.punctuation())
            })
        {
            return Ok(None);
        }
        let mut open = length as isize;
        let mut middle = 0isize;
        let mut index = self.past_orphan_in_strong(end, to, character, masked);
        let mut found = None;
        while index < to && found.is_none() {
            if let Cell::Open { close } = self.cells[index] {
                if close < to && self.is_link(index) {
                    index = close + 1;
                    continue;
                }
            }
            if masked.contains(&index) || !self.delimits(index, character) {
                index += 1;
                continue;
            }
            let start = index;
            while index < to && !masked.contains(&index) && self.delimits(index, character) {
                index += 1;
            }
            let size = (index - start) as isize;
            let kind = Self::classify(star, self.before(start), self.after(index, to));
            match kind {
                None => continue,
                Some(Flank::Open) => {
                    open += size;
                    continue;
                }
                Some(Flank::Both) if length % 3 != 0 && (length as isize + size) % 3 == 0 => {
                    middle += size;
                    continue;
                }
                _ => {}
            }
            open -= size;
            if open > 0 {
                continue;
            }
            let used = size.min(size + open + middle);
            found = Some(Match {
                from,
                width: if (length as isize).min(used) % 2 != 0 {
                    1
                } else {
                    2
                },
                end: (start as isize + used) as usize,
            });
        }
        self.spend(end, index)?;
        Ok(found)
    }

    fn letter(shown: Option<Shown>) -> bool {
        shown.is_some_and(|shown| !shown.space() && !shown.punctuation())
    }

    fn strike_forms(
        &mut self,
        open: usize,
        to: usize,
        before: Option<Shown>,
        masked: &HashSet<usize>,
    ) -> bool {
        let close = self.close_of(open);
        if masked.contains(&(close - 1)) {
            return false;
        }
        let first = self.after(open + 2, close - 1);
        let last = self.before(close - 1);
        let next = self.after(close + 1, to);
        let opens = first.is_some_and(|first| !first.space() && !first.is('~'))
            && (Self::letter(first)
                || before.is_none()
                || (!Self::letter(before)
                    && before.is_some_and(|before| !before.is('*') && !before.is('_'))));
        let closes = Self::letter(last)
            || (last.is_some_and(|last| !last.space() && !last.is('~')) && !Self::letter(next));
        if opens && closes {
            return true;
        }
        self.broken = true;
        let around = [
            open.checked_sub(1),
            Some(open + 2),
            close.checked_sub(2),
            Some(close + 1),
        ];
        for at in around.into_iter().flatten() {
            if let Some(Cell::Held { character, .. }) = self.cells.get(at) {
                if *character != '\\' && self.delimits(at, *character) {
                    self.blockers[at] = true;
                }
            }
        }
        false
    }

    fn hold_label_backticks(&mut self, from: usize, to: usize) {
        let runs = self.runs(from, to);
        let Some(last) = runs.last() else {
            return;
        };
        if runs.len() % 2 == 0 {
            return;
        }
        let end = last.backticks.last().expect("a run holds a backtick").index;
        let at_end = self.after(end + 1, to).is_none()
            && self.shown(end, Side::Last) == Some(Shown::Character('`'));
        if last.width >= 2 && at_end {
            return;
        }
        if let Some(held) = runs
            .iter()
            .find(|run| run.backticks.iter().all(|backtick| backtick.held))
        {
            for backtick in &held.backticks {
                self.blockers[backtick.index] = true;
            }
        }
    }

    fn lex(&mut self, from: usize, to: usize) -> Pairs<()> {
        self.spend(from, to)?;
        let masked = self.mask_code_spans(from, to);
        let mut before: Option<Shown> = None;
        let mut index = from;
        while index < to {
            match self.cells[index] {
                Cell::Open { close } => {
                    self.broken |= close >= to;
                    if close < to
                        && (!self.opens_strike(index)
                            || self.strike_forms(index, to, before, &masked))
                    {
                        let (inner_from, inner_to) = self.inner(index);
                        self.lex(inner_from, inner_to)?;
                        if self.is_link(index) {
                            self.hold_label_backticks(inner_from, inner_to);
                        }
                        before = None;
                        index = close + 1;
                    } else {
                        index += 1;
                    }
                    continue;
                }
                Cell::Close => {
                    self.broken = true;
                    index += 1;
                    continue;
                }
                Cell::Opaque { .. } => {
                    before = None;
                    index += 1;
                    continue;
                }
                _ => {}
            }
            let shown = self
                .shown(index, Side::First)
                .expect("text shows a character");
            if matches!(self.cells[index], Cell::Held { .. }) && shown.is('`') {
                let found = backtick_runs(self.cells, &self.escaped, index, to, false, true);
                let run = &found[0].backticks;
                let partner = found.get(1).map(|partner| &partner.backticks);
                let reach = partner.map_or(to, |partner| {
                    partner.last().expect("a run holds a backtick").index + 1
                });
                self.spend(index, reach)?;
                let run_end = run.last().expect("a run holds a backtick").index;
                if partner.is_some() {
                    for backtick in run {
                        self.consumed[backtick.index] = true;
                    }
                } else if self.opens_strike(run_end + 1) {
                    for backtick in run {
                        self.blockers[backtick.index] = true;
                    }
                }
                before = if partner.is_some() { None } else { Some(shown) };
                index = partner.map_or(run_end, |partner| {
                    partner.last().expect("a run holds a backtick").index
                }) + 1;
                continue;
            }
            if let Shown::Character(character @ ('*' | '_')) = shown {
                if self.delimits(index, character) {
                    if let Some(found) = self.em_strong(index, to, before, &masked)? {
                        for offset in 0..found.width {
                            self.consumed[found.from + offset] = true;
                            self.consumed[found.end - 1 - offset] = true;
                        }
                        self.matched.push((found.from, found.width, found.end));
                        self.lex(found.from + found.width, found.end - found.width)?;
                        before = None;
                        index = found.end;
                        continue;
                    }
                }
            }
            let last = self
                .shown(index, Side::Last)
                .expect("text shows a character");
            if !last.is('_') {
                before = Some(last);
            }
            index += 1;
        }
        Ok(())
    }

    fn escape_run(&mut self, index: usize) {
        let Cell::Held { character, .. } = self.cells[index] else {
            return;
        };
        let held_delimiter = |pairing: &Self, at: usize| {
            matches!(pairing.cells[at], Cell::Held { .. }) && pairing.delimits(at, character)
        };
        let mut from = index;
        while from > 0 && held_delimiter(self, from - 1) {
            from -= 1;
        }
        let mut at = from;
        while at < self.cells.len() && held_delimiter(self, at) {
            self.escaped[at] = true;
            at += 1;
        }
    }

    fn mispaired(&self) -> bool {
        let mut runs = vec![0; self.cells.len()];
        let mut groups: HashMap<usize, (usize, Option<usize>, usize)> = HashMap::new();
        let mut run = None;
        let mut previous = None;
        for (index, cell) in self.cells.iter().enumerate() {
            let Cell::Delimiter(character, group) = *cell else {
                previous = None;
                continue;
            };
            if previous != Some(character) {
                run = Some(run.map_or(0, |run| run + 1));
            }
            previous = Some(character);
            let run = run.expect("a delimiter starts a run");
            runs[index] = run;
            let Some(group) = group else {
                continue;
            };
            let (open, close, width) = groups.entry(group).or_insert((run, None, 0));
            if *open == run {
                *width += 1;
            } else {
                *close = Some(run);
            }
        }
        let mut counts: HashMap<(usize, usize, usize), isize> = HashMap::new();
        for &(open, close, width) in groups.values() {
            if let Some(close) = close {
                *counts.entry((open, close, width)).or_default() += 1;
            }
        }
        for &(from, width, end) in &self.matched {
            *counts
                .entry((runs[from], runs[end - 1], width))
                .or_default() -= 1;
        }
        counts.values().any(|&count| count != 0)
    }

    fn escape_pairs(&mut self) -> Pairs<bool> {
        let cells = self.cells;
        loop {
            self.consumed.fill(false);
            self.matched.clear();
            self.blockers.fill(false);
            self.broken = false;
            self.lex(0, cells.len())?;
            let taken: Vec<usize> = (0..cells.len())
                .filter(|&index| matches!(cells[index], Cell::Held { .. }) && self.consumed[index])
                .collect();
            for &index in &taken {
                self.escape_run(index);
            }
            if !taken.is_empty() {
                continue;
            }
            let stranded: Vec<char> = ['*', '_']
                .into_iter()
                .filter(|&character| {
                    cells.iter().enumerate().any(|(index, cell)| {
                        matches!(cell, Cell::Delimiter(delimiter, _) if *delimiter == character)
                            && !self.consumed[index]
                    })
                })
                .collect();
            let beside_delimiter = |index: usize| {
                !stranded.is_empty()
                    && (index
                        .checked_sub(1)
                        .is_some_and(|before| matches!(cells[before], Cell::Delimiter(..)))
                        || matches!(cells.get(index + 1), Some(Cell::Delimiter(..))))
            };
            let mut blocking: Vec<usize> = (0..cells.len())
                .filter(|&index| {
                    let Cell::Held { character, .. } = cells[index] else {
                        return false;
                    };
                    if character == '\\' || !self.delimits(index, character) {
                        return false;
                    }
                    if beside_delimiter(index) || self.blockers[index] {
                        return true;
                    }
                    if !stranded.contains(&character) {
                        return false;
                    }
                    Self::classify(
                        character == '*',
                        self.before(index),
                        self.after(index + 1, cells.len()),
                    )
                    .is_some()
                })
                .collect();
            if blocking.is_empty() && !stranded.is_empty() {
                blocking = self.backticks_hiding_loose();
            }
            for &index in &blocking {
                self.escape_run(index);
            }
            if blocking.is_empty() {
                return Ok(!stranded.is_empty() || self.broken || self.mispaired());
            }
        }
    }
}
