use super::{Head, Work};
use dohc_engine_storage::{StorageError, hex_sha256};

pub const MAX_DOCUMENT_BYTES: usize = 512 * 1024;
const MAX_OCCURRENCES: usize = 4096;
const MAX_LITERAL_BYTES: usize = 2048;

#[derive(Debug, Clone)]
pub struct Occurrence {
    pub literal: String,
    pub kind: &'static str,
    /// The target's bytes in the document: a wikilink's target before its
    /// label, or a Markdown destination as written, angle brackets included.
    pub destination: std::ops::Range<usize>,
    pub fragment: Option<String>,
    pub start_utf16: usize,
    pub end_utf16: usize,
    pub line: usize,
    pub snippet: String,
    pub highlight_start: usize,
    pub highlight_end: usize,
}
pub struct Parsed {
    pub work: Work,
    pub head: Option<Head>,
    pub title: String,
    pub reason: Option<&'static str>,
    pub occurrences: Vec<Occurrence>,
}
pub(super) fn is_markdown(path: &str) -> bool {
    matches!(
        path.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "md" | "markdown" | "mdx"
    )
}

pub fn parse(work: Work, mut head: Option<Head>) -> Result<Parsed, StorageError> {
    let mut title = String::new();
    let mut reason = None;
    let mut occurrences = Vec::new();
    if let Some(h) = head.as_mut() {
        let markdown = is_markdown(&h.path);
        title = if markdown {
            crate::retrieval::text::fallback_title_from_path(&h.path)
        } else {
            h.path.rsplit('/').next().unwrap_or(&h.path).to_owned()
        };
        if h.unindexed_reason.is_some() {
            reason = h.unindexed_reason;
        } else if h.kind == "text" && h.byte_length > MAX_DOCUMENT_BYTES as i64 {
            reason = Some("byte-bound");
        } else if let Some(text) = h.text.take() {
            if hex_sha256(text.as_bytes()) != h.hash {
                return Err(StorageError::BlobIntegrity {
                    sha256: h.hash.clone(),
                });
            }
            if markdown {
                if let Some(heading) = first_heading(&text) {
                    title = heading
                        .chars()
                        .take(crate::retrieval::text::MAX_TITLE_CHARS)
                        .collect();
                }
                match extract(&text) {
                    Ok(rows) => occurrences = rows,
                    Err(()) => reason = Some("parse-refused"),
                }
            }
        }
    }
    Ok(Parsed {
        work,
        head,
        title,
        reason,
        occurrences,
    })
}
// A list marker changes the column from which a continuation or fence is
// indented. Keep these columns while inside the list, including blank lines.
fn list_content(line: &[u8]) -> Option<usize> {
    let marker = match line.first()? {
        b'-' | b'+' | b'*' => 1,
        b'0'..=b'9' => {
            let digits = line
                .iter()
                .take(9)
                .take_while(|c| c.is_ascii_digit())
                .count();
            if !matches!(line.get(digits), Some(b'.' | b')')) {
                return None;
            }
            digits + 1
        }
        _ => return None,
    };
    let spaces = line[marker..].iter().take_while(|&&c| c == b' ').count();
    (spaces > 0).then_some(marker + if spaces > 4 { 1 } else { spaces })
}

fn blocks(text: &str) -> impl Iterator<Item = (&str, bool)> {
    let mut fence: Option<(u8, usize, usize)> = None;
    let mut levels = Vec::new();
    text.split_inclusive('\n').map(move |line| {
        let bytes = line.as_bytes();
        let mut indent = bytes.iter().take_while(|&&c| c == b' ').count();
        let mut rest = &bytes[indent..];
        // A blank line terminates inline code spans, but not a fence.
        if rest.iter().all(u8::is_ascii_whitespace) {
            return (line, true);
        }
        if let Some((marker, width, base)) = fence {
            if indent >= base {
                let run = rest.iter().take_while(|&&c| c == marker).count();
                if indent - base <= 3
                    && run >= width
                    && rest[run..].iter().all(u8::is_ascii_whitespace)
                {
                    fence = None;
                }
                return (line, true);
            }
            fence = None;
        }
        while levels.last().is_some_and(|&column| column > indent) {
            levels.pop();
        }
        let mut base = levels.last().copied().unwrap_or(0);
        if indent - base >= 4 {
            return (line, true);
        }
        if thematic_break(rest) {
            return (line, true);
        }
        if let Some(prefix) = list_content(rest) {
            indent += prefix;
            levels.push(indent);
            base = indent;
            rest = &rest[prefix..];
            if rest.starts_with(b"    ") {
                return (line, true);
            }
        }
        if let Some(&marker) = rest.first()
            && matches!(marker, b'`' | b'~')
        {
            let width = rest.iter().take_while(|&&c| c == marker).count();
            if width >= 3 && (marker != b'`' || !rest[width..].contains(&marker)) {
                fence = Some((marker, width, base));
                return (line, true);
            }
        }
        (line, false)
    })
}

