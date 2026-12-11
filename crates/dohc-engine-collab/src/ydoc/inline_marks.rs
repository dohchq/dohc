use std::cell::{OnceCell, RefCell};
use std::collections::BTreeMap;

use super::held_characters::{
    escape_markers, is_letter_number_or_mark, is_punctuation, resolved, write_held_characters,
    written_len, BOLD_CLOSE, BOLD_OPEN, ITALIC_CLOSE, ITALIC_OPEN, LITERAL, OPAQUE_CLOSE,
    OPAQUE_OPEN, SCOPE_CLOSE, SCOPE_OPEN, TYPED, TYPED_LITERAL,
};
use super::{
    active_mark, checked_projection_len, contains_same_mark, is_js_whitespace, js_value_string,
    remove_active, set_active, split_leading_js_whitespace, split_trailing_js_whitespace, MarkKind,
    MarkdownMark, ProjectionBuffer, ProjectionResult,
};

pub(super) enum Piece {
    Text {
        text: String,
        marks: Vec<MarkdownMark>,
    },
    Node {
        rendered: String,
        hard_break: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Markdown,
    Underscore,
}

fn flanking(kind: MarkKind) -> bool {
    matches!(kind, MarkKind::Bold | MarkKind::Italic | MarkKind::Strike)
}

fn starred(kind: MarkKind) -> bool {
    matches!(kind, MarkKind::Bold | MarkKind::Italic)
}

fn loose(character: char) -> bool {
    is_js_whitespace(character)
        || matches!(
            character,
            '!'..=')' | '+'..='/' | ':'..='@' | '['..='^' | '`' | '{'..='}'
        )
}

fn loose_before(written: &str) -> bool {
    let Some(last) = written.chars().next_back() else {
        return true;
    };
    if let Some(body) = written.strip_suffix(';') {
        let digits = body.bytes().rev().take_while(u8::is_ascii_digit).count();
        if digits > 0 && body[..body.len() - digits].ends_with('#') {
            return false;
        }
    }
    loose(last)
}

fn loose_after(written: &str) -> bool {
    let Some(first) = written.chars().next() else {
        return true;
    };
    if written.starts_with("&#") || written.starts_with("&amp;#") {
        return false;
    }
    loose(first)
}

fn ends_with_escape(text: &str) -> bool {
    let mut end = text.chars().rev();
    end.next() == Some(OPAQUE_CLOSE)
        && end
            .next()
            .is_some_and(|character| character.is_ascii_punctuation())
        && end.next() == Some('\\')
        && end.next() == Some(OPAQUE_OPEN)
}

fn delimiter(kind: MarkKind) -> &'static str {
    match kind {
        MarkKind::Link => "[",
        MarkKind::Highlight => "==",
        MarkKind::Bold => "**",
        MarkKind::Italic => "*",
        MarkKind::Strike => "~~",
        MarkKind::Underline => "++",
        MarkKind::Code => unreachable!("inline code marks are rendered before mark serialization"),
        MarkKind::LiteralPunctuation => {
            unreachable!("literal punctuation is held before mark serialization")
        }
    }
}

fn tagged(kind: MarkKind, opens: bool, written: &str) -> String {
    let tag = match (kind, opens) {
        (MarkKind::Bold, true) => Some(BOLD_OPEN),
        (MarkKind::Bold, false) => Some(BOLD_CLOSE),
        (MarkKind::Italic, true) => Some(ITALIC_OPEN),
        (MarkKind::Italic, false) => Some(ITALIC_CLOSE),
        _ => None,
    };
    tag.into_iter().chain(written.chars()).collect()
}

fn underscores(kind: MarkKind) -> &'static str {
    match kind {
        MarkKind::Bold => "__",
        MarkKind::Italic => "_",
        _ => "",
    }
}

fn opening(mark: &MarkdownMark, mode: Mode) -> String {
    match mode {
        Mode::Underscore => tagged(mark.kind, true, underscores(mark.kind)),
        Mode::Markdown if starred(mark.kind) => tagged(mark.kind, true, delimiter(mark.kind)),
        Mode::Markdown => format!(
            "{SCOPE_OPEN}{OPAQUE_OPEN}{}{OPAQUE_CLOSE}",
            delimiter(mark.kind)
        ),
    }
}

