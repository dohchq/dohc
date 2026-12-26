//! Link mark destinations, located and restaged as `wikilinks.rs` does for
//! wikilink elements. One link is the run of letters and embeds in a row whose
//! `link` formatting holds the same attributes.
use super::*;
use std::ops::Range;
use yrs::types::Attrs;

pub(super) type LinkProjection = (String, Vec<(Range<usize>, usize)>);
type LinkAttrs = Arc<HashMap<String, Any>>;

// Restaging a destination can widen or narrow its whole table column.
// Match all surrounding text, allowing only the writer's cell padding
// and separator widths to differ. Return offsets in the original bytes.
fn rendered_tables(markdown: &str) -> Vec<Range<usize>> {
    let mut tables: Vec<Range<usize>> = Vec::new();
    let mut previous_row = None;
    let mut start = 0;
    for line in markdown.split_inclusive('\n') {
        let end = start + line.len();
        // Quoted and indented tables may have a prefix before the opening pipe.
        let row = line
            .trim_end()
            .split_once("| ")
            .map(|(_, row)| row)
            .filter(|row| row.ends_with(" |"));
        if let (Some(header), Some(row)) = (previous_row, row) {
            if let Some(table) = tables.last_mut().filter(|table| table.end == start) {
                table.end = end;
            } else if table_delimiter_candidate(row) && parse_table_delimiter(row, true).is_some() {
                tables.push(header..end);
            }
        }
        previous_row = row.map(|_| start);
        start = end;
    }
    tables
}

fn advance_gap(
    original: &mut &str,
    mut gap: &str,
    in_table: &impl Fn(usize) -> bool,
) -> Option<()> {
    if let Some(rest) = original.strip_prefix(gap) {
        *original = rest;
        return Some(());
    }
    while !gap.is_empty() {
        let common = original
            .bytes()
            .zip(gap.bytes())
            .take_while(|(a, b)| a == b)
            .count();
        if !original.is_char_boundary(common) || !gap.is_char_boundary(common) {
            return None;
        }
        let matched = &gap[..common];
        *original = &original[common..];
        gap = &gap[common..];
        if gap.is_empty() {
            break;
        }
        if !in_table(original.len()) {
            return None;
        }
        if matched.ends_with(' ')
            && original.trim_start_matches(' ').starts_with('|')
            && gap.trim_start_matches(' ').starts_with('|')
        {
            *original = original.trim_start_matches(' ');
            gap = gap.trim_start_matches(' ');
        } else if matched.ends_with("---")
            && original
                .trim_start_matches('-')
                .trim_start_matches(':')
                .starts_with(" |")
            && gap
                .trim_start_matches('-')
                .trim_start_matches(':')
                .starts_with(" |")
        {
            *original = original.trim_start_matches('-');
            gap = gap.trim_start_matches('-');
        } else {
            return None;
        }
    }
    Some(())
}

#[derive(Clone, Copy)]
pub(super) enum SpanKind {
    Letters,
    Destination,
    Wikilink,
}

