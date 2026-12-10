//! The Markdown file text a rich document settles to.

use super::{ContentKind, MarkdownWriteSafety, Projection, Ydoc};

/// Proves the text a note settles to when the Node Markdown reader built its
/// source.
pub trait MarkdownReader<E> {
    /// `Some(text)` when the reader proves the note settles to `text`, `None`
    /// when it settles to `canonical`. `MarkdownReaderPending` asks the caller
    /// to await the proof outside the writer and settle again.
    fn proved_text(&self, doc: &Ydoc, canonical: &str) -> Result<Option<String>, E>;
}

impl<E, F: Fn(&Ydoc, &str) -> Result<Option<String>, E>> MarkdownReader<E> for F {
    fn proved_text(&self, doc: &Ydoc, canonical: &str) -> Result<Option<String>, E> {
        self(doc, canonical)
    }
}

impl Ydoc {
    /// The Markdown file text this document settles to, from its canonical
    /// `projection`. Every settle and every comparison with the version's file
    /// uses it, so a settle, a later check that the version is settled, and a
    /// link rewrite agree. Other content kinds pass through.
    ///
    /// `file` reads the version's current file text, at most once and only
    /// when the rule needs it. It returns `None` when there is no file.
    ///
    /// With a `reader`, a note whose source the Node reader built keeps only
    /// what the reader proves. Without one, such a note settles by the
    /// engine's own rule and can lose the reader's spelling, so pass a reader
    /// wherever the caller can await `MarkdownReaderPending`.
    ///
    /// The rule keeps the witness source when
    /// [`Ydoc::preserved_markdown_source`] keeps it, or when the note is in
    /// format 2 and the source still rebuilds it, or when the source's body is
    /// the file's body and the source still rebuilds the document. That body
    /// is already the version's file, so keeping it writes no bytes the file
    /// did not hold, even where a Markdown reader sees structure the engine's
    /// reader keeps as text, such as raw HTML.
    pub fn settled_markdown<E>(
        &self,
        mut projection: Projection,
        file: impl FnOnce() -> Result<Option<String>, E>,
        reader: Option<&dyn MarkdownReader<E>>,
    ) -> Result<Projection, E> {
        if projection.content_kind != ContentKind::Richdoc {
            return Ok(projection);
        }
        let source = match reader {
            Some(reader) if self.has_reader_source() => {
                reader.proved_text(self, &projection.content)?
            }
            _ => self.settled_markdown_source(&projection.content, file)?,
        };
        if let Some(source) = source {
            projection.content = source;
            projection.markdown_write_safety = MarkdownWriteSafety::SourcePreserving;
        }
        Ok(projection)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{format_two_note_for_test, MARKDOWN_SOURCE_READER_META_KEY, ROOT_META};
    use super::*;
    use std::cell::Cell;
    use yrs::{Map as _, Transact as _};

    const FILE: &str = "Run [`npm install`](https://example.com) first\n";
    const CANONICAL: &str = "Run `npm install` first\n";

    fn kept_outside_save() -> Ydoc {
        let doc = format_two_note_for_test(FILE);
        doc.preserve_folded_markdown_source(FILE).unwrap();
        doc
    }

    fn settle(
        doc: &Ydoc,
        file: Option<&str>,
        reader: Option<&dyn MarkdownReader<&'static str>>,
    ) -> Result<Projection, &'static str> {
        let projection = doc.project(ContentKind::Richdoc).unwrap();
        assert_eq!(projection.content, CANONICAL);
        doc.settled_markdown(projection, || Ok(file.map(str::to_owned)), reader)
    }

    #[test]
    fn a_kept_source_is_the_settled_text() {
        let settled = settle(&kept_outside_save(), Some(FILE), None).unwrap();
        assert_eq!(settled.content, FILE);
        assert_eq!(
            settled.markdown_write_safety,
            MarkdownWriteSafety::SourcePreserving
        );
    }

    #[test]
    fn without_a_witness_the_canonical_projection_settles_unread() {
        let doc = format_two_note_for_test(CANONICAL);
        let read = Cell::new(false);
        let projection = doc.project(ContentKind::Richdoc).unwrap();
        let safety = projection.markdown_write_safety.clone();
        let settled = doc
            .settled_markdown(
                projection,
                || {
                    read.set(true);
                    Ok::<_, ()>(Some(FILE.to_owned()))
                },
                None,
            )
            .unwrap();
        assert_eq!(settled.content, CANONICAL);
        assert_eq!(settled.markdown_write_safety, safety);
        assert!(!read.get());
    }

    #[test]
    fn a_reader_built_note_keeps_only_what_the_reader_proves() {
        let doc = kept_outside_save();
        doc.doc.get_or_insert_map(ROOT_META).insert(
            &mut doc.doc.transact_mut(),
            MARKDOWN_SOURCE_READER_META_KEY,
            1.0,
        );
        assert!(doc.has_reader_source());
        let proved = |_: &Ydoc, canonical: &str| {
            assert_eq!(canonical, CANONICAL);
            Ok(Some("proved\n".to_owned()))
        };
        let refused = |_: &Ydoc, _: &str| Ok(None);
        let pending = |_: &Ydoc, _: &str| Err("pending");
        assert_eq!(
            settle(&doc, Some(FILE), Some(&proved)).unwrap().content,
            "proved\n"
        );
        assert_eq!(
            settle(&doc, Some(FILE), Some(&refused)).unwrap().content,
            CANONICAL
        );
        assert_eq!(settle(&doc, Some(FILE), Some(&pending)), Err("pending"));
        assert_eq!(settle(&doc, Some(FILE), None).unwrap().content, FILE);
    }

    #[test]
    fn the_reader_is_asked_only_for_a_reader_built_note() {
        let asked = |_: &Ydoc, _: &str| Err("asked");
        assert_eq!(
            settle(&kept_outside_save(), Some(FILE), Some(&asked))
                .unwrap()
                .content,
            FILE
        );
    }

    #[test]
    fn other_content_kinds_pass_through() {
        let doc = Ydoc::wire();
        let projection = doc.project(ContentKind::Plaintext).unwrap();
        let expected = projection.clone();
        let settled = doc
            .settled_markdown(
                projection,
                || Err("read"),
                Some(&|_: &Ydoc, _: &str| Err("asked")),
            )
            .unwrap();
        assert_eq!(settled, expected);
    }
}