fn closing(mark: &MarkdownMark, mode: Mode) -> String {
    match mode {
        Mode::Underscore => tagged(mark.kind, false, underscores(mark.kind)),
        Mode::Markdown if starred(mark.kind) => tagged(mark.kind, false, delimiter(mark.kind)),
        Mode::Markdown => {
            let written = if mark.kind == MarkKind::Link {
                let attribute = |key: &str| {
                    mark.attrs
                        .as_object()
                        .and_then(|attrs| attrs.get(key))
                        .map(js_value_string)
                        .unwrap_or_default()
                };
                let (href, title) = (attribute("href"), attribute("title"));
                let href = escape_markers(link_destination(&href));
                if title.is_empty() {
                    format!("]({href})")
                } else {
                    let href = if href.is_empty() { "<>".into() } else { href };
                    format!("]({href} \"{}\")", escape_markers(link_title(&title)))
                }
            } else {
                delimiter(mark.kind).to_owned()
            };
            format!("{OPAQUE_OPEN}{written}{OPAQUE_CLOSE}{SCOPE_CLOSE}")
        }
    }
}

fn escape_backslashes(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    let mut characters = value.chars().peekable();
    while let Some(character) = characters.next() {
        escaped.push(character);
        if character == '\\' && characters.peek().is_none_or(|&next| is_punctuation(next)) {
            escaped.push('\\');
        }
    }
    escaped
}

fn nests_once(value: &str) -> bool {
    let mut depth = 0i32;
    let mut characters = value.chars().peekable();
    while let Some(character) = characters.next() {
        match character {
            '\\' => {
                characters.next();
            }
            '(' => depth += 1,
            ')' => depth -= 1,
            _ => {}
        }
        if !(0..=1).contains(&depth) {
            return false;
        }
    }
    depth == 0
}

fn escape_characters(value: &str, escaped: &[char]) -> String {
    let mut written = String::with_capacity(value.len());
    for character in value.chars() {
        if escaped.contains(&character) {
            written.push('\\');
        }
        written.push(character);
    }
    written
}

fn escape_parentheses(value: String) -> String {
    if nests_once(&value) {
        value
    } else {
        escape_characters(&value, &['(', ')'])
    }
}

pub(super) fn link_destination(href: &str) -> String {
    let escaped = escape_parentheses(escape_backslashes(href));
    if escaped.chars().any(|character| character <= ' ') {
        format!("<{}>", escape_characters(&escaped, &['<', '>']))
    } else if escaped.starts_with('<') {
        format!("\\{escaped}")
    } else {
        escaped
    }
}

fn link_title(title: &str) -> String {
    escape_parentheses(escape_characters(&escape_backslashes(title), &['"']))
}

fn marks_after(pieces: &[Piece], index: usize) -> Option<&[MarkdownMark]> {
    pieces.get(index + 1).map(|piece| match piece {
        Piece::Text { marks, .. } => marks.as_slice(),
        Piece::Node { .. } => &[],
    })
}

fn by_kind(marks: &[MarkdownMark]) -> Vec<MarkdownMark> {
    let mut current = Vec::with_capacity(marks.len());
    for mark in marks {
        set_active(&mut current, mark.clone());
    }
    current
}

fn marks_to_open(
    active: &[MarkdownMark],
    current: &[MarkdownMark],
    next: Option<&[MarkdownMark]>,
) -> Vec<MarkdownMark> {
    let to_open: Vec<MarkdownMark> = current
        .iter()
        .filter(|mark| active_mark(active, mark.kind).is_none_or(|open| open != *mark))
        .cloned()
        .collect();
    if to_open.len() <= 1 {
        return to_open;
    }
    let inner_first =
        |left: &MarkdownMark, right: &MarkdownMark| right.kind.rank().cmp(&left.kind.rank());
    let (mut ending, mut continuing): (Vec<_>, Vec<_>) = to_open
        .into_iter()
        .partition(|mark| !next.is_some_and(|next| contains_same_mark(next, mark)));
    ending.sort_by(inner_first);
    continuing.sort_by(inner_first);
    ending.extend(continuing);
    ending
}

fn marks_to_close_at_end(
    active: &[MarkdownMark],
    current: &[MarkdownMark],
    next: Option<&[MarkdownMark]>,
) -> Vec<MarkKind> {
    if let Some(next) = next.filter(|next| !next.is_empty()) {
        if next.len() == current.len() && next.iter().all(|mark| contains_same_mark(current, mark))
        {
            return Vec::new();
        }
        return active
            .iter()
            .rev()
            .filter(|mark| !contains_same_mark(next, mark))
            .map(|mark| mark.kind)
            .collect();
    }
    active.iter().rev().map(|mark| mark.kind).collect()
}

struct Writer<'p> {
    pieces: &'p [Piece],
    result: Vec<String>,
    written: usize,
    tails: Vec<OnceCell<String>>,
    active: Vec<MarkdownMark>,
    modes: BTreeMap<MarkKind, Mode>,
    bold_opened_with_italic: bool,
    ends: RefCell<Vec<(usize, usize, MarkdownMark)>>,
    plain: bool,
    tangled: bool,
}

