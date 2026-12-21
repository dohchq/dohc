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
pub fn parse(work: Work, mut head: Option<Head>) -> Result<Parsed, StorageError> {
    let mut title = String::new();
    let mut reason = None;
    let mut occurrences = Vec::new();
    if let Some(h) = head.as_mut() {
        title = h.path.rsplit('/').next().unwrap_or(&h.path).to_owned();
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
            let extension = h.path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
            if matches!(extension.as_str(), "md" | "markdown" | "mdx") {
                if let Some(t) = text.lines().find_map(|l| l.strip_prefix("# ")) {
                    title = t.chars().take(160).collect();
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
// Code masking preserves offsets into the original document.
fn code_mask(text: &str) -> Vec<bool> {
    let b = text.as_bytes();
    let mut mask = vec![false; b.len()];
    let mut fence: Option<(u8, usize)> = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let bytes = line.as_bytes();
        let indent = bytes.iter().take_while(|&&c| c == b' ').count();
        let trimmed = &bytes[indent..];
        let marker = trimmed.first().copied().unwrap_or(0);
        let count = trimmed.iter().take_while(|&&c| c == marker).count();
        if let Some((m, n)) = fence {
            mask[offset..offset + line.len()].fill(true);
            if indent <= 3
                && marker == m
                && count >= n
                && trimmed[count..].iter().all(u8::is_ascii_whitespace)
            {
                fence = None;
            }
        } else if indent >= 4 || (indent <= 3 && matches!(marker, b'`' | b'~') && count >= 3) {
            mask[offset..offset + line.len()].fill(true);
            if indent <= 3 {
                fence = Some((marker, count));
            }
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
            while j < b.len() {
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
pub fn extract(text: &str) -> Result<Vec<Occurrence>, ()> {
    let b = text.as_bytes();
    let mask = code_mask(text);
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
                let target = text[i + 2..close].split('|').next().unwrap_or("");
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
                let close = b[i + 1..]
                    .iter()
                    .take(MAX_LITERAL_BYTES * 2)
                    .position(|&c| c == b']');
                let Some(close) = close.map(|n| i + 1 + n) else {
                    i += 1;
                    continue;
                };
                let mut j = close + 1;
                if b.get(j) != Some(&b'(') {
                    i = j;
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
                    i = close + 1;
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
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snippets_follow_each_pass_across_line_breaks_and_utf16_pairs() {
        let text = "\u{3000}😀 [x](a) [[b]]\r\n  [[c]] [d](e)\r [f\ng](h) [[i]]";
        let links = extract(text).unwrap();
        let expected = [
            (1, "😀 [x](a) [[b]]", 3, 9),
            (1, "😀 [x](a) [[b]]", 10, 15),
            (2, "[[c]] [d](e)", 0, 5),
            (2, "[[c]] [d](e)", 6, 12),
            (3, "[f", 0, 2),
            (4, "g](h) [[i]]", 6, 11),
        ];
        assert_eq!(links.len(), expected.len());
        for (link, expected) in links.iter().zip(expected) {
            assert_eq!(
                (
                    link.line,
                    link.snippet.as_str(),
                    link.highlight_start,
                    link.highlight_end
                ),
                expected
            );
        }
    }

    #[test]
    fn refuses_instead_of_certifying_a_truncated_document() {
        assert!(extract(&"[[a]] ".repeat(MAX_OCCURRENCES + 1)).is_err());
    }
}
