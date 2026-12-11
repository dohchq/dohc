use super::*;
use std::ops::Range;
use yrs::types::text::TextItem;

type WikilinkProjection = (String, Vec<(Range<usize>, usize)>);

impl Ydoc {
    fn wikilink_elements(&self) -> Vec<yrs::XmlElementRef> {
        let body = self.doc.get_or_insert_xml_fragment(ROOT_BODY);
        let sequence = self.body_roots(&body);
        let txn = self.doc.transact();
        let mut elements = Vec::new();
        if let Some((sequence, _)) = sequence {
            let _ = sequence.try_visit_items(&txn, |item| {
                if let TextItem::Embed(Out::YXmlElement(element)) = item {
                    if element.tag().as_ref() == "wikilink" {
                        elements.push(element);
                    }
                }
                Ok::<_, ()>(())
            });
            return elements;
        }
        let mut pending: Vec<_> = body.children(&txn).collect();
        pending.reverse();
        while let Some(child) = pending.pop() {
            if let XmlOut::Element(element) = child {
                if element.tag().as_ref() == "wikilink" {
                    elements.push(element.clone());
                }
                let children: Vec<_> = element.children(&txn).collect();
                pending.extend(children.into_iter().rev());
            }
        }
        elements
    }

    /// Locate element targets in the projection without searching their literals.
    /// Each span carries its element's ordinal in the XML traversal.
    pub fn wikilink_spans(&self) -> Result<WikilinkProjection, CollabError> {
        let original = self.project_richdoc()?;
        let staged = Ydoc::wire();
        staged.apply(&self.encode_full_state())?;
        let elements = staged.wikilink_elements();
        let mut prefix = "dohcWikilinkSpan".to_owned();
        while original.contains(&prefix) {
            prefix.push('x');
        }
        let targets: Vec<String> = {
            let txn = staged.doc.transact();
            elements
                .iter()
                .map(|e| {
                    e.get_attribute(&txn, "target")
                        .map(|v| v.to_string(&txn))
                        .unwrap_or_default()
                })
                .collect()
        };
        {
            let mut txn = staged.doc.transact_mut();
            for (i, element) in elements.iter().enumerate() {
                element.insert_attribute(&mut txn, "target", format!("{prefix}{i}End"));
            }
        }
        let marked = staged.project_richdoc()?;
        let mut occurrences = Vec::new();
        for (i, target) in targets.iter().enumerate() {
            let marker = format!("{prefix}{i}End");
            if let Some(start) = marked.find(&marker) {
                if marked[start + marker.len()..].contains(&marker) {
                    return Err(CollabError::Corrupt {
                        reason: "ambiguous wikilink element".into(),
                    });
                }
                occurrences.push((start..start + marker.len(), i, escape_wikilink_part(target)));
            }
        }
        occurrences.sort_by_key(|(range, _, _)| range.start);
        let mut rebuilt = String::new();
        let mut spans = Vec::new();
        let mut cursor = 0;
        for (range, ordinal, target) in occurrences {
            rebuilt.push_str(&marked[cursor..range.start]);
            let start = rebuilt.len();
            rebuilt.push_str(&target);
            spans.push((start..rebuilt.len(), ordinal));
            cursor = range.end;
        }
        rebuilt.push_str(&marked[cursor..]);
        if rebuilt != original {
            return Err(CollabError::Corrupt {
                reason: "wikilink projection changed".into(),
            });
        }
        Ok((original, spans))
    }