impl Writer<'_> {
    fn mode(&self, kind: MarkKind) -> Mode {
        self.modes.get(&kind).copied().unwrap_or(Mode::Markdown)
    }

    fn push(&mut self, text: String) -> ProjectionResult<()> {
        self.written = checked_projection_len(self.written, written_len(&text))?;
        self.result.push(text);
        self.tails.push(OnceCell::new());
        Ok(())
    }

    fn close_before_trailing_whitespace(&mut self, closings: &str) -> ProjectionResult<()> {
        let Some(last) = self.result.last_mut() else {
            return Ok(());
        };
        self.written = checked_projection_len(self.written, written_len(closings))?;
        let written = {
            let (body, spaces) = split_trailing_js_whitespace(last);
            format!("{body}{closings}{spaces}")
        };
        *last = written;
        if let Some(tail) = self.tails.last_mut() {
            *tail = OnceCell::new();
        }
        Ok(())
    }

    fn written_end(&self) -> String {
        let mut tails = Vec::new();
        let mut length = 0usize;
        for at in (0..self.result.len()).rev() {
            if length >= 64 {
                break;
            }
            let tail = self.tails[at].get_or_init(|| {
                let written = resolved(&self.result[at]);
                let start = written
                    .char_indices()
                    .rev()
                    .nth(255)
                    .map_or(0, |(start, _)| start);
                written[start..].to_owned()
            });
            length += tail.chars().count();
            tails.push(tail.as_str());
        }
        tails.into_iter().rev().collect()
    }

    fn end_of(&self, index: usize, mark: &MarkdownMark) -> usize {
        let mut ends = self.ends.borrow_mut();
        if let Some(&(_, end, _)) = ends.iter().find(|(from, end, known)| {
            known.kind == mark.kind && *from <= index && index <= *end && known == mark
        }) {
            return end;
        }
        let mut end = index;
        while let Some(Piece::Text { marks, .. }) = self.pieces.get(end + 1) {
            if !contains_same_mark(marks, mark) {
                break;
            }
            end += 1;
        }
        ends.retain(|(_, _, known)| known.kind != mark.kind);
        ends.push((index, end, mark.clone()));
        end
    }

    fn loose_after_run(&self, end: usize) -> bool {
        let Piece::Text { text, marks } = &self.pieces[end] else {
            unreachable!("a run ends with text");
        };
        if text.chars().next_back().is_some_and(is_js_whitespace) {
            return true;
        }
        let Some(after) = self.pieces.get(end + 1) else {
            return true;
        };
        let Piece::Text {
            text: after_text,
            marks: after_marks,
        } = after
        else {
            return matches!(
                after,
                Piece::Node {
                    hard_break: true,
                    ..
                }
            );
        };
        let cut = after_text
            .char_indices()
            .nth(256)
            .map_or(after_text.len(), |(cut, _)| cut);
        let head = resolved(&after_text[..cut]);
        if head.chars().next().is_some_and(is_js_whitespace) {
            return true;
        }
        let mut opens = after_marks
            .iter()
            .filter(|mark| !contains_same_mark(marks, mark))
            .peekable();
        if opens.peek().is_some() {
            return !opens.any(|mark| flanking(mark.kind));
        }
        loose_after(&head)
    }

    fn nest_flanking_inside(
        &self,
        index: usize,
        to_open: Vec<MarkdownMark>,
        before: &dyn Fn() -> bool,
    ) -> Vec<MarkdownMark> {
        let order: Vec<&MarkdownMark> = to_open.iter().rev().collect();
        let tight = order.iter().enumerate().any(|(at, mark)| {
            if !flanking(mark.kind) {
                return false;
            }
            let inside: Vec<&MarkdownMark> = order[at + 1..]
                .iter()
                .copied()
                .filter(|other| !flanking(other.kind))
                .collect();
            if inside.is_empty() {
                return false;
            }
            if at == 0 && !before() {
                return true;
            }
            let end = self.end_of(index, mark);
            if !inside.iter().any(|other| self.end_of(index, other) == end) {
                return false;
            }
            if self
                .active
                .iter()
                .chain(order[..at].iter().copied())
                .any(|other| self.end_of(index, other) == end)
            {
                return mark.kind == MarkKind::Italic
                    && self.bold_opened_with_italic
                    && active_mark(&self.active, MarkKind::Bold)
                        .is_some_and(|bold| self.end_of(index, bold) == end);
            }
            !self.loose_after_run(end)
        });
        if !tight {
            return to_open;
        }
        let mut nested: Vec<MarkdownMark> = order
            .iter()
            .filter(|mark| !flanking(mark.kind))
            .chain(order.iter().filter(|mark| flanking(mark.kind)))
            .map(|mark| (*mark).clone())
            .collect();
        nested.reverse();
        nested
    }

    fn reopens_outside(&self, index: usize, to_open: &[MarkdownMark]) -> Vec<MarkKind> {
        let opening: Vec<&MarkdownMark> =
            to_open.iter().filter(|mark| !flanking(mark.kind)).collect();
        if opening.is_empty()
            || self
                .result
                .last()
                .is_none_or(|last| last.chars().all(is_js_whitespace))
        {
            return Vec::new();
        }
        let at = self.active.iter().enumerate().position(|(at, mark)| {
            if !flanking(mark.kind) {
                return false;
            }
            let end = self.end_of(index, mark);
            if !opening.iter().any(|other| self.end_of(index, other) == end) {
                return false;
            }
            if self.active[..at]
                .iter()
                .any(|other| self.end_of(index, other) == end)
            {
                return false;
            }
            !self.loose_after_run(end)
        });
        at.map_or_else(Vec::new, |at| {
            self.active[at..]
                .iter()
                .rev()
                .map(|mark| mark.kind)
                .collect()
        })
    }

    fn closes_with(&mut self, closing: &[MarkKind]) -> Vec<MarkKind> {
        let order: Vec<MarkKind> = self.active.iter().map(|mark| mark.kind).collect();
        let position = |kind: &MarkKind| order.iter().position(|active| active == kind);
        let Some(from) = closing.iter().filter_map(position).min() else {
            return Vec::new();
        };
        let inner = &order[from..];
        let keeps = inner.iter().any(|kind| !closing.contains(kind));
        self.tangled |= inner
            .iter()
            .any(|kind| !closing.contains(kind) && !starred(*kind));
        let mut closes = if !self.plain && keeps && inner.iter().any(|kind| !starred(*kind)) {
            inner.to_vec()
        } else {
            closing.to_vec()
        };
        closes.sort_by_key(|kind| std::cmp::Reverse(position(kind)));
        closes
    }

    fn note_run(&mut self, opened: &[MarkdownMark]) {
        let Some(at) = opened.iter().position(|mark| mark.kind == MarkKind::Bold) else {
            return;
        };
        self.bold_opened_with_italic = self.modes.get(&MarkKind::Bold) == Some(&Mode::Markdown)
            && at
                .checked_sub(1)
                .is_some_and(|before| opened[before].kind == MarkKind::Italic);
    }

    fn close(&mut self, kind: MarkKind, current: &[MarkdownMark], active_first: bool) -> String {
        let (first, second) = if active_first {
            (self.active.as_slice(), current)
        } else {
            (current, self.active.as_slice())
        };
        let written = active_mark(first, kind)
            .or_else(|| active_mark(second, kind))
            .map(|mark| closing(mark, self.mode(kind)))
            .unwrap_or_default();
        remove_active(&mut self.active, kind);
        self.modes.remove(&kind);
        written
    }
}

