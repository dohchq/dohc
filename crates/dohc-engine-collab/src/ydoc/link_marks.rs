//! Link mark destinations, located and restaged as `wikilinks.rs` does for
//! wikilink elements. One link is the run of letters and embeds in a row whose
//! `link` formatting holds the same attributes.
use super::*;
use std::ops::Range;
use yrs::types::Attrs;

type LinkProjection = (String, Vec<(Range<usize>, usize)>);
type LinkAttrs = Arc<HashMap<String, Any>>;

#[derive(Clone)]
enum Holder {
    Sequence(yrs::TextRef),
    Xml(yrs::XmlTextRef),
}

pub(super) struct LinkMark {
    holder: Holder,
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
        match &self.holder {
            Holder::Sequence(text) => text.format(txn, start, len, formatting),
            Holder::Xml(text) => text.format(txn, start, len, formatting),
        }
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

fn collect<T: ReadTxn>(txn: &T, holder: Holder, links: &mut Vec<LinkMark>) {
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
    match &holder {
        Holder::Sequence(text) => visit_runs(txn, text, &mut visit),
        Holder::Xml(text) => visit_runs(txn, text, &mut visit),
    }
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
        let body = self.doc.get_or_insert_xml_fragment(ROOT_BODY);
        let sequence = self.body_roots(&body);
        let txn = self.doc.transact();
        let mut links = Vec::new();
        if let Some((sequence, _)) = sequence {
            collect(&txn, Holder::Sequence(sequence), &mut links);
            return links;
        }
        let mut pending: Vec<_> = body.children(&txn).collect();
        pending.reverse();
        while let Some(child) = pending.pop() {
            match child {
                XmlOut::Text(text) => collect(&txn, Holder::Xml(text), &mut links),
                XmlOut::Element(element) => {
                    let children: Vec<_> = element.children(&txn).collect();
                    pending.extend(children.into_iter().rev());
                }
                XmlOut::Fragment(_) => {}
            }
        }
        links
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
                hrefs.push((i, href.to_owned()));
                link.set_href(&mut txn, &format!("{prefix}{i}End"));
            }
        }
        let marked = staged.project_richdoc()?;
        let mut occurrences = Vec::new();
        for (i, href) in hrefs {
            let marker = format!("{prefix}{i}End");
            if let Some(start) = marked.find(&marker) {
                if marked[start + marker.len()..].contains(&marker) {
                    return Err(CollabError::Corrupt {
                        reason: "ambiguous link mark".into(),
                    });
                }
                let written = super::inline_marks::link_destination(&href);
                occurrences.push((start..start + marker.len(), i, written));
            }
        }
        occurrences.sort_by_key(|(range, _, _)| range.start);
        let mut rebuilt = String::new();
        let mut spans = Vec::new();
        let mut cursor = 0;
        for (range, ordinal, written) in occurrences {
            rebuilt.push_str(&marked[cursor..range.start]);
            let start = rebuilt.len();
            rebuilt.push_str(&written);
            spans.push((start..rebuilt.len(), ordinal));
            cursor = range.end;
        }
        rebuilt.push_str(&marked[cursor..]);
        if rebuilt != original {
            return Err(CollabError::Corrupt {
                reason: "link projection changed".into(),
            });
        }
        Ok((original, spans))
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
        doc.stage_link_targets(&after, &[], &[(ordinal, to.into())])
            .unwrap();
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, after);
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
        let doc = empty_format_two_note_for_test();
        doc.format_two_wikilinks_for_test(
            "See [[old]], [the site](https://example.com), and [the plan](plan.md).\n",
        )
        .unwrap();
        let hrefs: Vec<_> = doc
            .link_marks()
            .iter()
            .map(|link| link.href().map(str::to_owned))
            .collect();
        assert_eq!(
            hrefs,
            [
                Some("https://example.com".to_owned()),
                Some("plan.md".to_owned())
            ]
        );
        let staged = Ydoc::wire();
        staged.apply(&doc.encode_full_state()).unwrap();
        staged.link_marks()[1].set_href(&mut staged.doc.transact_mut(), "elsewhere.md");
        let moved = staged.project_richdoc().unwrap();
        assert!(moved.contains("[the plan](elsewhere.md)"), "{moved:?}");
        renamed(&doc, "plan.md", "notes/roadmap.md");
        assert!(doc
            .project(ContentKind::Richdoc)
            .unwrap()
            .content
            .contains("[the site](https://example.com)"));
    }
}