pub(super) fn projected_spans<'a>(
    original: String,
    marked: &str,
    prefix: &str,
    replacements: impl IntoIterator<Item = (usize, std::borrow::Cow<'a, str>)>,
    kind: SpanKind,
) -> Result<LinkProjection, CollabError> {
    let name = match kind {
        SpanKind::Letters => "typed letters",
        SpanKind::Destination => "link",
        SpanKind::Wikilink => "wikilink",
    };
    let changed = || CollabError::Corrupt {
        reason: format!("{name} projection changed"),
    };
    let written: Vec<_> = replacements.into_iter().collect();
    let mut hits = Vec::new();
    for (ordinal, value) in &written {
        let marker = format!("{prefix}{ordinal}End");
        for (n, (at, _)) in marked.match_indices(&marker).enumerate() {
            // Opening a second mark can close a link, then reopen it.
            if n != 0 {
                match kind {
                    SpanKind::Destination => {}
                    SpanKind::Letters => {
                        return Err(CollabError::Corrupt {
                            reason: "ambiguous typed letters".into(),
                        })
                    }
                    SpanKind::Wikilink => {
                        return Err(CollabError::Corrupt {
                            reason: "ambiguous wikilink element".into(),
                        })
                    }
                }
            }
            hits.push((at..at + marker.len(), *ordinal, value.as_ref()));
        }
    }
    hits.sort_by_key(|(range, ..)| range.start);
    let tables = rendered_tables(&original);
    let in_table = |left: usize| {
        let at = original.len() - left;
        tables
            .get(tables.partition_point(|table| table.end <= at))
            .is_some_and(|table| table.contains(&at))
    };
    let mut remaining = original.as_str();
    let mut cursor = 0;
    let mut spans = Vec::with_capacity(hits.len());
    for (range, ordinal, written) in hits {
        advance_gap(&mut remaining, &marked[cursor..range.start], &in_table).ok_or_else(changed)?;
        let start = original.len() - remaining.len();
        if let Some(rest) = remaining.strip_prefix(written) {
            remaining = rest;
        } else {
            if !in_table(remaining.len()) {
                return Err(changed());
            }
            let cell = prepare_rendered_table_cell(written)?;
            remaining = remaining.strip_prefix(&cell).ok_or_else(changed)?;
        }
        let end = original.len() - remaining.len();
        cursor = range.end;
        if matches!(kind, SpanKind::Letters) && written.ends_with(is_js_whitespace) {
            // Only the table writer collapses the marker's two spaces. A
            // paragraph or code sample can look exactly like a padded table.
            let tail = &marked[cursor..];
            if let Some(rest) = tail.strip_prefix(LETTER_SUFFIX) {
                cursor = marked.len() - rest.len();
            } else {
                let rest = tail.strip_prefix(" T").ok_or_else(changed)?;
                cursor = marked.len() - rest.len();
                // The cell was trimmed before padding. Those final spaces
                // have no corresponding letters in the displayed text.
                if original[start..end].ends_with(' ')
                    && remaining.trim_start_matches(' ').starts_with('|')
                {
                    return Err(changed());
                }
            }
        }
        spans.push((start..end, ordinal));
    }
    advance_gap(&mut remaining, &marked[cursor..], &in_table).ok_or_else(changed)?;
    if !remaining.is_empty() {
        return Err(changed());
    }
    Ok((original, spans))
}

pub(super) struct LinkMark {
    holder: yrs::TextRef,
    /// The run's place in its text, in the UTF-16 units a wire doc counts.
    units: Range<u32>,
    attrs: LinkAttrs,
}

impl LinkMark {
    fn href(&self) -> Option<&str> {
        match self.attrs.get("href") {
            Some(Any::String(href)) => Some(href),
            _ => None,
        }
    }

    /// Format the whole run with the same attributes and another destination.
    pub(super) fn set_href(&self, txn: &mut yrs::TransactionMut, href: &str) {
        let mut attrs = (*self.attrs).clone();
        attrs.insert("href".to_owned(), Any::from(href));
        let formatting = Attrs::from([(Arc::from("link"), Any::Map(Arc::new(attrs)))]);
        let (start, len) = (self.units.start, self.units.end - self.units.start);
        self.holder.format(txn, start, len, formatting);
    }
}

fn visit_runs<T: ReadTxn, X: Text>(txn: &T, text: &X, mut visit: impl FnMut(u32, &Attrs)) {
    let _ = text.try_visit_diff(txn, |chunk| {
        match chunk {
            TextDiffChunk::Text {
                text, attributes, ..
            } => visit(text.encode_utf16().count() as u32, attributes),
            TextDiffChunk::Embed { attributes, .. } => visit(1, attributes),
        }
        Ok::<_, ()>(())
    });
}

// Probe how the writer treats spaces only when a run can end in padding.
const LETTER_SUFFIX: &str = "  T";

/// Letters a note holds as text, such as a link someone typed that the editor
/// keeps as letters.
pub(super) struct Letters {
    holder: yrs::TextRef,
    /// The holder's place among the note's texts.
    text: usize,
    /// The run's place in its text, in the UTF-16 units a wire doc counts.
    units: Range<u32>,
    attrs: Attrs,
}