pub(super) fn write_inline(pieces: &[Piece]) -> ProjectionResult<String> {
    Ok(resolved(&spell_mark_neighbours(choose_inline(pieces)?)))
}

fn choose_inline(pieces: &[Piece]) -> ProjectionResult<String> {
    let layered = pieces
        .iter()
        .any(|piece| matches!(piece, Piece::Text { marks, .. } if marks.len() > 1));
    let plain = if layered {
        write_marks(pieces, true)?
    } else {
        None
    };
    let nested = write_marks(pieces, false)?.expect("the nested order always writes");
    if let Some(plain) = plain.as_ref().filter(|plain| **plain != nested) {
        let kept = write_held_characters(plain.clone(), true)?;
        if !kept.strands {
            return Ok(kept.text);
        }
    }
    if !layered {
        return Ok(write_held_characters(nested, false)?.text);
    }
    let kept = write_held_characters(nested.clone(), true)?;
    if !kept.strands {
        return Ok(kept.text);
    }
    let Ok(flat) = write_flat(pieces) else {
        return Ok(kept.text);
    };
    if flat == nested || plain.as_ref() == Some(&flat) {
        return Ok(kept.text);
    }
    match write_held_characters(flat, true) {
        Ok(written) if !written.strands => Ok(written.text),
        _ => Ok(kept.text),
    }
}

const FLAT_ORDER: [MarkKind; 6] = [
    MarkKind::Link,
    MarkKind::Highlight,
    MarkKind::Underline,
    MarkKind::Bold,
    MarkKind::Italic,
    MarkKind::Strike,
];

