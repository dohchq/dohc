//! A link read from a file as a bare URL, a bare email, or an angle-bracket
//! autolink keeps that spelling in its `spelling` attribute, so the writer
//! gives the file back its short form. This writes the same bytes as
//! `packages/ydoc-projection/src/linkSpelling.ts`.

use super::{MarkKind, TextRun};

/// What stands beside a link in its paragraph.
pub(super) enum Beside<'a> {
    Edge,
    HardBreak,
    Text(&'a TextRun),
    Other,
}

/// The bytes a link run is written as in short form, or `None` to write it in
/// brackets. Only a run whose sole mark is a link with no title, a valid
/// spelling that matches its label and destination, and plain text, a hard
/// break, or the block's edge on each side, has them. `then` is what follows
/// `after`.
pub(super) fn short_link_run(
    run: &TextRun,
    before: Beside<'_>,
    after: Beside<'_>,
    then: Beside<'_>,
) -> Option<String> {
    let [mark] = run.marks.as_slice() else {
        return None;
    };
    let attribute = |key: &str| mark.attrs.get(key).and_then(|value| value.as_str());
    if mark.kind != MarkKind::Link || attribute("title").is_some_and(|title| !title.is_empty()) {
        return None;
    }
    let opens = match before {
        Beside::Edge | Beside::HardBreak => true,
        Beside::Text(run) => run.marks.is_empty() && run.text.ends_with([' ', '\t', '\n']),
        Beside::Other => false,
    };
    let closes = match after {
        Beside::Edge | Beside::HardBreak => true,
        Beside::Text(run) => {
            let rest = run.text.trim_start_matches(['.', ',', ':', '!', '?']);
            // Punctuation alone must end the line, or what follows it could join the URL.
            run.marks.is_empty()
                && if rest.is_empty() {
                    matches!(then, Beside::Edge | Beside::HardBreak)
                } else {
                    rest.starts_with([' ', '\t', '\n'])
                }
        }
        Beside::Other => false,
    };
    if !opens || !closes {
        return None;
    }
    short_link(attribute("spelling")?, &run.text, attribute("href")?)
}

/// The short spelling's bytes for a link with this label and destination, if it has one.
pub(super) fn short_link(spelling: &str, text: &str, href: &str) -> Option<String> {
    if !text.chars().all(plain) || holds_reference(text) {
        return None;
    }
    let email = is_email(text) && href.strip_prefix("mailto:") == Some(text);
    let web = href == text && starts_with_ignoring_case(text, &["http://", "https://"]);
    // A bare form must also read back whole: `++` starts an underline inside an email.
    let bare = !loose_underscore(text);
    match spelling {
        "angle" if email || web => Some(format!("<{text}>")),
        "bareEmail" if email && bare && !text.contains("++") => Some(text.to_owned()),
        "bareUrl" if !bare || text.ends_with(['?', '!', '.', ',', ':', ';', '\'', '_']) => None,
        "bareUrl"
            if web
                || (text
                    .strip_prefix("www.")
                    .and_then(|rest| rest.chars().next())
                    .is_some_and(|next| next.is_ascii_alphanumeric())
                    && href.strip_prefix("http://") == Some(text)) =>
        {
            Some(text.to_owned())
        }
        _ => None,
    }
}

/// Printable ASCII without what a reader could take as other syntax: a
/// backslash, a table pipe, quotes, angle and square brackets, `*`, `~`, and
/// backticks, and parentheses, whose balance decides where a bare URL ends.
fn plain(character: char) -> bool {
    matches!(character, '!' | '#'..='\'' | '+'..=';' | '=' | '?'..='Z' | '^' | '_' | 'a'..='{' | '}')
}

/// Whether `text` holds a character reference the reader would decode.
fn holds_reference(text: &str) -> bool {
    text.match_indices('&').any(|(at, _)| {
        let rest = &text[at + 1..];
        let name = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'#')
            .count();
        name > 0 && rest[name..].starts_with(';')
    })
}

/// Whether one of `prefixes`, in any case, starts `text`, followed by an ASCII
/// letter or digit.
fn starts_with_ignoring_case(text: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|prefix| {
        text.get(..prefix.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
            && text[prefix.len()..]
                .chars()
                .next()
                .is_some_and(|next| next.is_ascii_alphanumeric())
    })
}