impl Letters {
    /// Replace the run with `letters` under the same formatting.
    pub(super) fn replace(&self, txn: &mut yrs::TransactionMut, letters: &str) {
        let (start, len) = (self.units.start, self.units.end - self.units.start);
        self.holder.remove_range(txn, start, len);
        self.holder
            .insert_with_attributes(txn, start, letters, self.attrs.clone());
    }
}

/// Each run of `letters` inside one stretch of like formatting. A stretch
/// can be stored in several pieces, such as after a typo was fixed inside it.
fn find_letters<T: ReadTxn, X: Text>(
    txn: &T,
    text: &X,
    letters: &str,
    mut found: impl FnMut(Range<u32>, &Attrs),
) {
    let mut stretches: Vec<(u32, String, Attrs)> = Vec::new();
    let mut at = 0;
    let _ = text.try_visit_diff(txn, |chunk| {
        match chunk {
            TextDiffChunk::Text {
                text,
                attributes,
                continues_previous,
            } => {
                match stretches.last_mut() {
                    Some((_, stretch, _)) if continues_previous => stretch.push_str(text),
                    _ => stretches.push((at, text.to_owned(), attributes.clone())),
                }
                at += text.encode_utf16().count() as u32;
            }
            TextDiffChunk::Embed { .. } => at += 1,
        }
        Ok::<_, ()>(())
    });
    let units = letters.encode_utf16().count() as u32;
    // A link written in a short form, such as a bare URL, shows its address
    // as its text, which holds no typed link.
    let short = |attrs: &Attrs| {
        matches!(attrs.get("link"), Some(Any::Map(link))
            if matches!(link.get("spelling"), Some(Any::String(_))))
    };
    for (at, stretch, attrs) in stretches.iter().filter(|(_, _, attrs)| !short(attrs)) {
        for (index, _) in stretch.match_indices(letters) {
            let start = at + stretch[..index].encode_utf16().count() as u32;
            found(start..start + units, attrs);
        }
    }
}

fn collect<T: ReadTxn>(txn: &T, holder: yrs::TextRef, links: &mut Vec<LinkMark>) {
    let mut at = 0;
    let mut found: Vec<(Range<u32>, LinkAttrs)> = Vec::new();
    let mut visit = |units: u32, attributes: &Attrs| {
        if let Some(Any::Map(attrs)) = attributes.get("link") {
            match found.last_mut() {
                Some((range, prior)) if range.end == at && prior == attrs => range.end += units,
                _ => found.push((at..at + units, attrs.clone())),
            }
        }
        at += units;
    };
    visit_runs(txn, &holder, &mut visit);
    links.extend(found.into_iter().map(|(units, attrs)| LinkMark {
        holder: holder.clone(),
        units,
        attrs,
    }));
}

impl Ydoc {
    /// Every link in body order. The order is the ordinal both
    /// [`Ydoc::link_spans`] and [`Ydoc::stage_link_targets`] use.
    pub(super) fn link_marks(&self) -> Vec<LinkMark> {
        let texts = self.body_texts();
        let txn = self.doc.transact();
        let mut links = Vec::new();
        for holder in texts {
            collect(&txn, holder, &mut links);
        }
        links
    }

    /// The note's texts in body order.
    fn body_texts(&self) -> Vec<yrs::TextRef> {
        let body = self.doc.get_or_insert_xml_fragment(ROOT_BODY);
        if let Some((sequence, _)) = self.body_roots(&body) {
            return vec![sequence];
        }
        let txn = self.doc.transact();
        let mut texts = Vec::new();
        let mut pending: Vec<_> = body.children(&txn).collect();
        pending.reverse();
        while let Some(child) = pending.pop() {
            match child {
                XmlOut::Text(text) => texts.push(AsRef::<yrs::TextRef>::as_ref(&text).clone()),
                XmlOut::Element(element) => {
                    let children: Vec<_> = element.children(&txn).collect();
                    pending.extend(children.into_iter().rev());
                }
                XmlOut::Fragment(_) => {}
            }
        }
        texts
    }