pub(crate) fn first_heading(text: &str) -> Option<String> {
    let body = crate::retrieval::text::strip_markdown_frontmatter(text);
    blocks(body).find_map(|(line, code)| {
        if code {
            return None;
        }
        let title = line.trim_start().strip_prefix("# ")?.trim();
        // Closing hashes need a separator. Keep literal suffixes such as C#.
        let bare = title.trim_end_matches('#');
        let title = if bare.is_empty() || bare.ends_with([' ', '\t']) {
            bare.trim_end()
        } else {
            title
        };
        (!title.is_empty()).then(|| title.chars().take(4096).collect())
    })
}

// Code masking preserves offsets into the original document.
fn code_mask(text: &str) -> Vec<bool> {
    let b = text.as_bytes();
    let mut mask = vec![false; b.len()];
    let mut offset = 0;
    for (line, code) in blocks(text) {
        if code {
            mask[offset..offset + line.len()].fill(true);
        }
        offset += line.len();
    }
    let mut i = 0;
    while i < b.len() {
        if mask[i] {
            i += 1;
            continue;
        }
        if b[i..].starts_with(b"<!--") {
            let end = text[i + 4..].find("-->").map_or(b.len(), |n| i + 4 + n + 3);
            mask[i..end].fill(true);
            i = end;
        } else if b[i] == b'`' && !escaped(b, i) {
            let n = b[i..].iter().take_while(|&&c| c == b'`').count();
            let mut j = i + n;
            let mut end = None;
            while j < b.len() && !mask[j] {
                if b[j] == b'`' {
                    let m = b[j..].iter().take_while(|&&c| c == b'`').count();
                    if n == m {
                        end = Some(j + m);
                        break;
                    }
                    j += m;
                } else {
                    j += 1;
                }
            }
            if let Some(end) = end {
                mask[i..end].fill(true);
                i = end;
            } else {
                i += n;
            }
        } else {
            i += 1;
        }
    }
    mask
}
fn escaped(b: &[u8], i: usize) -> bool {
    b[..i].iter().rev().take_while(|&&c| c == b'\\').count() % 2 == 1
}
fn local(literal: &str) -> bool {
    let s = literal.trim();
    if s.is_empty() || s.starts_with("//") || s.contains('\0') {
        return false;
    }
    if let Some((scheme, _)) = s.split_once(':')
        && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    {
        return false;
    }
    true
}

fn thematic_break(line: &[u8]) -> bool {
    let Some(&marker) = line.first() else {
        return false;
    };
    matches!(marker, b'*' | b'-' | b'_')
        && line.iter().all(|&c| c == marker || c.is_ascii_whitespace())
        && line.iter().filter(|&&c| c == marker).count() >= 3
}

