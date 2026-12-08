//! The editor reads a block's inline Markdown with marked, so this reader
//! follows marked's own lexer, in UTF-16 units as marked counts. It reads code
//! spans, links, images, emphasis and strike, and in a format 2 note the
//! writer's spellings of punctuation typed as text. Anything else, and
//! anything it cannot follow exactly, leaves the block's text as written.

use super::*;

const LINK_REL: &str = "noopener noreferrer nofollow";

#[derive(Clone, PartialEq)]
pub(super) enum InlinePiece {
    Text(TextRun),
    Atom(&'static str, BTreeMap<String, Value>),
    HardBreak,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Reading {
    Legacy,
    Sequence,
    Table,
}

struct Unsure;

type Read<T> = Result<T, Unsure>;

/// The block's inline content as the editor reads `text`, when this reader
/// follows that reading and the projector writes it back as `text`.
pub(super) fn read_inline(text: &str, paragraph: bool) -> Option<Vec<InlinePiece>> {
    let (pieces, written) = read_and_write(text, paragraph, Reading::Legacy)?;
    (written == text).then_some(pieces)
}

pub(super) fn read_sequence_inline(text: &str, paragraph: bool) -> Option<Vec<InlinePiece>> {
    // marked masks escaped backticks before it masks code for emphasis.
    if escapes_a_backtick(text) {
        return None;
    }
    let (pieces, written) = read_and_write(text, paragraph, Reading::Sequence)?;
    if written != text {
        let has_break = pieces.contains(&InlinePiece::HardBreak);
        let shown = |text: &str| decoded_literals(&outside_code_spans(text)).replace('_', "*");
        if !has_break && shown(text) != shown(&written) {
            return None;
        }
        // The writer spells punctuation typed as text bare where it reads as text, and a bare
        // character reads back unmarked.
        let (reopened, _) = read_and_write(&written, paragraph, Reading::Sequence)?;
        if unmarked(reopened) != unmarked(pieces.clone()) {
            return None;
        }
    }
    Some(pieces)
}

fn escapes_a_backtick(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.iter().enumerate().any(|(at, &byte)| {
        byte == b'`'
            && bytes[..at]
                .iter()
                .rev()
                .take_while(|&&before| before == b'\\')
                .count()
                % 2
                == 1
    })
}

fn unmarked(pieces: Vec<InlinePiece>) -> Vec<InlinePiece> {
    merged(
        pieces
            .into_iter()
            .map(|mut piece| {
                if let InlinePiece::Text(run) = &mut piece {
                    run.marks
                        .retain(|mark| mark.kind != MarkKind::LiteralPunctuation);
                }
                piece
            })
            .collect(),
    )
}

pub(super) fn read_table_inline(text: &str) -> Option<Vec<InlinePiece>> {
    let (pieces, written) = read_and_write(text, true, Reading::Table)?;
    if pieces.iter().any(|piece| {
        matches!(piece, InlinePiece::Text(run) if run.marks.len() > 1
            && run.marks.iter().any(|mark| mark.kind == MarkKind::Code))
    }) {
        return None;
    }
    if written != text {
        if outside_code_spans(text) != outside_code_spans(&written) {
            return None;
        }
        let (reopened, _) = read_and_write(&written, true, Reading::Table)?;
        if reopened != pieces {
            return None;
        }
    }
    Some(pieces)
}

fn read_and_write(
    text: &str,
    paragraph: bool,
    reading: Reading,
) -> Option<(Vec<InlinePiece>, String)> {
    let breaks = paragraph && reading == Reading::Sequence;
    let math = reading != Reading::Legacy && text.contains('$');
    // The editor leaves a reference inside a written tag as it is, and a
    // character this reader sets references aside as must not be one already.
    let literal = reading == Reading::Sequence
        && !math
        && !text.contains("&lt;")
        && !text.contains(|character| {
            LITERAL_REFERENCES
                .iter()
                .any(|(_, _, aside)| *aside == character)
        });
    if !text.bytes().any(|byte| {
        matches!(
            byte,
            b'*' | b'_' | b'`' | b'~' | b'[' | b'!' | b'&' | b'<' | b'@' | b'\\'
        )
    }) && !text.contains("://")
        && !text.contains("www.")
        && !(math || breaks && (text.contains("  \n") || text.contains("\\\n")))
        || (!math
            && unsure_text(text, breaks, literal)
            && (reading == Reading::Legacy
                || !text.contains('`')
                || unsure_text(&outside_code_spans(text), breaks, literal)))
        || (!paragraph && text.trim() != text)
    {
        return None;
    }
    let units: Vec<u16> = if literal {
        set_aside_references(text).encode_utf16().collect()
    } else {
        text.encode_utf16().collect()
    };
    let mut pieces = Vec::new();
    let mut work = units.len().saturating_mul(SCAN_WORK_PER_UNIT);
    lex(&units, &[], false, reading, &mut work, &mut pieces).ok()?;
    let pieces = merged(pieces);
    if pieces.iter().any(|piece| unsure_piece(piece, math, breaks)) {
        return None;
    }
    let mut pieces = if literal {
        merged(pieces.into_iter().flat_map(literal_references).collect())
    } else {
        pieces
    };
    for piece in &mut pieces {
        if let InlinePiece::Text(run) = piece {
            if !run.marks.iter().any(|mark| mark.kind == MarkKind::Code) {
                run.text = replaced_references(&run.text, true);
            }
        }
    }
    let read: Vec<MarkdownNode> = pieces
        .iter()
        .map(|piece| match piece {
            InlinePiece::Text(run) => MarkdownNode::Text(vec![run.clone()]),
            InlinePiece::Atom(tag, attrs) => MarkdownNode::Element {
                tag: (*tag).into(),
                attrs: attrs.clone(),
                children: Vec::new(),
            },
            InlinePiece::HardBreak => MarkdownNode::Element {
                tag: "hardBreak".into(),
                attrs: BTreeMap::new(),
                children: Vec::new(),
            },
        })
        .collect();
    let written = render_inline(&read, false, paragraph, false, false).ok()?;
    Some((pieces, written))
}

fn outside_code_spans(text: &str) -> String {
    let mut outside = String::with_capacity(text.len());
    let mut start = 0;
    for span in inline_code_spans(text) {
        outside.push_str(&text[start..span.start]);
        outside.push('x');
        start = span.end;
    }
    outside.push_str(&text[start..]);
    outside
}

const SCAN_WORK_PER_UNIT: usize = 32;

// The editor sets character references aside before marked reads the text,
// inside code spans too, which changes where emphasis closes. With `literal`,
// this reader sets aside the references the writer spells punctuation typed as
// text with, and the lexer decides where a doubled backslash reads so.
fn unsure_text(text: &str, breaks: bool, literal: bool) -> bool {
    let text = if literal {
        std::borrow::Cow::Owned(without_literal_spellings(text))
    } else {
        std::borrow::Cow::Borrowed(text)
    };
    text.ends_with(' ') || (!breaks && text.contains(" \n")) || unsure_characters(&text, breaks)
}

// Each reference the editor reads as punctuation typed as text, outside code,
// and the character this reader sets it aside as. No source holds that
// character, as private-use text is unsure, and like the editor's own
// stand-in, it reads as a letter beside a delimiter.
static LITERAL_REFERENCES: [(&str, char, char); 3] = [
    ("&#42;", '*', '\u{f8f0}'),
    ("&#95;", '_', '\u{f8f1}'),
    ("&#96;", '`', '\u{f8f2}'),
];

fn literal_reference(unit: u16) -> Option<&'static (&'static str, char, char)> {
    LITERAL_REFERENCES
        .iter()
        .find(|(_, _, aside)| u32::from(unit) == u32::from(*aside))
}

fn set_aside_references(text: &str) -> String {
    LITERAL_REFERENCES
        .iter()
        .fold(text.to_owned(), |text, (spelling, _, aside)| {
            text.replace(spelling, aside.encode_utf8(&mut [0; 4]))
        })
}

fn without_literal_spellings(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(character) = rest.chars().next() {
        let width = if rest.starts_with("\\\\") {
            2
        } else {
            LITERAL_REFERENCES
                .iter()
                .find(|(spelling, ..)| rest.starts_with(spelling))
                .map_or(0, |(spelling, ..)| spelling.len())
        };
        if width == 0 {
            out.push(character);
            rest = &rest[character.len_utf8()..];
        } else {
            out.push('x');
            rest = &rest[width..];
        }
    }
    out
}

fn decoded_literals(text: &str) -> String {
    let mut text = text.replace("\\\\", "\\");
    for (spelling, character, _) in &LITERAL_REFERENCES {
        text = text.replace(spelling, character.encode_utf8(&mut [0; 4]));
    }
    text
}

fn with_literal(marks: &[MarkdownMark]) -> Vec<MarkdownMark> {
    let mut marks = marks.to_vec();
    marks.push(plain(MarkKind::LiteralPunctuation));
    marks.sort_by_key(|mark| mark.kind.rank());
    marks
}

// A text run's set-aside references, as the punctuation they stand for outside
// code, and as written inside it.
fn literal_references(piece: InlinePiece) -> Vec<InlinePiece> {
    let InlinePiece::Text(run) = piece else {
        return vec![piece];
    };
    let code = run.marks.iter().any(|mark| mark.kind == MarkKind::Code);
    let mut pieces = Vec::new();
    let mut text = String::new();
    for character in run.text.chars() {
        let aside = u16::try_from(u32::from(character))
            .ok()
            .and_then(literal_reference);
        match aside {
            Some((spelling, _, _)) if code => text.push_str(spelling),
            Some((_, literal, _)) => {
                pieces.push(InlinePiece::Text(TextRun {
                    text: std::mem::take(&mut text),
                    marks: run.marks.clone(),
                }));
                pieces.push(InlinePiece::Text(TextRun {
                    text: literal.to_string(),
                    marks: with_literal(&run.marks),
                }));
            }
            None => text.push(character),
        }
    }
    pieces.push(InlinePiece::Text(TextRun {
        text,
        marks: run.marks,
    }));
    pieces
}

fn unsure_characters(text: &str, breaks: bool) -> bool {
    text.contains("&#")
        || text.to_ascii_lowercase().contains("&amp;#")
        || text.char_indices().any(|(index, character)| {
            (character == '\\' && !(breaks && text[index + 1..].starts_with('\n')))
                || matches!(character, '\r' | '\u{a0}')
                || (character.is_control() && character != '\n')
                || ('\u{e000}'..='\u{f8ff}').contains(&character)
        })
}

// These open syntax this reader doesn't follow, except inside a code span,
// which holds its text as written.
fn unsure_syntax(text: &str, math: bool) -> bool {
    text.contains("==")
        || text.contains("++")
        || text.contains("[[")
        || text.contains(['<', '>', '&', '{'])
        || (!math && text.contains('$'))
}

// The projector writes `&`, `<` and `>` in text as these references, so a
// text holding them reads back as written.
const WRITTEN_REFERENCES: [(&str, char); 3] = [("&amp;", '&'), ("&lt;", '<'), ("&gt;", '>')];

fn replaced_references(text: &str, decode: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match WRITTEN_REFERENCES
            .iter()
            .find(|(reference, _)| rest.starts_with(reference))
        {
            Some((reference, character)) => {
                if decode {
                    out.push(*character);
                }
                rest = &rest[reference.len()..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn unsure_piece(piece: &InlinePiece, math: bool, breaks: bool) -> bool {
    let unsafe_attribute = |text: &str| {
        unsure_syntax(text, false)
            || text
                .encode_utf16()
                .any(|unit| literal_reference(unit).is_some())
    };
    match piece {
        InlinePiece::Text(run) => {
            (!run.marks.iter().any(|mark| mark.kind == MarkKind::Code)
                && (math && unsure_characters(&run.text, breaks)
                    || unsure_syntax(&replaced_references(&run.text, false), math)))
                || run.marks.iter().any(|mark| {
                    mark.kind == MarkKind::Link
                        && ["href", "title"]
                            .iter()
                            .any(|key| mark.attrs[key].as_str().is_some_and(unsafe_attribute))
                })
        }
        InlinePiece::Atom("image", attrs) => attrs
            .values()
            .any(|value| value.as_str().is_some_and(unsafe_attribute)),
        InlinePiece::Atom(_, _) | InlinePiece::HardBreak => false,
    }
}

fn merged(pieces: Vec<InlinePiece>) -> Vec<InlinePiece> {
    let mut out: Vec<InlinePiece> = Vec::new();
    for piece in pieces {
        if let (Some(InlinePiece::Text(last)), InlinePiece::Text(run)) = (out.last_mut(), &piece) {
            if last.marks == run.marks {
                last.text.push_str(&run.text);
                continue;
            }
        }
        if matches!(&piece, InlinePiece::Text(run) if run.text.is_empty()) {
            continue;
        }
        out.push(piece);
    }
    out
}

fn string(units: &[u16]) -> Read<String> {
    String::from_utf16(units).map_err(|_| Unsure)
}

fn ascii(unit: u16) -> Option<u8> {
    u8::try_from(unit).ok().filter(u8::is_ascii)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Space,
    Punct(char),
    Other(char),
}

fn class(units: &[u16], reading: Reading) -> Read<Class> {
    if reading != Reading::Sequence {
        ascii(units[0]).ok_or(Unsure)?;
    }
    let Ok(character) = char::decode_utf16(units.iter().take(2).copied())
        .next()
        .expect("delimiter neighbor")
    else {
        return Ok(Class::Other(char::REPLACEMENT_CHARACTER));
    };
    Ok(if is_js_whitespace(character) {
        Class::Space
    } else if held_characters::is_punctuation(character) {
        Class::Punct(character)
    } else {
        Class::Other(character)
    })
}

fn character_width(src: &[u16]) -> usize {
    if matches!(src, [0xd800..=0xdbff, 0xdc00..=0xdfff, ..]) {
        2
    } else {
        1
    }
}

fn add_mark(marks: &[MarkdownMark], mark: MarkdownMark) -> Read<Vec<MarkdownMark>> {
    if marks.iter().any(|held| held.kind == mark.kind) {
        return Err(Unsure);
    }
    let mut marks = marks.to_vec();
    marks.push(mark);
    marks.sort_by_key(|mark| mark.kind.rank());
    Ok(marks)
}

fn plain(kind: MarkKind) -> MarkdownMark {
    MarkdownMark::new(kind, Value::Object(Default::default()))
}

// marked masks links, code spans and tags before it looks for closing
// emphasis, so no delimiter inside one closes a run outside it.
fn masked(src: &[u16]) -> Read<Vec<u16>> {
    let last_close = src.iter().rposition(|unit| *unit == u16::from(b']'));
    let mut out = src.to_vec();
    let mut at = 0;
    while at < src.len() {
        let end = if src[at] == u16::from(b'[') {
            masked_link(src, at)?
        } else if src[at] == u16::from(b'`') && (at == 0 || src[at - 1] != u16::from(b'`')) {
            let end = masked_code(src, at);
            if end.is_some_and(|end| {
                last_close.is_some_and(|close| close >= end) && opens_label(&src[at..end])
            }) {
                return Err(Unsure);
            }
            end
        } else if src[at] == u16::from(b'<') {
            masked_tag(src, at)
        } else {
            None
        };
        if let Some(end) = end {
            out[at] = u16::from(b'[');
            for unit in &mut out[at + 1..end - 1] {
                *unit = u16::from(b'a');
            }
            out[end - 1] = u16::from(b']');
            at = end;
        } else {
            at += 1;
        }
    }
    Ok(out)
}

fn masked_link(src: &[u16], at: usize) -> Read<Option<usize>> {
    let mut index = at + 1;
    while index < src.len() && src[index] != u16::from(b']') {
        if src[index] == u16::from(b'[') {
            return Err(Unsure);
        }
        if src[index] == u16::from(b'`') {
            let Some(end) = masked_code(src, index) else {
                return Ok(None);
            };
            index = end;
            continue;
        }
        index += 1;
    }
    if src.get(index + 1) != Some(&u16::from(b'(')) {
        return Ok(None);
    }
    let mut index = index + 2;
    let mut depth = 0;
    while let Some(&unit) = src.get(index) {
        match ascii(unit) {
            Some(b'\\') => return Err(Unsure),
            Some(b'(') if depth == 0 => depth = 1,
            Some(b'(') => return Ok(None),
            Some(b')') if depth == 1 => depth = 0,
            Some(b')') => return Ok(Some(index + 1)),
            _ => {}
        }
        index += 1;
    }
    Ok(None)
}

// marked masks anything from a `<` not followed by a space to the next `>`
// with no `<` between, even where code spans hold both.
fn masked_tag(src: &[u16], at: usize) -> Option<usize> {
    if src.get(at + 1) == Some(&u16::from(b' ')) {
        return None;
    }
    let close = src[at + 1..]
        .iter()
        .position(|unit| matches!(ascii(*unit), Some(b'<' | b'>')))?;
    (src[at + 1 + close] == u16::from(b'>')).then_some(at + close + 2)
}

fn masked_code(src: &[u16], at: usize) -> Option<usize> {
    let run = run_of(src, at, u16::from(b'`'));
    let mut index = at + run;
    let content = index;
    while index < src.len() && src[index] != u16::from(b'`') {
        index += 1;
    }
    (index > content && run_of(src, index, u16::from(b'`')) == run).then_some(index + run)
}

// marked masks a reference link before code spans, so a label that opens
// inside a code span and closes after it can end the span early.
fn opens_label(span: &[u16]) -> bool {
    let mut open = 0usize;
    for unit in span {
        match ascii(*unit) {
            Some(b'[') => open += 1,
            Some(b']') => open = open.saturating_sub(1),
            _ => {}
        }
    }
    open > 0
}

fn run_of(src: &[u16], at: usize, unit: u16) -> usize {
    src[at..].iter().take_while(|held| **held == unit).count()
}

fn lex(
    src: &[u16],
    marks: &[MarkdownMark],
    in_link: bool,
    reading: Reading,
    work: &mut usize,
    out: &mut Vec<InlinePiece>,
) -> Read<()> {
    let mask = if reading != Reading::Legacy
        && src.contains(&0x24)
        && !src
            .iter()
            .any(|&unit| matches!(ascii(unit), Some(b'*' | b'_' | b'~')))
    {
        src.to_vec()
    } else {
        masked(src)?
    };
    let mut at = 0;
    let mut previous: Option<u16> = None;
    let mut after_text = false;
    while at < src.len() {
        if !after_text {
            previous = None;
        }
        after_text = false;
        let rest = &src[at..];
        let first = ascii(rest[0]);
        if reading != Reading::Legacy {
            if rest.starts_with(&[0x5c, 0x24]) {
                let attrs = BTreeMap::from([("value".into(), json!("$"))]);
                out.push(InlinePiece::Atom("escapedPunctuation", attrs));
                at += 2;
                continue;
            }
            if first == Some(b'$') {
                if let Some(end) = inline_math_end(rest, work)? {
                    let attrs = BTreeMap::from([("tex".into(), json!(string(&rest[1..end])?))]);
                    out.push(InlinePiece::Atom("mathInline", attrs));
                    at += end + 1;
                    continue;
                }
            }
        }
        if reading == Reading::Sequence && rest.starts_with(&[0x5c, 0x5c]) {
            // The writer doubles a backslash typed as text before what one alone
            // would escape, and the editor reads it back as text there and at the
            // end of formatting. Elsewhere it reads as an escape this reader leaves.
            let typed = rest.get(2).map_or(!marks.is_empty(), |&next| {
                next == 0x0a
                    || ascii(next).is_some_and(|byte| byte.is_ascii_punctuation())
                    || literal_reference(next).is_some()
            });
            if !typed {
                return Err(Unsure);
            }
            out.push(InlinePiece::Text(TextRun {
                text: "\\".into(),
                marks: with_literal(marks),
            }));
            at += 2;
            continue;
        }
        if matches!(first, Some(b'['))
            || (first == Some(b'!') && rest.get(1) == Some(&u16::from(b'[')))
        {
            at += link(rest, marks, in_link, reading, work, out)?;
            continue;
        }
        if matches!(first, Some(b'*' | b'_')) {
            if let Some((length, strong)) = em_strong(rest, &mask[at..], previous, reading, work)? {
                let (open, mark) = if strong {
                    (2, MarkKind::Bold)
                } else {
                    (1, MarkKind::Italic)
                };
                let inner = &rest[open..length - open];
                lex(
                    inner,
                    &add_mark(marks, plain(mark))?,
                    in_link,
                    reading,
                    work,
                    out,
                )?;
                at += length;
                continue;
            }
        }
        if first == Some(b'`') {
            if let Some(length) = code_span(rest, marks, work, out)? {
                at += length;
                continue;
            }
        }
        if let Some(width) = (reading == Reading::Sequence)
            .then(|| hard_break(rest))
            .flatten()
        {
            out.push(InlinePiece::HardBreak);
            at += width;
            continue;
        }
        if first == Some(b'~') {
            if let Some(length) = del(rest, &mask[at..], previous, reading, work)? {
                let open = run_of(rest, 0, u16::from(b'~'));
                let inner = &rest[open..length - open];
                lex(
                    inner,
                    &add_mark(marks, plain(MarkKind::Strike))?,
                    in_link,
                    reading,
                    work,
                    out,
                )?;
                at += length;
                continue;
            }
        }
        if reading != Reading::Legacy && !in_link && marks.is_empty() {
            if let Some(length) = short_link(rest, work, out)? {
                at += length;
                continue;
            }
        }
        if !in_link && starts_url(rest, work)? {
            return Err(Unsure);
        }
        let length = inline_text(rest, reading, work)?;
        let text = &rest[..length];
        if text.last() != Some(&u16::from(b'_')) {
            previous = text.last().copied();
        }
        after_text = true;
        out.push(InlinePiece::Text(TextRun {
            text: string(text)?,
            marks: marks.to_vec(),
        }));
        at += length;
    }
    Ok(())
}

fn nonspace(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_none_or(|c| !is_js_whitespace(c))
}

fn math_opens(src: &[u16]) -> bool {
    src.get(1)
        .is_some_and(|&next| next != 0x24 && nonspace(next))
}

fn inline_math_end(src: &[u16], work: &mut usize) -> Read<Option<usize>> {
    if !math_opens(src) {
        return Ok(None);
    }
    let mut at = 1;
    while let Some(&unit) = src.get(at) {
        match unit {
            0x5c => at += 2,
            0x24 => {
                spend(work, at)?;
                return Ok((nonspace(src[at - 1])
                    && !src
                        .get(at + 1)
                        .is_some_and(|unit| (0x30..=0x39).contains(unit)))
                .then_some(at));
            }
            _ => at += 1,
        }
    }
    spend(work, src.len())?;
    Ok(None)
}

fn hard_break(src: &[u16]) -> Option<usize> {
    let marker = if src.first() == Some(&u16::from(b'\\')) {
        1
    } else if src.starts_with(&[0x20, 0x20]) {
        run_of(src, 0, 0x20)
    } else {
        return None;
    };
    (src.get(marker) == Some(&0x0a)
        && src[marker + 1..]
            .iter()
            .any(|&unit| char::from_u32(u32::from(unit)).is_none_or(|ch| !is_js_whitespace(ch))))
    .then_some(marker + 1)
}

fn email_unit(unit: u16) -> bool {
    ascii(unit)
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || b".!#$%&'*+/=?_`{|}~-".contains(&byte))
}

fn email_ahead(src: &[u16], work: &mut usize) -> Read<bool> {
    let run = src.iter().take_while(|unit| email_unit(**unit)).count();
    spend(work, run)?;
    Ok(run > 0 && src.get(run) == Some(&u16::from(b'@')))
}

fn lower(src: &[u16], at: usize, word: &str) -> bool {
    word.bytes().enumerate().all(|(index, byte)| {
        src.get(at + index)
            .and_then(|unit| ascii(*unit))
            .is_some_and(|held| held.to_ascii_lowercase() == byte)
    })
}

fn protocol_at(src: &[u16], at: usize) -> bool {
    ["http://", "https://", "ftp://"]
        .iter()
        .any(|word| lower(src, at, word))
}

// A bare URL or email, or one in angle brackets, read as marked reads it, with
// the spelling the writer gives back. The writer's check of what stands beside
// it, and the reading's write-back, refuse the rest.
fn short_link(src: &[u16], work: &mut usize, out: &mut Vec<InlinePiece>) -> Read<Option<usize>> {
    let angle = src[0] == u16::from(b'<');
    let start = usize::from(angle);
    let end = start
        + src[start..]
            .iter()
            .take_while(|unit| {
                ascii(**unit)
                    .is_some_and(|byte| byte.is_ascii_graphic() && byte != b'<' && byte != b'>')
            })
            .count();
    spend(work, end)?;
    if angle && src.get(end) != Some(&u16::from(b'>')) {
        return Ok(None);
    }
    let token = string(&src[start..end])?;
    let text = if angle {
        token.as_str()
    } else {
        token.trim_end_matches(['.', ',', ':', '!', '?'])
    };
    // marked reads a bare `www.` address as a web link even where it is also an email.
    let email = (angle || !text.starts_with("www.")) && link_spelling::is_email(text);
    let (spelling, href) = match (angle, email) {
        // marked's angle email takes only labels of 1 to 63 letters, digits and
        // inner hyphens.
        (true, true) if !link_spelling::angle_email(text) => return Ok(None),
        (true, true) => ("angle", format!("mailto:{text}")),
        (true, false) => ("angle", text.to_owned()),
        (false, true) => ("bareEmail", format!("mailto:{text}")),
        // marked stops plain text only before a lowercase scheme or `www.`.
        (false, false) if text.starts_with("www.") => ("bareUrl", format!("http://{text}")),
        (false, false) if text.starts_with("http://") || text.starts_with("https://") => {
            ("bareUrl", text.to_owned())
        }
        (false, false) => return Ok(None),
    };
    if link_spelling::short_link(spelling, text, &href).is_none() {
        return Ok(None);
    }
    // marked's link runs on over the editor's stand-in for a reference.
    if src.get(end).copied().and_then(literal_reference).is_some() {
        return Err(Unsure);
    }
    let attrs = json!({
        "href": href,
        "target": "_blank",
        "rel": LINK_REL,
        "class": null,
        "title": null,
        "spelling": spelling,
    });
    out.push(InlinePiece::Text(TextRun {
        text: text.to_owned(),
        marks: vec![MarkdownMark::new(MarkKind::Link, attrs)],
    }));
    Ok(Some(text.encode_utf16().count() + 2 * start))
}

fn starts_url(src: &[u16], work: &mut usize) -> Read<bool> {
    if protocol_at(src, 0) || lower(src, 0, "www.") {
        return Ok(true);
    }
    let local = src
        .iter()
        .take_while(|unit| {
            ascii(**unit)
                .is_some_and(|byte| byte.is_ascii_alphanumeric() || b"._+-".contains(&byte))
        })
        .count();
    spend(work, local)?;
    Ok(local > 0 && src.get(local) == Some(&u16::from(b'@')))
}

// marked's GFM text rule: one character, or a run of backticks and tildes,
// then up to the next character that can open a token.
fn inline_text(src: &[u16], reading: Reading, work: &mut usize) -> Read<usize> {
    let first = if matches!(ascii(src[0]), Some(b'`' | b'~')) {
        src.iter()
            .take_while(|unit| matches!(ascii(**unit), Some(b'`' | b'~')))
            .count()
    } else if (0xd800..0xdc00).contains(&src[0]) && src.len() > 1 {
        2
    } else {
        1
    };
    if email_ahead(&src[first..], work)? {
        return Ok(first);
    }
    let mut at = first;
    while at < src.len() {
        if reading != Reading::Legacy
            && src[at] == 0x24
            && (at == 1 || !matches!(src[at - 1], 0x24 | 0x5c))
            && math_opens(&src[at..])
        {
            return Ok(at);
        }
        if reading == Reading::Sequence && src[at - 1] != 0x20 && hard_break(&src[at..]).is_some() {
            return Ok(at);
        }
        if matches!(
            ascii(src[at]),
            Some(b'\\' | b'<' | b'!' | b'[' | b'`' | b'*' | b'~' | b'_')
        ) || protocol_at(src, at)
            || lower(src, at, "www.")
        {
            return Ok(at);
        }
        if !email_unit(src[at]) && email_ahead(&src[at + 1..], work)? {
            return Ok(at + 1);
        }
        at += 1;
    }
    Ok(at)
}

fn em_strong(
    src: &[u16],
    mask: &[u16],
    previous: Option<u16>,
    reading: Reading,
    work: &mut usize,
) -> Read<Option<(usize, bool)>> {
    let delimiter = src[0];
    let star = delimiter == u16::from(b'*');
    let run = run_of(src, 0, delimiter);
    if run == src.len() {
        return Ok(None);
    }
    let after_class = class(&src[run..], reading)?;
    let after_punct = match after_class {
        Class::Space => return Ok(None),
        Class::Punct('~') => false,
        Class::Punct(_) => true,
        Class::Other(_) => false,
    };
    // marked passes raw.slice(-1) as the preceding character.
    let previous_class = previous.map(|unit| class(&[unit], reading)).transpose()?;
    if !star
        && !after_punct
        && previous_class.is_some_and(
            |class| matches!(class, Class::Other(c) if held_characters::is_letter_or_number(c)),
        )
    {
        return Ok(None);
    }
    if after_punct
        && previous_class.is_some_and(|class| match class {
            Class::Space => false,
            Class::Punct(c) => c == '*' || c == '_',
            Class::Other(_) => true,
        })
    {
        return Ok(None);
    }
    let scan = &mask[run..];
    let mut left = run as isize;
    let mut delayed = 0isize;
    let mut from = 0;
    while let Some(found) = right_delimiter(scan, from, delimiter, star, reading)? {
        spend(work, found.end - from)?;
        from = found.end;
        let Some(group) = found.group else { continue };
        let length = found.run as isize;
        if group == 3 || group == 4 {
            left += length;
            continue;
        }
        if (group == 5 || group == 6) && run % 3 != 0 && (run + found.run) % 3 == 0 {
            delayed += length;
            continue;
        }
        left -= length;
        if left > 0 {
            continue;
        }
        let closing = length.min(length + left + delayed) as usize;
        let total = run + found.index + character_width(&scan[found.index..]) + closing;
        return Ok(Some((total, run.min(closing) % 2 == 0)));
    }
    spend(work, scan.len() - from)?;
    Ok(None)
}

fn spend(work: &mut usize, units: usize) -> Read<()> {
    *work = work.checked_sub(units).ok_or(Unsure)?;
    Ok(())
}

struct Delimiter {
    index: usize,
    end: usize,
    group: Option<u8>,
    run: usize,
}

// marked's emStrongRDelimAst (GFM) and emStrongRDelimUnd, tried at each place
// in order, the way the global regex finds its leftmost match.
fn right_delimiter(
    t: &[u16],
    from: usize,
    delimiter: u16,
    star: bool,
    reading: Reading,
) -> Read<Option<Delimiter>> {
    let other = if star {
        u16::from(b'_')
    } else {
        u16::from(b'*')
    };
    for at in from..t.len() {
        if at == 0 {
            if let Some(end) = skip_pair(t, delimiter, other) {
                return Ok(Some(Delimiter {
                    index: 0,
                    end,
                    group: None,
                    run: 0,
                }));
            }
        }
        if t[at] != delimiter {
            let stop = t[at..]
                .iter()
                .position(|unit| *unit == delimiter)
                .map_or(t.len(), |offset| at + offset);
            let last = if stop >= 2
                && (0xdc00..0xe000).contains(&t[stop - 1])
                && (0xd800..0xdc00).contains(&t[stop - 2])
            {
                2
            } else {
                1
            };
            if stop > at + last {
                return Ok(Some(Delimiter {
                    index: at,
                    end: stop - last,
                    group: None,
                    run: 0,
                }));
            }
            let open = at + character_width(&t[at..]);
            let run = run_of(t, open, delimiter);
            if run == 0 {
                continue;
            }
            let end = open + run;
            let lead = class(&t[at..], reading)?;
            let follow = (end < t.len())
                .then(|| class(&t[end..], reading))
                .transpose()?;
            let punct = |class: Class| match class {
                Class::Punct(c) => !(star && c == '~'),
                _ => false,
            };
            let punct_space = |class: Class| class == Class::Space || punct(class);
            let not_punct_space = |class: Class| !punct_space(class);
            let group = if punct(lead) && follow.is_none_or(|class| class == Class::Space) {
                Some(1)
            } else if not_punct_space(lead) && follow.is_none_or(punct_space) {
                Some(2)
            } else if punct_space(lead) && follow.is_some_and(not_punct_space) {
                Some(3)
            } else if lead == Class::Space && follow.is_some_and(punct) {
                Some(4)
            } else if punct(lead) && follow.is_some_and(punct) {
                Some(5)
            } else if star && not_punct_space(lead) && follow.is_some_and(not_punct_space) {
                Some(6)
            } else {
                None
            };
            if let Some(group) = group {
                return Ok(Some(Delimiter {
                    index: at,
                    end,
                    group: Some(group),
                    run,
                }));
            }
        }
    }
    Ok(None)
}

// The first alternative of marked's right-delimiter rules, which steps over
// `__…*…__` (or `**…_…**`) from the start.
fn skip_pair(t: &[u16], delimiter: u16, other: u16) -> Option<usize> {
    let next = |from: usize| {
        t[from..]
            .iter()
            .position(|unit| *unit == delimiter || *unit == other)
            .map(|offset| from + offset)
    };
    let first = next(0)?;
    if t.get(first) != Some(&other) || t.get(first + 1) != Some(&other) {
        return None;
    }
    let middle = next(first + 2)?;
    if t[middle] != delimiter {
        return None;
    }
    let last = next(middle + 1)?;
    (t.get(last) == Some(&other) && t.get(last + 1) == Some(&other)).then_some(last)
}

fn del(
    src: &[u16],
    mask: &[u16],
    previous: Option<u16>,
    reading: Reading,
    work: &mut usize,
) -> Read<Option<usize>> {
    let tilde = u16::from(b'~');
    let run = run_of(src, 0, tilde);
    if run > 2 {
        return Ok(None);
    }
    if run == src.len() {
        return Ok(None);
    }
    let after_punct = match class(&src[run..], reading)? {
        Class::Space => return Ok(None),
        Class::Punct(_) => true,
        Class::Other(_) => false,
    };
    if after_punct
        && previous
            .map(|unit| class(&[unit], reading))
            .transpose()?
            .is_some_and(|class| match class {
                Class::Space => false,
                Class::Punct(c) => c == '*' || c == '_',
                Class::Other(_) => true,
            })
    {
        return Ok(None);
    }
    let t = &mask[run..];
    let mut left = run as isize;
    let mut at = 0;
    if t.first().is_some_and(|unit| *unit != tilde) {
        let stop = t.iter().position(|unit| *unit == tilde).unwrap_or(t.len());
        if stop >= 2 {
            at = stop - 1;
            if reading == Reading::Sequence && character_width(&t[at - 1..]) == 2 {
                at -= 1;
            }
        }
    }
    while at < t.len() {
        if t[at] == tilde {
            at += 1;
            continue;
        }
        let open = at + character_width(&t[at..]);
        let available = run_of(t, open, tilde);
        let mut matched = None;
        for length in [2usize, 1] {
            if available < length {
                continue;
            }
            let end = open + length;
            let lead = class(&t[at..], reading)?;
            let follow_unit = t.get(end).copied();
            let follow = follow_unit.map(|_| class(&t[end..], reading)).transpose()?;
            let no_more = follow_unit != Some(tilde);
            let punct = |class: Class| matches!(class, Class::Punct(c) if c != '~');
            let punct_space =
                |class: Class| class == Class::Space || matches!(class, Class::Punct(_));
            let not_punct_space = |class: Class| matches!(class, Class::Other(_));
            let group = if punct(lead) && follow.is_none_or(|class| class == Class::Space) {
                Some(1)
            } else if not_punct_space(lead) && no_more && follow.is_none_or(punct_space) {
                Some(2)
            } else if punct_space(lead)
                && !matches!(lead, Class::Punct('~'))
                && follow.is_some_and(not_punct_space)
            {
                Some(3)
            } else if lead == Class::Space
                && no_more
                && follow.is_some_and(|class| matches!(class, Class::Punct(_)))
            {
                Some(4)
            } else if punct(lead)
                && no_more
                && follow.is_some_and(|class| matches!(class, Class::Punct(_)))
            {
                Some(5)
            } else if not_punct_space(lead) && follow.is_some_and(not_punct_space) {
                Some(6)
            } else {
                None
            };
            if let Some(group) = group {
                matched = Some((group, length));
                break;
            }
        }
        let Some((group, length)) = matched else {
            at = open;
            continue;
        };
        let end = open + length;
        if length != run {
            at = end;
            continue;
        }
        if group == 3 || group == 4 {
            left += length as isize;
            at = end;
            continue;
        }
        left -= length as isize;
        if left > 0 {
            at = end;
            continue;
        }
        spend(work, at)?;
        return Ok(Some(run + end));
    }
    spend(work, t.len())?;
    Ok(None)
}

fn code_span(
    src: &[u16],
    marks: &[MarkdownMark],
    work: &mut usize,
    out: &mut Vec<InlinePiece>,
) -> Read<Option<usize>> {
    let tick = u16::from(b'`');
    let run = run_of(src, 0, tick);
    let mut at = run;
    while at < src.len() {
        if src[at] == tick {
            let closing = run_of(src, at, tick);
            if closing == run && at > run {
                let mut value = string(&src[run..at])?.replace('\n', " ");
                if value.starts_with(' ')
                    && value.ends_with(' ')
                    && value.bytes().any(|byte| byte != b' ')
                {
                    value = value[1..value.len() - 1].to_owned();
                }
                out.push(InlinePiece::Text(TextRun {
                    text: value,
                    marks: add_mark(marks, plain(MarkKind::Code))?,
                }));
                spend(work, at)?;
                return Ok(Some(at + run));
            }
            at += closing;
        } else {
            at += 1;
        }
    }
    spend(work, src.len())?;
    Ok(None)
}

// An inline link or image in the plain form `[label](destination "title")`.
// Any other `[` is beyond this reader.
fn link(
    src: &[u16],
    marks: &[MarkdownMark],
    in_link: bool,
    reading: Reading,
    work: &mut usize,
    out: &mut Vec<InlinePiece>,
) -> Read<usize> {
    let image = src[0] == u16::from(b'!');
    let open = usize::from(image);
    let label_end = label_end(src, open + 1)?;
    let label = &src[open + 1..label_end];
    if label.is_empty()
        || label
            .iter()
            .any(|unit| matches!(ascii(*unit), Some(b'[' | b'\n')))
        || src.get(label_end + 1) != Some(&u16::from(b'('))
        || in_link
    {
        return Err(Unsure);
    }
    let destination_start = label_end + 2;
    let mut at = destination_start;
    while src.get(at).is_some_and(|unit| {
        ascii(*unit).is_some_and(|byte| byte.is_ascii_graphic() && !b"()<>\"'\\".contains(&byte))
    }) {
        at += 1;
    }
    let destination = string(&src[destination_start..at])?;
    if destination.is_empty() || !safe_destination(&destination, image) {
        return Err(Unsure);
    }
    let mut title = None;
    if src.get(at) == Some(&u16::from(b' ')) && src.get(at + 1) == Some(&u16::from(b'"')) {
        let start = at + 2;
        let close = src[start..]
            .iter()
            .position(|unit| *unit == u16::from(b'"'))
            .map(|offset| start + offset)
            .ok_or(Unsure)?;
        let value = string(&src[start..close])?;
        if value.is_empty() || value.contains('\n') {
            return Err(Unsure);
        }
        title = Some(value);
        at = close + 1;
    }
    if src.get(at) != Some(&u16::from(b')')) {
        return Err(Unsure);
    }
    if image {
        let alt = string(label)?;
        if !marks.is_empty() || alt.chars().any(|character| "*_~!`".contains(character)) {
            return Err(Unsure);
        }
        let mut attrs = BTreeMap::from([
            ("src".to_owned(), Value::String(destination)),
            ("alt".to_owned(), Value::String(alt)),
        ]);
        if let Some(title) = title {
            attrs.insert("title".to_owned(), Value::String(title));
        }
        out.push(InlinePiece::Atom("image", attrs));
    } else {
        let attrs = json!({
            "href": destination,
            "target": "_blank",
            "rel": LINK_REL,
            "class": null,
            "title": title,
        });
        let mark = MarkdownMark::new(MarkKind::Link, attrs);
        lex(label, &add_mark(marks, mark)?, true, reading, work, out)?;
    }
    Ok(at + 1)
}

// The end of a link's label under marked's link rule, where a backtick run
// opens a piece that ends at the next backtick run, whatever its length.
fn label_end(src: &[u16], from: usize) -> Read<usize> {
    let tick = u16::from(b'`');
    let mut at = from;
    while let Some(&unit) = src.get(at) {
        if unit == u16::from(b']') {
            return Ok(at);
        }
        if unit == tick {
            let run = run_of(src, at, tick);
            let content = at + run;
            match src[content..].iter().position(|unit| *unit == tick) {
                Some(offset) => at = content + offset + run_of(src, content + offset, tick),
                None if run >= 2 && src.get(content) == Some(&u16::from(b']')) => at = content,
                None => return Err(Unsure),
            }
            continue;
        }
        at += 1;
    }
    Err(Unsure)
}

fn safe_destination(destination: &str, image: bool) -> bool {
    let scheme = destination
        .split_once(':')
        .map(|(scheme, _)| scheme)
        .filter(|scheme| {
            scheme.starts_with(|character: char| character.is_ascii_alphabetic())
                && scheme
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"+.-".contains(&byte))
        });
    match scheme.map(str::to_ascii_lowercase).as_deref() {
        Some("http" | "https") => true,
        Some("mailto") => !image,
        Some(_) => false,
        None => {
            !destination.starts_with('/')
                && !destination.contains("..")
                && !destination.contains('&')
        }
    }
}

/// Writes `pieces` into `element` as the editor's reading holds them: text
/// runs with their marks, and an image between them.
pub(super) fn insert_pieces(
    txn: &mut yrs::TransactionMut<'_>,
    element: &yrs::XmlElementRef,
    pieces: &[InlinePiece],
) {
    use yrs::types::{Attrs, Delta};
    let mut index = 0;
    let mut runs: Vec<Delta<String>> = Vec::new();
    let flush =
        |txn: &mut yrs::TransactionMut<'_>, runs: &mut Vec<Delta<String>>, index: &mut u32| {
            if runs.is_empty() {
                return;
            }
            let text = element.insert(txn, *index, XmlTextPrelim::new(""));
            text.apply_delta(txn, std::mem::take(runs));
            *index += 1;
        };
    for piece in pieces {
        match piece {
            InlinePiece::Text(run) => {
                let attrs: Attrs = run
                    .marks
                    .iter()
                    .map(|mark| (mark.kind.name().into(), json_to_any(&mark.attrs)))
                    .collect();
                runs.push(Delta::Inserted(
                    run.text.clone(),
                    (!attrs.is_empty()).then(|| Box::new(attrs)),
                ));
            }
            InlinePiece::Atom(tag, attrs) => {
                flush(txn, &mut runs, &mut index);
                let atom = element.insert(txn, index, XmlElementPrelim::empty(*tag));
                for (key, value) in attrs {
                    if let Value::String(value) = value {
                        atom.insert_attribute(txn, key.as_str(), value.as_str());
                    }
                }
                index += 1;
            }
            InlinePiece::HardBreak => {
                flush(txn, &mut runs, &mut index);
                element.insert(txn, index, XmlElementPrelim::empty("hardBreak"));
                index += 1;
            }
        }
    }
    flush(txn, &mut runs, &mut index);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runs_of(node: &Value) -> Vec<Value> {
        if node["type"] == "xmlText" {
            return node["delta"]
                .as_array()
                .expect("delta")
                .iter()
                .map(|run| {
                    let marks = run.get("attrs").cloned().unwrap_or_else(|| json!({}));
                    json!({ "x": run["insert"], "m": marks })
                })
                .collect();
        }
        let mut attrs = node["attrs"].as_object().cloned().unwrap_or_default();
        attrs.retain(|key, value| {
            !value.is_null()
                && !matches!(
                    (key.as_str(), &*value),
                    ("colspan" | "rowspan", Value::Number(_))
                        if value.as_f64() == Some(1.0)
                )
                && !matches!(
                    (key.as_str(), &*value),
                    ("loose" | "checked", Value::Bool(false))
                )
        });
        let mut element = json!({ "t": node["tag"] });
        if !attrs.is_empty() {
            element["a"] = Value::Object(attrs);
        }
        let children: Vec<Value> = node["children"]
            .as_array()
            .expect("children")
            .iter()
            .flat_map(runs_of)
            .collect();
        if !children.is_empty() {
            element["c"] = Value::Array(children);
        }
        vec![element]
    }

    fn normalized(value: &Value) -> Value {
        match value {
            Value::Number(number) => json!(number.as_f64()),
            Value::Array(items) => {
                let mut out: Vec<Value> = Vec::new();
                for item in items.iter().map(normalized) {
                    let marks =
                        |value: &Value| value.get("m").cloned().unwrap_or_else(|| json!({}));
                    if let (Some(last), Some(text)) = (out.last_mut(), item.get("x")) {
                        if last.get("x").is_some() && marks(last) == marks(&item) {
                            let joined = format!(
                                "{}{}",
                                last["x"].as_str().unwrap(),
                                text.as_str().unwrap()
                            );
                            last["x"] = Value::String(joined);
                            continue;
                        }
                    }
                    out.push(item);
                }
                Value::Array(out)
            }
            Value::Object(entries) => Value::Object(
                entries
                    .iter()
                    .filter(|(key, value)| {
                        !(key.as_str() == "m" && value.as_object().is_some_and(|m| m.is_empty()))
                    })
                    .map(|(key, value)| (key.clone(), normalized(value)))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    fn reads_marks(node: &Value) -> bool {
        node.get("m").is_some()
            || node["t"] == "image"
            || node["c"]
                .as_array()
                .is_some_and(|children| children.iter().any(reads_marks))
    }

    fn same_reading(engine: &Value, editor: &Value, markdown: &str, read: &mut usize) {
        if engine["t"] != editor["t"] {
            return;
        }
        if matches!(engine["t"].as_str(), Some("paragraph" | "heading")) && reads_marks(engine) {
            *read += 1;
            assert_eq!(engine, editor, "{markdown:?}");
            return;
        }
        let (Some(engine), Some(editor)) = (engine["c"].as_array(), editor["c"].as_array()) else {
            return;
        };
        if engine.len() == editor.len() {
            for (engine, editor) in engine.iter().zip(editor) {
                same_reading(engine, editor, markdown, read);
            }
        }
    }

    #[test]
    fn the_engine_reads_inline_markdown_as_the_editor_does() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/readerParity.json"
        );
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(path).expect("generated fixture"))
                .expect("fixture json");
        let cases = fixture["expected"]["cases"].as_array().expect("cases");
        let mut read = 0;
        for case in cases {
            let markdown = case["markdown"].as_str().expect("markdown");
            let doc = Ydoc::wire();
            if doc
                .rewrite_content_to_markdown(ContentKind::Richdoc, markdown)
                .is_err()
            {
                continue;
            }
            let body = doc.doc.get_or_insert_xml_fragment(ROOT_BODY);
            let txn = doc.doc.transact();
            let engine: Vec<Value> = body
                .children(&txn)
                .flat_map(|child| runs_of(&xml_json(&txn, child)))
                .collect();
            let engine = json!({ "c": normalized(&Value::Array(engine)) });
            let editor = json!({ "c": normalized(&case["reading"]) });
            same_reading(&engine, &editor, markdown, &mut read);
        }
        assert!(
            read * 4 > cases.len(),
            "the engine read marks in {read} blocks of {} cases",
            cases.len()
        );
    }

    #[test]
    fn the_engine_reads_these_notes_block_for_block_as_the_editor_does() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/blockReaderParity.json"
        );
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(path).expect("generated fixture"))
                .expect("fixture json");
        let reading_of = |doc: &Ydoc| {
            let body = doc.doc.get_or_insert_xml_fragment(ROOT_BODY);
            let txn = doc.doc.transact();
            let blocks: Vec<Value> = body
                .children(&txn)
                .flat_map(|child| runs_of(&xml_json(&txn, child)))
                .collect();
            normalized(&Value::Array(blocks))
        };
        let file_reading = |markdown: &str| {
            let doc = Ydoc::wire();
            doc.rewrite_content_to_markdown_as(
                ContentKind::Richdoc,
                markdown,
                MarkdownReading::Source,
            )
            .unwrap_or_else(|error| panic!("{markdown:?} reads as a file: {error}"));
            reading_of(&doc)
        };
        for case in fixture["expected"]["cases"].as_array().expect("cases") {
            let markdown = case["markdown"].as_str().expect("markdown");
            let editor = normalized(&case["reading"]);
            let folded = Ydoc::wire();
            folded
                .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
                .unwrap_or_else(|error| panic!("{markdown:?} folds: {error}"));
            assert_eq!(reading_of(&folded), editor, "outside save {markdown:?}");
            let canonical = folded.project_richdoc().expect("projects");
            if canonical != markdown {
                folded
                    .preserve_folded_markdown_source(markdown)
                    .unwrap_or_else(|error| panic!("{markdown:?} keeps its source: {error}"));
                assert_eq!(
                    folded.preserved_markdown_source(&canonical).as_deref(),
                    Some(markdown),
                    "{markdown:?} keeps its own bytes"
                );
            }
            assert_eq!(
                file_reading(markdown),
                file_reading(&markdown.replace("\r\n", "\n").replace('\r', "\n")),
                "file reading {markdown:?}"
            );
        }
        assert_eq!(file_reading("    a\r    b"), file_reading("    a\n    b"));
    }

    #[test]
    fn the_fold_keeps_a_reference_the_editor_seals_in_html_or_a_link_definition() {
        for markdown in [
            "a <span title=\"\n&#32;x`\">`",
            "- a <span title=\"\n  &#32;x`\">`",
            "a <i>\n<div>\n&#32;x",
            "[x`]: /url \"close`\n&#32;x\"",
            "Title\n=\n[x`]: /url \"close`\n&#32;x\"",
            "[x](a`b) <i title=\"`\n&#32;x\">",
            "[x](a`b \"]:\") `\n&#32;x`",
            "{{atom:x `}} <span title=\"`\n&#32;x\">",
            "*a <b>x</b>\n&#32;x*",
        ] {
            let folded = Ydoc::wire();
            folded
                .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
                .unwrap_or_else(|error| panic!("{markdown:?} folds: {error}"));
            let body = folded.doc.get_or_insert_xml_fragment(ROOT_BODY);
            let txn = folded.doc.transact();
            let reading: Vec<Value> = body
                .children(&txn)
                .map(|child| xml_json(&txn, child))
                .collect();
            let reading = Value::Array(reading).to_string();
            assert!(
                reading.contains("&#32;x"),
                "{markdown:?} reads as {reading}"
            );
        }
    }

    #[test]
    fn an_outside_edit_with_code_inside_a_link_keeps_every_paragraph_formatted() {
        let markdown = "# Notes

Some **bold** and a [link](https://a.example).

Run `make` and see [`npm install`](https://docs.example/install).
";
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
            .expect("folds");
        assert_eq!(doc.project_richdoc().expect("projects"), markdown);
        let body = doc.doc.get_or_insert_xml_fragment(ROOT_BODY);
        let txn = doc.doc.transact();
        let blocks: Vec<Value> = body
            .children(&txn)
            .flat_map(|child| runs_of(&xml_json(&txn, child)))
            .collect();
        let link = |href: &str| json!({ "href": href, "target": "_blank", "rel": LINK_REL, "class": null, "title": null });
        assert_eq!(
            normalized(&Value::Array(blocks)),
            normalized(&json!([
                { "t": "heading", "a": { "level": 1 }, "c": [{ "x": "Notes" }] },
                { "t": "paragraph", "c": [
                    { "x": "Some " },
                    { "x": "bold", "m": { "bold": {} } },
                    { "x": " and a " },
                    { "x": "link", "m": { "link": link("https://a.example") } },
                    { "x": "." },
                ] },
                { "t": "paragraph", "c": [
                    { "x": "Run " },
                    { "x": "make", "m": { "code": {} } },
                    { "x": " and see " },
                    { "x": "npm install", "m": { "code": {}, "link": link("https://docs.example/install") } },
                    { "x": "." },
                ] },
            ]))
        );
    }

    #[test]
    fn a_reference_label_that_crosses_a_code_span_keeps_the_raw_reading() {
        let read = |text: &str| read_inline(text, true);
        assert!(read("**a `x**[`]**").is_none());
        assert!(read("**a `x**[a[b]` q** [l](u \"`][r]\")").is_none());
        assert!(read("**a `x[0]`** and [b](https://b.example)").is_some());
    }

    fn runs(text: &str) -> Option<Vec<(String, Vec<MarkKind>)>> {
        read_inline(text, true).map(|pieces| {
            pieces
                .into_iter()
                .map(|piece| match piece {
                    InlinePiece::Text(run) => {
                        (run.text, run.marks.iter().map(|mark| mark.kind).collect())
                    }
                    InlinePiece::Atom(_, _) | InlinePiece::HardBreak => panic!("expected text"),
                })
                .collect()
        })
    }

    #[test]
    fn the_references_the_projector_writes_are_read_as_their_characters() {
        let text = |text: &str| (text.to_owned(), vec![]);
        let italic = |text: &str| (text.to_owned(), vec![MarkKind::Italic]);
        assert_eq!(runs("&amp;"), Some(vec![text("&")]));
        assert_eq!(
            runs("*em* &amp; &lt;b&gt; and **s**"),
            Some(vec![
                italic("em"),
                text(" & <b> and "),
                ("s".into(), vec![MarkKind::Bold]),
            ])
        );
        assert_eq!(
            runs("`&amp;` &amp;lt; *x*"),
            Some(vec![
                ("&amp;".into(), vec![MarkKind::Code]),
                text(" &lt; "),
                italic("x"),
            ])
        );
        assert_eq!(
            runs("[a &amp; b](https://e.example) *em*"),
            Some(vec![
                ("a & b".into(), vec![MarkKind::Link]),
                text(" "),
                italic("em"),
            ])
        );
        for unread in [
            "a &copy; *x*",
            "AT&T *x*",
            "x &amp *y*",
            "a &AMP; *x*",
            "&l&amp;t; *x*",
            "[a](https://e.example/?a=1&amp;b=2) *x*",
        ] {
            assert!(runs(unread).is_none(), "{unread:?}");
        }
    }

    #[test]
    fn a_code_span_holding_angle_brackets_or_ampersands_keeps_the_formatting_around_it() {
        let code = vec![MarkKind::Code];
        let italic = vec![MarkKind::Italic];
        assert_eq!(
            runs("Use `a<b> & {c}` and *em*"),
            Some(vec![
                ("Use ".into(), vec![]),
                ("a<b> & {c}".into(), code.clone()),
                (" and ".into(), vec![]),
                ("em".into(), italic),
            ])
        );
        assert_eq!(
            runs("``<a`b`` *x* ``c`>``"),
            Some(vec![
                ("<a`b".into(), code.clone()),
                (" *x* ".into(), vec![]),
                ("c`>".into(), code),
            ])
        );
        assert!(runs("Use <b> and *em*").is_none());
        assert!(runs("*a ``q`&#42;*x* y`` z*").is_none());
        assert!(runs("*a ``q`&AMP;#42;*x* y`` z*").is_none());
        assert!(runs("[a](https://e.example/?a=1&b=2) *em*").is_none());
    }

    #[test]
    fn a_note_dense_with_links_keeps_within_the_projection_limit() {
        let markdown = format!("{}end\n", "[x](u) ".repeat(34_000));
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &markdown)
            .expect("folds");
        assert!(doc.project_richdoc().is_ok());
        let crowded = format!(
            "{}{}end\n",
            "p\n\n".repeat(70_000),
            "[x](u) ".repeat(10_000)
        );
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &crowded)
            .expect("folds");
        assert!(doc.project_richdoc().is_ok());
        let links = format!("{}end\n", "[x](u) ".repeat(10_000));
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &links)
            .expect("folds");
        doc.rewrite_content_to_markdown_for_fold(
            ContentKind::Richdoc,
            &format!("{}{links}", "p\n\n".repeat(70_000)),
        )
        .expect("folds");
        assert!(doc.project_richdoc().is_ok());
        let properties: String = ('a'..='j').map(|key| format!("{key}: 1\n")).collect();
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_for_fold(
            ContentKind::Richdoc,
            &format!("---\n{properties}---\n{}end\n", "[x](u) ".repeat(32_767)),
        )
        .expect("folds");
        assert!(doc.project_richdoc().is_ok());
    }

    #[test]
    fn a_note_too_dense_to_format_saves_only_its_raw_reading_and_keeps_it() {
        let paragraph = format!("{}end", "[x](u) ".repeat(40_000));
        let doc = Ydoc::wire();
        let update = doc
            .rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &format!("{paragraph}\n"))
            .expect("folds");
        assert!(update.len() < 2 * paragraph.len(), "{} bytes", update.len());
        let update = doc
            .rewrite_content_to_markdown_for_fold(
                ContentKind::Richdoc,
                &format!("{paragraph}\n\nAdded.\n"),
            )
            .expect("folds");
        assert!(update.len() < 1_000, "{} bytes", update.len());
    }

    #[test]
    fn an_outside_save_keeps_the_linked_paragraphs_it_left_alone() {
        let paragraph = format!("{}end", "[x](u) ".repeat(6_800));
        let markdown = format!("{paragraph}\n\n{paragraph}\n");
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, &markdown)
            .expect("folds");
        let update = doc
            .rewrite_content_to_markdown_for_fold(
                ContentKind::Richdoc,
                &format!("{markdown}\nAdded.\n"),
            )
            .expect("folds");
        assert!(update.len() < 1_000, "{} bytes", update.len());
    }

    #[test]
    fn only_the_writers_spellings_of_typed_punctuation_read_as_text() {
        let typed = |text: &str| {
            read_sequence_inline(text, true).map(|pieces| {
                pieces
                    .into_iter()
                    .filter_map(|piece| match piece {
                        InlinePiece::Text(run)
                            if run
                                .marks
                                .iter()
                                .any(|mark| mark.kind == MarkKind::LiteralPunctuation) =>
                        {
                            Some(run.text)
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>()
            })
        };
        assert_eq!(typed("x&#42;*y*"), Some(vec!["*".to_owned()]));
        assert_eq!(typed("**a\\\\** b"), Some(vec!["\\".to_owned()]));
        assert_eq!(typed("a\\\\\nb"), Some(vec!["\\".to_owned()]));
        assert_eq!(typed("&#96;&#96;"), Some(vec!["``".to_owned()]));
        // The editor reads each of these another way, or this reader can't tell.
        for text in [
            "a\\\\b",
            "a \\\\ b",
            "a\\\\",
            "a\\\\\\b",
            "&#92; *x*",
            "&#92;&#42;",
            "&#420; *x*",
            "&amp;#42; *x*",
            "https://a.example&#42; x",
            "[a](https://e.example \"&#42;\") *x*",
            "a\\\\$x$",
            "&lt;b&gt;x&#42;y&lt;/b&gt;",
            "`\u{f8f0}` and &#42;",
        ] {
            assert_eq!(typed(text), None, "{text:?}");
        }
        assert!(read_inline("a&#42;b *x*", true).is_none());
    }

    #[test]
    fn a_short_link_reads_with_its_spelling_where_the_writer_gives_it_back() {
        let links = |text: &str| {
            read_sequence_inline(text, true).map(|pieces| {
                pieces
                    .iter()
                    .filter_map(|piece| match piece {
                        InlinePiece::Text(run) => run.marks.first().map(|mark| {
                            let attribute = |key: &str| mark.attrs[key].as_str().unwrap_or("");
                            [&run.text, attribute("href"), attribute("spelling")].map(str::to_owned)
                        }),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
            })
        };
        let link =
            |text: &str, href: &str, spelling: &str| [text, href, spelling].map(str::to_owned);
        let both = "See https://a.example, then www.b.example.";
        assert_eq!(
            links(both),
            Some(vec![
                link("https://a.example", "https://a.example", "bareUrl"),
                link("www.b.example", "http://www.b.example", "bareUrl"),
            ])
        );
        assert_eq!(
            links("See www.a@b.example now"),
            Some(vec![link(
                "www.a@b.example",
                "http://www.a@b.example",
                "bareUrl"
            )])
        );
        assert_eq!(
            links("Mail a@b.example or <c@d.example> about **<https://e.example>**"),
            None,
            "a short link is its run's only mark"
        );
        assert_eq!(
            links("Mail a@b.example or <c@d.example>"),
            Some(vec![
                link("a@b.example", "mailto:a@b.example", "bareEmail"),
                link("c@d.example", "mailto:c@d.example", "angle"),
            ])
        );
        assert_eq!(
            links("Go <https://e.example> now"),
            Some(vec![link(
                "https://e.example",
                "https://e.example",
                "angle"
            )])
        );
        // The editor reads these differently, or the writer would not give them back.
        for text in [
            "See https://a.example; then",
            "See HTTPS://A.EXAMPLE now",
            "See WWW.a.example now",
            "Seehttps://a.example",
            "See https://a.example/?a=1&b=2 now",
            "Go <a@-b.example> now",
            "Go <ftp://a.example> now",
            "See https://a.example/(x) now",
        ] {
            assert_eq!(links(text), None, "{text:?}");
        }
    }

    #[test]
    fn unclosed_delimiters_stop_the_reading_early() {
        for unit in ["*", "_", "~"] {
            let text = format!("{}end", format!("{unit}word ").repeat(20_000));
            assert!(read_inline(&text, true).is_none());
        }
        let text = format!("{}end", "**word** ".repeat(20_000));
        assert!(read_inline(&text, true).is_some());
    }

    #[test]
    fn a_long_run_of_intraword_underscores_stops_the_reading_early() {
        assert!(read_inline(&"a_".repeat(20_000), true).is_none());
        let prose = format!("{}end", "plain words and *one* more ".repeat(5_000));
        assert!(read_inline(&prose, true).is_some());
    }

    #[test]
    fn unmatched_backtick_runs_stop_the_reading_early() {
        let runs: String = (1..=1_000)
            .map(|width| format!("{} x ", "`".repeat(width)))
            .collect();
        assert!(read_inline(&format!("{runs}end"), true).is_none());
        let pieces = read_inline("a `code` span", true).expect("matched span");
        assert!(pieces.iter().any(|piece| matches!(
            piece,
            InlinePiece::Text(run) if run.text == "code" && run.marks.iter().any(|mark| mark.kind == MarkKind::Code)
        )));
    }
}