fn write_flat(pieces: &[Piece]) -> ProjectionResult<String> {
    let mut result: Vec<String> = Vec::with_capacity(pieces.len());
    let mut stack: Vec<(MarkdownMark, Mode)> = Vec::new();
    let close_to =
        |result: &mut Vec<String>, stack: &mut Vec<(MarkdownMark, Mode)>, keep: usize| {
            if stack.len() <= keep {
                return;
            }
            let mut closers = String::new();
            while stack.len() > keep {
                let (mark, mode) = stack.pop().expect("the stack is past the kept marks");
                closers.push_str(&closing(&mark, mode));
            }
            let last = result.pop().unwrap_or_default();
            let (body, spaces) = split_trailing_js_whitespace(&last);
            result.push(format!("{body}{closers}{spaces}"));
        };
    for piece in pieces {
        let (text, marks) = match piece {
            Piece::Node { rendered, .. } => {
                close_to(&mut result, &mut stack, 0);
                result.push(format!("{OPAQUE_OPEN}{rendered}{OPAQUE_CLOSE}"));
                continue;
            }
            Piece::Text { text, marks } => (text, marks),
        };
        let current = by_kind(marks);
        let wanted: Vec<MarkdownMark> = FLAT_ORDER
            .iter()
            .filter_map(|kind| active_mark(&current, *kind).cloned())
            .collect();
        let keep = stack
            .iter()
            .zip(&wanted)
            .take_while(|((open, _), mark)| !flanking(mark.kind) && open == *mark)
            .count();
        let same = stack.len() == wanted.len()
            && stack
                .iter()
                .zip(&wanted)
                .all(|((open, _), mark)| open == mark);
        if text.chars().all(is_js_whitespace) {
            if !same {
                close_to(&mut result, &mut stack, keep);
            }
            result.push(text.clone());
            continue;
        }
        if same {
            result.push(text.clone());
            continue;
        }
        close_to(&mut result, &mut stack, keep);
        let (leading, rest) = split_leading_js_whitespace(text);
        let mut before = leading.chars().next_back().or_else(|| {
            result
                .iter()
                .rev()
                .find_map(|written| resolved(written).chars().next_back())
        });
        let mut openers = String::new();
        let mut first = true;
        for mark in &wanted[keep..] {
            let mode = if first && starred(mark.kind) && before == Some('*') {
                Mode::Underscore
            } else {
                Mode::Markdown
            };
            if starred(mark.kind) {
                first = false;
            }
            let written = opening(mark, mode);
            before = resolved(&written).chars().next_back().or(before);
            openers.push_str(&written);
            stack.push((mark.clone(), mode));
        }
        result.push(format!("{leading}{openers}{rest}"));
    }
    close_to(&mut result, &mut stack, 0);
    let mut joined = ProjectionBuffer::new();
    for text in &result {
        joined.push_str(text)?;
    }
    Ok(joined.into_string())
}