// The table writer escapes label separators. An identical escape in prose
// belongs to the target itself, so only interpret it inside a table.
fn table_rows(text: &str, mask: &[bool]) -> Vec<bool> {
    let mut rows = Vec::new();
    if !text.contains("\\|") {
        return rows;
    }
    let mut width = None;
    let mut lines = text.split_inclusive('\n').peekable();
    let mut offset = 0;
    while let Some(line) = lines.next() {
        let start = offset;
        offset += line.len();
        let body = line.trim();
        // A code block masks the whole line. Inline code can be the first cell.
        if body.is_empty()
            || mask[start..offset].iter().all(|&masked| masked)
            || line.starts_with("    ")
            || line.trim_start_matches(' ').starts_with('\t')
            || line.starts_with("<!--")
            || body.starts_with("```")
            || thematic_break(body.as_bytes())
            || list_content(body.as_bytes()).is_some()
            || body.starts_with(['#', '>'])
        {
            width = None;
            continue;
        }
        // Count genuine separators before dropping the optional outer pipes.
        let separators = body
            .match_indices('|')
            .filter(|(i, _)| !escaped(body.as_bytes(), *i))
            .count();
        let closed = body.ends_with('|') && !escaped(body.as_bytes(), body.len() - 1);
        let count = separators + 1 - usize::from(body.starts_with('|')) - usize::from(closed);
        if width.is_some_and(|columns| count > columns) {
            width = None;
        }
        if width.is_none()
            && separators > 0
            && !body.starts_with('<')
            && let Some(next) = lines.peek()
            && !mask[offset]
            && !next.starts_with("    ")
            && !next.contains('\t')
        {
            let rule = next.trim();
            let rule = rule.strip_prefix('|').unwrap_or(rule);
            let rule = rule.strip_suffix('|').unwrap_or(rule);
            if next.contains('|')
                && rule.split('|').count() == count
                && rule.split('|').all(|cell| {
                    let cell = cell.trim();
                    let cell = cell.strip_prefix(':').unwrap_or(cell);
                    let cell = cell.strip_suffix(':').unwrap_or(cell);
                    !cell.is_empty() && cell.bytes().all(|c| c == b'-')
                })
            {
                width = Some(count);
            }
        }
        if width.is_some() && body.contains("\\|") {
            rows.resize(offset, false);
            rows[start..offset].fill(true);
        }
    }
    rows
}

fn label_end(bytes: &[u8], mask: &[bool], start: usize) -> Option<usize> {
    let mut images = Vec::new();
    let mut escape_next = false;
    for (i, &byte) in bytes
        .iter()
        .enumerate()
        .skip(start + 1)
        .take(MAX_LITERAL_BYTES * 2)
    {
        if mask[i] {
            return None;
        }
        if escape_next {
            escape_next = false;
            continue;
        }
        match byte {
            b'\\' => escape_next = true,
            b'[' => images.push(bytes[i - 1] == b'!'),
            b']' => {
                let Some(image) = images.pop() else {
                    return Some(i);
                };
                // Inner links take precedence. An image can be the outer link's label.
                if !image && bytes.get(i + 1) == Some(&b'(') {
                    return None;
                }
            }
            _ => {}
        }
    }
    None
}