    /// Stage wikilink targets and link destinations, by the ordinals
    /// [`Ydoc::wikilink_spans`] and [`Ydoc::link_spans`] give, and typed
    /// `(letters, ordinal, replacement)` by [`Ydoc::letter_spans`], with a
    /// source witness. Every XML item, every other link attribute and every
    /// other letter stays.
    pub fn stage_link_targets(
        &self,
        markdown: &str,
        wikilinks: &[(usize, String)],
        hrefs: &[(usize, String)],
        letters: &[(String, usize, String)],
    ) -> Result<Vec<u8>, CollabError> {
        self.stage_source_preserving_edit(markdown, |staged| {
            let elements = staged.wikilink_elements();
            let links = staged.link_marks();
            let typed = staged.letter_edits(letters)?;
            let mut txn = staged.doc.transact_mut();
            for (ordinal, target) in wikilinks {
                let element = elements.get(*ordinal).ok_or_else(|| CollabError::Corrupt {
                    reason: "wikilink element disappeared".into(),
                })?;
                element.insert_attribute(&mut txn, "target", target.clone());
            }
            for (ordinal, href) in hrefs {
                let link = links.get(*ordinal).ok_or_else(|| CollabError::Corrupt {
                    reason: "link mark disappeared".into(),
                })?;
                link.set_href(&mut txn, href);
            }
            // Last, since a replacement can change the letters' length.
            for (run, replacement) in &typed {
                run.replace(&mut txn, replacement);
            }
            Ok(())
        })
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Ydoc {
    /// Build the editor's native inline nodes for single-paragraph fixtures.
    /// The paragraph line may end with the note's final newline.
    pub fn richdoc_wikilinks_for_test(&self, markdown: &str) -> Result<Vec<u8>, CollabError> {
        self.richdoc_wikilinks_after_markdown_for_test("", markdown)
    }

    /// Build one paragraph of plain letters, the way the editor holds a
    /// `[[target]]` or `[label](target)` someone types.
    pub fn richdoc_plain_text_for_test(&self, text: &str) -> Result<Vec<u8>, CollabError> {
        assert!(!text.contains(['\n', '\r']));
        assert!(self.body_sequence_roots().is_none(), "a format-1 note");
        self.stage_source_preserving_edit(&format!("{text}\n"), |staged| {
            let body = staged.doc.get_or_insert_xml_fragment(ROOT_BODY);
            let meta = staged.doc.get_or_insert_map(ROOT_META);
            let mut txn = staged.doc.transact_mut();
            meta.insert(&mut txn, "schemaVersion", Any::Number(1.0));
            let len = body.len(&txn);
            body.remove_range(&mut txn, 0, len);
            let paragraph = body.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            let node = paragraph.insert(&mut txn, 0, XmlTextPrelim::new(""));
            node.push(&mut txn, text);
            Ok(())
        })
    }

    pub fn format_two_wikilinks_for_test(&self, markdown: &str) -> Result<Vec<u8>, CollabError> {
        self.stage_source_preserving_edit(markdown, |staged| {
            staged.rewrite_content_to_markdown(ContentKind::Richdoc, markdown)?;
            let (sequence, _) = staged.body_sequence_roots().expect("a format-2 note");
            let mut txn = staged.doc.transact_mut();
            loop {
                let mut at = 0;
                let mut found = None;
                for diff in sequence.diff(&txn, yrs::types::text::YChange::identity) {
                    match diff.insert {
                        Out::Any(Any::String(letters)) => {
                            if let Some(start) = letters.find("[[") {
                                let end = letters[start..].find("]]").unwrap() + start;
                                found =
                                    Some((at + start as u32, letters[start + 2..end].to_owned()));
                                break;
                            }
                            at += letters.len() as u32;
                        }
                        _ => at += 1,
                    }
                }
                let Some((start, inner)) = found else {
                    break;
                };
                sequence.remove_range(&mut txn, start, inner.len() as u32 + 4);
                let (target, label) = inner
                    .split_once('|')
                    .map_or((inner.as_str(), None), |(t, l)| (t, Some(l)));
                let link =
                    sequence.insert_embed(&mut txn, start, XmlElementPrelim::empty("wikilink"));
                link.insert_attribute(&mut txn, "target", target);
                if let Some(label) = label {
                    link.insert_attribute(&mut txn, "label", label);
                }
            }
            Ok(())
        })
    }

    pub fn richdoc_wikilinks_after_markdown_for_test(
        &self,
        prefix: &str,
        markdown: &str,
    ) -> Result<Vec<u8>, CollabError> {
        let markdown = markdown.strip_suffix('\n').unwrap_or(markdown);
        assert!(!markdown.contains(['\n', '\r']));
        let source = if prefix.is_empty() {
            format!("{markdown}\n")
        } else {
            format!("{prefix}\n\n{markdown}\n")
        };
        self.stage_source_preserving_edit(&source, |staged| {
            if !prefix.is_empty() {
                staged.rewrite_content_to_markdown(ContentKind::Richdoc, prefix)?;
            }
            let body = staged.doc.get_or_insert_xml_fragment(ROOT_BODY);
            let meta = staged.doc.get_or_insert_map(ROOT_META);
            let mut txn = staged.doc.transact_mut();
            meta.insert(&mut txn, "schemaVersion", Any::Number(1.0));
            let len = body.len(&txn);
            let index = if prefix.is_empty() {
                body.remove_range(&mut txn, 0, len);
                0
            } else {
                len
            };
            let paragraph = body.insert(&mut txn, index, XmlElementPrelim::empty("paragraph"));
            let mut rest = markdown;
            while let Some(start) = rest.find("[[") {
                if start > 0 {
                    linked_text_for_test(&paragraph, &mut txn, &rest[..start]);
                }
                let end = rest[start + 2..].find("]]").unwrap() + start + 2;
                let (target, label) = rest[start + 2..end]
                    .split_once('|')
                    .map_or((&rest[start + 2..end], None), |(t, l)| (t, Some(l)));
                let index = paragraph.len(&txn);
                let element =
                    paragraph.insert(&mut txn, index, XmlElementPrelim::empty("wikilink"));
                element.insert_attribute(&mut txn, "target", target);
                if let Some(label) = label {
                    element.insert_attribute(&mut txn, "label", label);
                }
                rest = &rest[end + 2..];
            }
            if !rest.is_empty() {
                linked_text_for_test(&paragraph, &mut txn, rest);
            }
            Ok(())
        })
    }
}

/// Append one text node whose `[label](href "title")` runs carry link marks.
/// The letters go in unmarked first, so no run inherits a neighbour's link.
#[cfg(any(test, feature = "test-support"))]
fn linked_text_for_test(paragraph: &yrs::XmlElementRef, txn: &mut yrs::TransactionMut, text: &str) {
    let index = paragraph.len(&*txn);
    let node = paragraph.insert(txn, index, XmlTextPrelim::new(""));
    let mut plain = String::new();
    let mut links = Vec::new();
    let mut rest = text;
    while let Some(middle) = rest.find("](") {
        let open = rest[..middle].rfind('[').expect("a link label");
        let close = middle + rest[middle..].find(')').expect("a link destination");
        plain.push_str(&rest[..open]);
        let label = &rest[open + 1..middle];
        let start = plain.encode_utf16().count() as u32;
        plain.push_str(label);
        let (href, title) = rest[middle + 2..close]
            .split_once(" \"")
            .map_or((&rest[middle + 2..close], None), |(href, title)| {
                (href, title.strip_suffix('"'))
            });
        let mut link = HashMap::from([("href".to_owned(), Any::from(href))]);
        if let Some(title) = title {
            link.insert("title".to_owned(), Any::from(title));
        }
        let attrs = yrs::types::Attrs::from([(Arc::from("link"), Any::Map(Arc::new(link)))]);
        links.push((start, label.encode_utf16().count() as u32, attrs));
        rest = &rest[close + 1..];
    }
    plain.push_str(rest);
    node.push(txn, &plain);
    for (start, len, attrs) in links {
        node.format(txn, start, len, attrs);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn target_edit_preserves_the_existing_xml_element_and_concurrent_edits() {
        let doc = Ydoc::wire();
        doc.richdoc_wikilinks_for_test("[[old#part|label]]")
            .unwrap();
        let element = doc.wikilink_elements()[0].clone();
        let peer = Ydoc::wire();
        peer.apply(&doc.encode_full_state()).unwrap();
        let concurrent = peer.richdoc_append_paragraph("unrelated typing");
        let (text, spans) = doc.wikilink_spans().unwrap();
        assert_eq!(&text[spans[0].0.clone()], "old#part");
        doc.stage_link_targets(
            "[[new#part|label]]",
            &[(spans[0].1, "new#part".into())],
            &[],
            &[],
        )
        .unwrap();
        element.insert_attribute(&mut doc.doc.transact_mut(), "label", "edited label");
        doc.apply(&concurrent).unwrap();
        let text = doc.project_richdoc().unwrap();
        assert!(text.contains("[[new#part|edited label]]"));
        assert!(text.contains("unrelated typing"));
    }
}