fn write_marks(pieces: &[Piece], plain: bool) -> ProjectionResult<Option<String>> {
    let mut writer = Writer {
        pieces,
        result: Vec::with_capacity(pieces.len()),
        written: 0,
        tails: Vec::with_capacity(pieces.len()),
        active: Vec::new(),
        modes: BTreeMap::new(),
        bold_opened_with_italic: false,
        ends: RefCell::new(Vec::new()),
        plain,
        tangled: false,
    };
    let mut loose_edge = Some(true);
    let mut reopened: Vec<MarkKind> = Vec::new();
    for (index, piece) in pieces.iter().enumerate() {
        let next = marks_after(pieces, index);
        let (source, marks) = match piece {
            Piece::Node { rendered, .. } => {
                let mut written = String::new();
                for mark in writer.active.iter().rev() {
                    written.push_str(&closing(mark, writer.mode(mark.kind)));
                }
                writer.active.clear();
                writer.modes.clear();
                written.push(OPAQUE_OPEN);
                written.push_str(rendered);
                written.push(OPAQUE_CLOSE);
                writer.push(written)?;
                loose_edge = Some(true);
                continue;
            }
            Piece::Text { text, marks } => (text, marks),
        };
        let reopening = std::mem::take(&mut reopened);
        if writer.active.is_empty() && marks.is_empty() {
            loose_edge = ends_with_escape(source).then_some(true);
            writer.push(source.clone())?;
            continue;
        }
        let current = by_kind(marks);
        let to_close: Vec<MarkKind> = current
            .iter()
            .filter(|mark| next.is_none_or(|next| !contains_same_mark(next, mark)))
            .map(|mark| mark.kind)
            .collect();
        let blank = source.chars().all(is_js_whitespace);
        let mut reopens_here = false;
        if !blank && !plain {
            let to_open = marks_to_open(&writer.active, &current, next);
            let mut closings = String::new();
            for kind in writer.reopens_outside(index, &to_open) {
                closings.push_str(&writer.close(kind, &current, true));
            }
            if !closings.is_empty() {
                writer.close_before_trailing_whitespace(&closings)?;
                reopens_here = true;
            }
        }
        let to_open = if blank {
            Vec::new()
        } else if plain {
            marks_to_open(&writer.active, &current, next)
        } else {
            let starts_with_space = source.chars().next().is_some_and(is_js_whitespace);
            let edge = loose_edge;
            let writer = &writer;
            let before = || {
                reopens_here
                    || starts_with_space
                    || edge.unwrap_or_else(|| loose_before(&writer.written_end()))
            };
            writer.nest_flanking_inside(
                index,
                marks_to_open(&writer.active, &current, next),
                &before,
            )
        };
        let active_closing: Vec<MarkKind> = to_close
            .iter()
            .copied()
            .filter(|kind| active_mark(&writer.active, *kind).is_some())
            .collect();
        let crossed = !active_closing.is_empty() && !to_open.is_empty();

        let mut body = source.as_str();
        let mut middle_trailing = "";
        if !to_close.is_empty() && !crossed {
            (body, middle_trailing) = split_trailing_js_whitespace(body);
        }
        let mut text = body.to_owned();
        let mut closed = false;
        if !crossed && !active_closing.is_empty() {
            closed = true;
            for kind in writer.closes_with(&active_closing) {
                text.push_str(&writer.close(kind, &current, false));
            }
        }
        let mut leading = String::new();
        if !to_open.is_empty() {
            let (spaces, rest) = split_leading_js_whitespace(&text);
            leading = spaces.to_owned();
            text = rest.to_owned();
        }
        let mut openings = String::new();
        for (at, mark) in to_open.iter().enumerate() {
            let asterisked = at + 1 == to_open.len()
                && reopening.contains(&mark.kind)
                && leading.is_empty()
                && writer.written_end().ends_with('*');
            let mode = if asterisked {
                Mode::Underscore
            } else {
                Mode::Markdown
            };
            openings.insert_str(0, &opening(mark, mode));
            writer.modes.insert(mark.kind, mode);
        }
        writer.note_run(&to_open);
        if !crossed {
            for mark in to_open.iter().rev() {
                set_active(&mut writer.active, mark.clone());
            }
        }
        let mut text = leading + &openings + &text;

        let close_at_end: Vec<MarkKind> = if crossed {
            for mark in &to_open {
                if starred(mark.kind)
                    && next.is_some_and(|next| next.iter().any(|other| other.kind == mark.kind))
                    && !reopened.contains(&mark.kind)
                {
                    reopened.push(mark.kind);
                }
            }
            writer.tangled |= !reopened.is_empty();
            to_open
                .iter()
                .map(|mark| mark.kind)
                .chain(writer.closes_with(&active_closing))
                .collect()
        } else {
            writer.closes_with(&marks_to_close_at_end(&writer.active, &current, next))
        };
        let mut trailing = String::new();
        if !close_at_end.is_empty() {
            let (body, spaces) = split_trailing_js_whitespace(&text);
            let kept = body.len();
            trailing = spaces.to_owned();
            text.truncate(kept);
        }
        for kind in close_at_end {
            text.push_str(&writer.close(kind, &current, true));
            closed = true;
        }
        loose_edge = (closed && trailing.is_empty() && middle_trailing.is_empty()).then_some(true);
        text.push_str(&trailing);
        text.push_str(middle_trailing);
        writer.push(text)?;
    }
    if plain && writer.tangled {
        return Ok(None);
    }
    let mut joined = ProjectionBuffer::new();
    for text in &writer.result {
        joined.push_str(text)?;
    }
    Ok(Some(joined.into_string()))
}

struct Unit {
    written: String,
    from: usize,
    to: usize,
    text: bool,
    opens: Option<bool>,
}

struct Edit {
    from: usize,
    to: usize,
    written: String,
}

fn written_code(code: &str) -> Option<u32> {
    code.parse::<u32>()
        .ok()
        .filter(|value| code == value.to_string())
}

fn is_placeholder_code(code: &str) -> bool {
    written_code(code).is_some_and(
        |value| matches!(value, 9 | 10 | 13 | 32..=47 | 58..=64 | 91..=96 | 123..=126 | 160),
    )
}

fn is_respelled_code(code: &str) -> bool {
    written_code(code).is_some_and(|value| {
        matches!(
            value,
            13 | 35 | 36 | 41..=43 | 45 | 46 | 61 | 91 | 95 | 96 | 126 | 160
        )
    })
}

fn spell_mark_neighbours(markdown: String) -> String {
    if !markdown.contains([BOLD_OPEN, BOLD_CLOSE, ITALIC_OPEN, ITALIC_CLOSE])
        && !markdown.contains(&format!("{SCOPE_OPEN}{OPAQUE_OPEN}~~"))
    {
        return markdown;
    }
    let mut characters: Vec<char> = markdown.chars().collect();
    loop {
        let mut edits = neighbour_edits(&written_units(&characters));
        if edits.is_empty() {
            return characters.into_iter().collect();
        }
        edits.sort_by_key(|edit| edit.from);
        let mut written = Vec::with_capacity(characters.len() + 8 * edits.len());
        let mut at = 0;
        for edit in edits {
            if edit.from < at {
                continue;
            }
            written.extend_from_slice(&characters[at..edit.from]);
            written.extend(edit.written.chars());
            at = edit.to;
        }
        written.extend_from_slice(&characters[at..]);
        characters = written;
    }
}