pub fn extract(text: &str) -> Result<Vec<Occurrence>, ()> {
    let b = text.as_bytes();
    let mask = code_mask(text);
    let tables = table_rows(text, &mask);
    let mut utf16 = vec![0; b.len() + 1];
    let mut lines = vec![1; b.len() + 1];
    let mut units = 0;
    let mut line = 1;
    for (i, c) in text.char_indices() {
        for j in i..i + c.len_utf8() {
            utf16[j] = units;
            lines[j] = line;
        }
        units += c.len_utf16();
        if c == '\n' || (c == '\r' && b.get(i + 1) != Some(&b'\n')) {
            line += 1;
        }
    }
    utf16[b.len()] = units;
    lines[b.len()] = line;
    let mut out = Vec::new();
    // Independent scans keep a malformed Markdown label from hiding wikilinks.
    for wiki_only in [true, false] {
        let (mut trimmed_start, mut line_end) = (0, 0);
        let mut i = 0;
        while i < b.len() {
            if (wiki_only && !b[i..].starts_with(b"[[")) || mask[i] || b[i] != b'[' || escaped(b, i)
            {
                i += 1;
                continue;
            }
            if i > 0 && b[i - 1] == b'!' {
                i += 1;
                continue;
            }
            let (kind, literal, destination, end) = if wiki_only {
                // Match the renderer's one-line, 500 UTF-16 unit wikilink span.
                let close = b[i + 2..]
                    .iter()
                    .take(2001)
                    .position(|&c| c == b']' || c == b'\n' || c == b'\r');
                let Some(close) = close.map(|n| i + 2 + n) else {
                    i += 1;
                    continue;
                };
                if b[close] != b']'
                    || b.get(close + 1) != Some(&b']')
                    || close == i + 2
                    || utf16[close] - utf16[i + 2] > 500
                {
                    i += 1;
                    continue;
                }
                let inner = &text[i + 2..close];
                let target = if tables.get(i) == Some(&true) {
                    inner.split_once('|').map_or(inner, |(target, _)| {
                        target.strip_suffix('\\').unwrap_or(target)
                    })
                } else {
                    inner
                        .match_indices('|')
                        .find(|(at, _)| !escaped(inner.as_bytes(), *at))
                        .map_or(inner, |(at, _)| &inner[..at])
                };
                let start = i + 2 + target.len() - target.trim_start().len();
                let literal = target.trim();
                (
                    "wikilink",
                    literal.to_owned(),
                    start..start + literal.len(),
                    close + 2,
                )
            } else {
                // A malformed or long label is text. Resume scanning instead of
                // refusing every other occurrence in the document.
                let Some(close) = label_end(b, &mask, i) else {
                    i += 1;
                    continue;
                };
                let mut j = close + 1;
                if b.get(j) != Some(&b'(') {
                    i += 1;
                    continue;
                }
                let start = j + 1;
                j = start;
                let mut depth = 0;
                let mut angle = false;
                while j < b.len() && j - start <= MAX_LITERAL_BYTES && b[j] != b'\n' {
                    if !escaped(b, j) {
                        match b[j] {
                            b'<' if depth == 0 => angle = true,
                            b'>' if angle => angle = false,
                            b'(' if !angle => depth += 1,
                            b')' if !angle && depth == 0 => break,
                            b')' if !angle => depth -= 1,
                            _ => {}
                        }
                    }
                    j += 1;
                }
                if b.get(j) != Some(&b')') || !text.is_char_boundary(j) {
                    i += 1;
                    continue;
                }
                let raw = text[start..j].trim();
                let raw_start = j - text[start..j].trim_start().len();
                let (href, written) = if let Some(inside) = raw.strip_prefix('<') {
                    let href = inside.split('>').next().unwrap_or("");
                    let closed = usize::from(inside.len() > href.len());
                    (href, raw_start..raw_start + 1 + href.len() + closed)
                } else {
                    let mut end = raw.len();
                    for (k, c) in raw.char_indices() {
                        if c.is_whitespace() && !escaped(raw.as_bytes(), k) {
                            end = k;
                            break;
                        }
                    }
                    (&raw[..end], raw_start..raw_start + end)
                };
                let mut dest = String::new();
                let mut chars = href.chars();
                while let Some(c) = chars.next() {
                    if c == '\\' {
                        if let Some(next) = chars.next() {
                            dest.push(next);
                        }
                    } else {
                        dest.push(c);
                    }
                }
                ("markdown", dest, written, j + 1)
            };
            if end - i > MAX_LITERAL_BYTES * 2 || literal.len() > MAX_LITERAL_BYTES {
                i += 1;
                continue;
            }
            if !mask[i..end].iter().any(|x| *x) && local(&literal) {
                if out.len() == MAX_OCCURRENCES {
                    return Err(());
                }
                // Each pass moves forward. Even a multiline label can only
                // leave this line, never return to it.
                if i >= line_end {
                    let start = text[..i].rfind(['\n', '\r']).map_or(0, |n| n + 1);
                    line_end = text[i..].find(['\n', '\r']).map_or(text.len(), |n| i + n);
                    trimmed_start = line_end - text[start..line_end].trim_start().len();
                }
                let link_chars = text[i..end.min(line_end)].chars().take(161).count();
                let context = (160 - link_chars.min(160)) / 2;
                let before = &text[trimmed_start..i];
                let window_start = if context == 0 {
                    i
                } else {
                    before
                        .char_indices()
                        .rev()
                        .nth(context - 1)
                        .map_or(trimmed_start, |(n, _)| trimmed_start + n)
                };
                let window_end = text[window_start..line_end]
                    .char_indices()
                    .nth(160)
                    .map_or(line_end, |(n, _)| window_start + n);
                let mut snippet = String::new();
                if window_start > trimmed_start {
                    snippet.push('…');
                }
                let highlight_start =
                    snippet.encode_utf16().count() + text[window_start..i].encode_utf16().count();
                snippet.push_str(&text[window_start..window_end]);
                let highlight_end =
                    highlight_start + text[i..end.min(window_end)].encode_utf16().count();
                if window_end < line_end {
                    snippet.push('…');
                }
                let fragment = literal.split_once('#').map(|(_, f)| f.to_owned());
                out.push(Occurrence {
                    literal,
                    kind,
                    destination,
                    fragment,
                    start_utf16: utf16[i],
                    end_utf16: utf16[end],
                    line: lines[i],
                    snippet,
                    highlight_start,
                    highlight_end,
                });
            }
            i = end;
        }
    }
    out.sort_by_key(|o| o.start_utf16);
    Ok(out)
}