    /// Every run of `letters` the note holds as text, in body order. The
    /// order is the ordinal both [`Ydoc::letter_spans`] and
    /// [`Ydoc::stage_link_targets`] use.
    fn letter_runs(&self, letters: &str) -> Vec<Letters> {
        let texts = self.body_texts();
        let txn = self.doc.transact();
        let mut runs = Vec::new();
        if letters.is_empty() {
            return runs;
        }
        for (text, holder) in texts.into_iter().enumerate() {
            let mut found = |units, attrs: &Attrs| {
                runs.push(Letters {
                    holder: holder.clone(),
                    text,
                    units,
                    attrs: attrs.clone(),
                });
            };
            find_letters(&txn, &holder, letters, &mut found);
        }
        runs
    }

    /// The runs `(letters, ordinal, replacement)` name, last first, so that
    /// replacing one keeps the others' places.
    pub(super) fn letter_edits(
        &self,
        edits: &[(String, usize, String)],
    ) -> Result<Vec<(Letters, String)>, CollabError> {
        let mut runs = Vec::new();
        for (letters, ordinal, replacement) in edits {
            let run = self
                .letter_runs(letters)
                .into_iter()
                .nth(*ordinal)
                .ok_or_else(|| CollabError::Corrupt {
                    reason: "typed letters disappeared".into(),
                })?;
            runs.push((run, replacement.clone()));
        }
        runs.sort_by_key(|(run, _)| std::cmp::Reverse((run.text, run.units.start)));
        if runs.windows(2).any(|pair| {
            pair[0].0.text == pair[1].0.text && pair[1].0.units.end > pair[0].0.units.start
        }) {
            return Err(CollabError::Corrupt {
                reason: "typed letters overlap".into(),
            });
        }
        Ok(runs)
    }

    /// Locate each run of `letters` the note holds as text in the
    /// projection. Each span carries the run's ordinal.
    pub fn letter_spans(&self, letters: &str) -> Result<LinkProjection, CollabError> {
        let original = self.project_richdoc()?;
        let staged = Ydoc::wire();
        staged.apply(&self.encode_full_state())?;
        let runs = staged.letter_runs(letters);
        let mut prefix = "dohcLetterSpan".to_owned();
        while original.contains(&prefix) {
            prefix.push('x');
        }
        {
            let mut txn = staged.doc.transact_mut();
            let suffix = if letters.ends_with(is_js_whitespace) {
                LETTER_SUFFIX
            } else {
                ""
            };
            for (i, run) in runs.iter().enumerate().rev() {
                run.replace(&mut txn, &format!("{prefix}{i}End{suffix}"));
            }
        }
        let marked = staged.project_richdoc()?;
        projected_spans(
            original,
            &marked,
            &prefix,
            (0..runs.len()).map(|i| (i, letters.into())),
            SpanKind::Letters,
        )
    }

    /// Locate link destinations in the projection without searching their
    /// text. Each span carries its link's ordinal. A link the writer gives a
    /// short form, such as a bare URL, has no span.
    pub fn link_spans(&self) -> Result<LinkProjection, CollabError> {
        let original = self.project_richdoc()?;
        let staged = Ydoc::wire();
        staged.apply(&self.encode_full_state())?;
        let links = staged.link_marks();
        let mut prefix = "dohcLinkSpan".to_owned();
        while original.contains(&prefix) {
            prefix.push('x');
        }
        let mut hrefs = Vec::new();
        {
            let mut txn = staged.doc.transact_mut();
            for (i, link) in links.iter().enumerate() {
                let Some(href) = link.href() else {
                    continue;
                };
                if matches!(link.attrs.get("spelling"), Some(Any::String(_))) {
                    continue;
                }
                let titled = matches!(link.attrs.get("title"), Some(Any::String(title)) if !title.is_empty());
                let written = if href.is_empty() && titled {
                    "<>".to_owned()
                } else {
                    super::inline_marks::link_destination(href)
                };
                hrefs.push((i, written.into()));
                link.set_href(&mut txn, &format!("{prefix}{i}End"));
            }
        }
        let marked = staged.project_richdoc()?;
        projected_spans(original, &marked, &prefix, hrefs, SpanKind::Destination)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn renamed(doc: &Ydoc, from: &str, to: &str) {
        let before = doc.project(ContentKind::Richdoc).unwrap().content;
        let (projection, spans) = doc.link_spans().unwrap();
        assert_eq!(projection, before);
        let at = before.find(from).expect("the destination");
        let [(_, ordinal)] = spans
            .iter()
            .filter(|(range, _)| range.start == at && &before[range.clone()] == from)
            .cloned()
            .collect::<Vec<_>>()[..]
        else {
            panic!("one span for {from} in {before:?}: {spans:?}");
        };
        let after = before.replacen(from, to, 1);
        doc.stage_link_targets(&after, &[], &[(ordinal, to.into())], &[])
            .unwrap();
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, after);
    }