/// Whether `text` holds an underscore a reader could take as emphasis: one not
/// between two ASCII letters or digits.
fn loose_underscore(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.iter().enumerate().any(|(at, byte)| {
        *byte == b'_'
            && !(at > 0
                && bytes[at - 1].is_ascii_alphanumeric()
                && bytes.get(at + 1).is_some_and(u8::is_ascii_alphanumeric))
    })
}

/// `^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]*[A-Za-z0-9])+$`
pub(super) fn is_email(text: &str) -> bool {
    let Some((local, domain)) = text.split_once('@') else {
        return false;
    };
    let label = |part: &str| {
        part.bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    };
    let mut labels = domain.split('.');
    let first = labels.next().unwrap_or_default();
    let rest: Vec<&str> = labels.collect();
    !local.is_empty()
        && local
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
        && !first.is_empty()
        && label(first)
        && !rest.is_empty()
        && rest.iter().all(|part| {
            label(part)
                && part
                    .bytes()
                    .last()
                    .is_some_and(|byte| byte.is_ascii_alphanumeric())
        })
}

/// Whether `text`, an email, is one marked reads between angle brackets: each
/// label of its domain 1 to 63 letters, digits and inner hyphens.
pub(super) fn angle_email(text: &str) -> bool {
    text.split_once('@').is_some_and(|(_, domain)| {
        domain.split('.').all(|label| {
            (1..=63).contains(&label.len()) && !label.starts_with('-') && !label.ends_with('-')
        })
    })
}

#[cfg(test)]
mod tests {
    use super::short_link;
    use crate::ydoc::{ContentKind, Ydoc};
    use base64::Engine as _;

    const WITNESSES: &str = include_str!(
        "../../../../packages/ydoc-projection/src/fixtures/link-spelling-witness.json"
    );

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Witnessed {
        link_spelling: bool,
        source: String,
        canonical: String,
        update: String,
    }

    #[test]
    fn writes_each_note_as_typescript_does_and_keeps_what_it_kept_of_its_file_before() {
        let notes: Vec<Witnessed> = serde_json::from_str(WITNESSES).expect("the notes parse");
        assert_eq!(notes.len(), 2);
        for note in notes {
            let doc = Ydoc::wire();
            let update = base64::engine::general_purpose::STANDARD
                .decode(&note.update)
                .expect("the note's update is base64");
            doc.apply(&update).expect("the note's update applies");
            let canonical = doc
                .project(ContentKind::Richdoc)
                .expect("it writes")
                .content;
            assert_eq!(canonical, note.canonical, "{}", note.link_spelling);
            // The engine reads each short link with its spelling, so it proves
            // the file's bytes for the note that kept them, and for the note
            // from before short links it writes the note's own Markdown.
            assert!(note.source.contains("https://a.example and <b@c.example>"));
            let kept = note.link_spelling.then_some(note.source.as_str());
            assert_eq!(doc.preserved_markdown_source(&canonical).as_deref(), kept);
            assert_eq!(doc.reprojected_markdown_source(&canonical).as_deref(), kept);
        }
    }

    #[test]
    fn short_spellings_match_their_label_and_destination() {
        let cases = [
            (
                "bareUrl",
                "https://a.example/x_y",
                "https://a.example/x_y",
                Some("https://a.example/x_y"),
            ),
            (
                "bareUrl",
                "www.a.example",
                "http://www.a.example",
                Some("www.a.example"),
            ),
            ("bareUrl", "https://a.example.", "https://a.example.", None),
            (
                "bareUrl",
                "https://a.example/(x)",
                "https://a.example/(x)",
                None,
            ),
            (
                "bareUrl",
                "https://a.example/&amp;",
                "https://a.example/&amp;",
                None,
            ),
            ("bareUrl", "https://a.example", "https://b.example", None),
            (
                "bareEmail",
                "a.b@c.example",
                "mailto:a.b@c.example",
                Some("a.b@c.example"),
            ),
            ("bareEmail", "a@c.example-", "mailto:a@c.example-", None),
            (
                "angle",
                "https://a.example",
                "https://a.example",
                Some("<https://a.example>"),
            ),
            (
                "angle",
                "a@c.example",
                "mailto:a@c.example",
                Some("<a@c.example>"),
            ),
            ("angle", "ftp://a.example", "ftp://a.example", None),
            (
                "angle",
                "https://a.example/a b",
                "https://a.example/a b",
                None,
            ),
            ("other", "https://a.example", "https://a.example", None),
        ];
        for (spelling, text, href, expected) in cases {
            assert_eq!(
                short_link(spelling, text, href).as_deref(),
                expected,
                "{spelling} {text}"
            );
        }
    }
}