fn written_units(characters: &[char]) -> Vec<Unit> {
    let mut units: Vec<Unit> = Vec::new();
    let mut tagged: Option<bool> = None;
    let mut scoped = false;
    let mut at = 0;
    while at < characters.len() {
        let character = characters[at];
        match character {
            BOLD_OPEN | ITALIC_OPEN | BOLD_CLOSE | ITALIC_CLOSE => {
                tagged = Some(matches!(character, BOLD_OPEN | ITALIC_OPEN));
                at += 1;
            }
            SCOPE_OPEN => {
                tagged = None;
                scoped = true;
                at += 1;
            }
            SCOPE_CLOSE => {
                tagged = None;
                if let Some(last) = units.last_mut() {
                    if !last.text && last.opens.is_none() && last.written == "~~" {
                        last.opens = Some(false);
                    }
                }
                at += 1;
            }
            OPAQUE_OPEN => {
                tagged = None;
                let close = closing_opaque(characters, at + 1);
                let content: String = characters[at + 1..close].iter().collect();
                let written = resolved(&content);
                let opens = (scoped && written == "~~").then_some(true);
                let to = (close + 1).min(characters.len());
                units.push(Unit {
                    written,
                    from: at,
                    to,
                    text: false,
                    opens,
                });
                scoped = false;
                at = to;
            }
            LITERAL | TYPED | TYPED_LITERAL => {
                tagged = None;
                scoped = false;
                let to = (at + 2).min(characters.len());
                units.push(Unit {
                    written: characters[at + 1..to].iter().collect(),
                    from: at,
                    to,
                    text: true,
                    opens: None,
                });
                at = to;
            }
            _ => {
                let delimits = tagged.is_some() && matches!(character, '*' | '_');
                units.push(Unit {
                    written: character.to_string(),
                    from: at,
                    to: at + 1,
                    text: !delimits,
                    opens: if delimits { tagged } else { None },
                });
                if !delimits {
                    tagged = None;
                }
                at += 1;
            }
        }
    }
    units
}

fn closing_opaque(characters: &[char], from: usize) -> usize {
    let mut depth = 1usize;
    let mut at = from;
    while at < characters.len() {
        match characters[at] {
            LITERAL | TYPED | TYPED_LITERAL => at += 1,
            OPAQUE_OPEN => depth += 1,
            OPAQUE_CLOSE => {
                depth -= 1;
                if depth == 0 {
                    return at;
                }
            }
            _ => {}
        }
        at += 1;
    }
    characters.len()
}

fn neighbour_edits(units: &[Unit]) -> Vec<Edit> {
    let mut edits = Vec::new();
    let mut start = 0;
    while start < units.len() {
        let Some(opens) = units[start].opens else {
            start += 1;
            continue;
        };
        let character = units[start].written.chars().next().unwrap_or_default();
        let mut end = start + 1;
        let mut mixed = false;
        while let Some(unit) = units.get(end) {
            match unit.opens {
                Some(role) if unit.written.starts_with(character) => mixed |= role != opens,
                _ => break,
            }
            end += 1;
        }
        let star = character == '*';
        let inside = if opens {
            Some(end)
        } else {
            start.checked_sub(1)
        };
        let outside = if opens {
            start.checked_sub(1)
        } else {
            Some(end)
        };
        if !mixed && (character == '_' || punctuated_inside(units, inside, opens, star)) {
            edits.extend(outside_edit(units, outside, opens, star));
        }
        start = end;
    }
    edits
}

fn punctuated_inside(units: &[Unit], index: Option<usize>, opens: bool, star: bool) -> bool {
    let Some((index, inside)) = index.and_then(|index| Some((index, units.get(index)?))) else {
        return false;
    };
    if inside.opens.is_some() {
        return false;
    }
    if inside.text
        && reference_at(units, index, opens).is_some_and(|(code, _, _)| is_placeholder_code(&code))
    {
        return false;
    }
    let shown = if opens {
        inside.written.chars().next()
    } else {
        inside.written.chars().next_back()
    };
    shown.is_some_and(|shown| is_punctuation(shown) && !(star && shown == '~'))
}