    /// A format-2 note reading `See **bold** here [[old]] mid [[old]]`, whose
    /// links are letters someone typed.
    fn typed_note() -> Ydoc {
        let doc = crate::ydoc::format_two_note_for_test("See **bold** here\n");
        let (sequence, _) = doc.body_sequence_roots().expect("a format-2 note");
        let mut txn = doc.doc.transact_mut();
        let end = sequence.len(&txn);
        sequence.insert(&mut txn, end, " [[old]] mid [[old]]");
        drop(txn);
        doc
    }

    #[test]
    fn typed_letters_take_a_new_target_and_keep_the_formatting_and_typing_beside_them() {
        let doc = typed_note();
        let before = doc.project(ContentKind::Richdoc).unwrap().content;
        assert_eq!(before, "See **bold** here [[old]] mid [[old]]\n");
        // Someone types in "mid" on another copy while the rename runs.
        let peer = Ydoc::wire();
        peer.apply(&doc.encode_full_state()).unwrap();
        let (sequence, _) = peer.body_sequence_roots().unwrap();
        let at = 1 + "See bold here [[old]] m".len() as u32;
        sequence.insert(&mut peer.doc.transact_mut(), at, "X");
        let (projection, spans) = doc.letter_spans("old").unwrap();
        assert_eq!(projection, before);
        // "bold" holds the letters too, but not where a link target sits.
        let targets: Vec<_> = before
            .match_indices("[[old]]")
            .map(|(at, _)| at + 2)
            .collect();
        let renamed: Vec<_> = spans
            .iter()
            .filter(|(range, _)| targets.contains(&range.start))
            .map(|(_, ordinal)| ("old".to_owned(), *ordinal, "new".to_owned()))
            .collect();
        assert_eq!((spans.len(), renamed.len()), (3, 2));
        let after = before.replace("[[old]]", "[[new]]");
        doc.stage_link_targets(&after, &[], &[], &renamed).unwrap();
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, after);
        doc.apply(&peer.encode_full_state()).unwrap();
        assert_eq!(
            doc.project(ContentKind::Richdoc).unwrap().content,
            "See **bold** here [[new]] mXid [[new]]\n"
        );
    }

    #[test]
    fn a_format_one_link_takes_a_new_destination_and_keeps_its_label_and_title() {
        let doc = Ydoc::wire();
        doc.richdoc_wikilinks_for_test("See [[old]] and [the plan](plan.md \"Plan\") here")
            .unwrap();
        assert_eq!(
            doc.project(ContentKind::Richdoc).unwrap().content,
            "See [[old]] and [the plan](plan.md \"Plan\") here\n"
        );
        renamed(&doc, "plan.md", "roadmap.md");
    }

    #[test]
    fn a_format_two_link_takes_a_new_destination_beside_a_web_link() {
        let doc = format_two_note_for_test(
            "See [the site](https://example.com) and [the plan](plan.md).\n",
        );
        let hrefs: Vec<_> = doc
            .link_marks()
            .iter()
            .map(|link| link.href().map(str::to_owned))
            .collect();
        let sequence = doc.doc.get_or_insert_text(ROOT_SEQUENCE);
        let stored = sequence.diff(&doc.doc.transact(), YChange::identity);
        assert_eq!(
            hrefs,
            [
                Some("https://example.com".to_owned()),
                Some("plan.md".to_owned())
            ],
            "{stored:?}"
        );
        renamed(&doc, "plan.md", "notes/roadmap.md");
        assert!(doc
            .project(ContentKind::Richdoc)
            .unwrap()
            .content
            .contains("[the site](https://example.com)"));
    }
}