fn outside_edit(units: &[Unit], index: Option<usize>, opens: bool, star: bool) -> Option<Edit> {
    let index = index?;
    let outside = units.get(index).filter(|unit| unit.text)?;
    let reference = reference_at(units, index, !opens);
    let (first, last) = reference
        .as_ref()
        .map_or((index, index), |(_, first, last)| (*first, *last));
    let beyond = if opens {
        first.checked_sub(1)
    } else {
        Some(last + 1)
    };
    if held_beyond(units, beyond, opens) || linked(units, first, last) {
        return None;
    }
    if let Some((code, first, last)) = reference {
        return is_respelled_code(&code).then(|| Edit {
            from: units[first].from,
            to: units[last].to,
            written: hex_reference(code.parse().unwrap_or_default()),
        });
    }
    let mut characters = outside.written.chars();
    let character = characters.next()?;
    if characters.next().is_some() {
        return None;
    }
    let respelled = is_letter_number_or_mark(character)
        || (star && !opens && character == '~')
        || character == '\u{a0}';
    respelled.then(|| Edit {
        from: outside.from,
        to: outside.to,
        written: hex_reference(u32::from(character)),
    })
}

fn held_beyond(units: &[Unit], beyond: Option<usize>, opens: bool) -> bool {
    let mut edge = Vec::new();
    let mut at = beyond;
    while let Some(unit) = at.and_then(|at| units.get(at)).filter(|unit| unit.text) {
        if edge.len() >= 2 {
            break;
        }
        if opens {
            edge.extend(unit.written.chars().rev());
            at = at.and_then(|at| at.checked_sub(1));
        } else {
            edge.extend(unit.written.chars());
            at = at.map(|at| at + 1);
        }
    }
    match (edge.first(), edge.get(1)) {
        (Some(near @ ('+' | '=')), far) => far == Some(near),
        (near, _) => matches!(near, Some('*' | '_' | '`' | '\\' | '~')),
    }
}

fn is_code_span(unit: &Unit) -> bool {
    !unit.text && unit.opens.is_none() && unit.written.starts_with('`')
}

fn linked(units: &[Unit], first: usize, last: usize) -> bool {
    let mut before = String::new();
    let mut length = 0;
    for unit in units[..first].iter().rev() {
        if length >= 2048 || is_code_span(unit) {
            break;
        }
        before.insert_str(0, &unit.written);
        length += unit.written.encode_utf16().count();
        if unit.written.chars().any(is_js_whitespace) {
            break;
        }
    }
    let mut after = String::new();
    let mut length = 0;
    for unit in units.iter().skip(last + 1) {
        if length >= 2048 || is_code_span(unit) {
            break;
        }
        after.push_str(&unit.written);
        length += unit.written.encode_utf16().count();
        if unit.written.chars().any(is_js_whitespace) {
            break;
        }
    }
    let mut word: String =
        utf16_suffix(before.rsplit(is_js_whitespace).next().unwrap_or_default()).to_owned();
    for unit in &units[first..=last] {
        word.push_str(&unit.written);
    }
    word.push_str(utf16_prefix(
        after.split(is_js_whitespace).next().unwrap_or_default(),
    ));
    let lowered = word.to_ascii_lowercase();
    lowered.contains("://")
        || lowered.contains("www.")
        || word
            .char_indices()
            .skip(1)
            .find(|(_, character)| *character == '@')
            .is_some_and(|(at, _)| word[at..].contains('.'))
}

fn utf16_suffix(text: &str) -> &str {
    let mut length = 0;
    for (at, character) in text.char_indices().rev() {
        length += character.len_utf16();
        if length > 2048 {
            return &text[at + character.len_utf8()..];
        }
    }
    text
}

fn utf16_prefix(text: &str) -> &str {
    let mut length = 0;
    for (at, character) in text.char_indices() {
        length += character.len_utf16();
        if length > 2048 {
            return &text[..at];
        }
    }
    text
}

fn reference_at(units: &[Unit], index: usize, forwards: bool) -> Option<(String, usize, usize)> {
    let mut text = String::new();
    let mut at = index;
    while let Some(unit) = units.get(at).filter(|unit| unit.text) {
        if text.encode_utf16().count() >= 8 {
            break;
        }
        if forwards {
            text.push_str(&unit.written);
        } else {
            text.insert_str(0, &unit.written);
        }
        if let Some(code) = text
            .strip_prefix("&#")
            .and_then(|rest| rest.strip_suffix(';'))
            .filter(|code| !code.is_empty() && code.bytes().all(|byte| byte.is_ascii_digit()))
        {
            return Some((code.to_owned(), index.min(at), index.max(at)));
        }
        if forwards {
            at += 1;
        } else if let Some(previous) = at.checked_sub(1) {
            at = previous;
        } else {
            break;
        }
    }
    None
}

fn hex_reference(code: u32) -> String {
    format!("&#x{code:X};")
}
