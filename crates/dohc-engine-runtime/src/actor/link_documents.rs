//! Attribute edits and publication for ordinary open owner documents.
use super::*;
use crate::CancellationToken;
use crate::links::rewrite::Target;
use dohc_engine_collab::DocKey;
use dohc_engine_collab::author_coverage::{self as settlement, Coverage, Settlement};
use dohc_engine_collab::{
    ContentKind, Marker, Ydoc, load_doc_in, read_marker_in, record_update_in_tx,
};
use dohc_engine_domain::{DomainError, WriteText, write_text_in_tx};
use dohc_engine_storage::{Preimage, TxnOutcome};

#[cfg(test)]
thread_local! { pub(super) static CRASH_AFTER_APPEND: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }

pub type DocumentIsOpen = Arc<dyn Fn(&DocKey) -> bool + Send + Sync>;
pub type DocumentResync = Arc<dyn Fn(&DocKey) + Send + Sync>;

pub(super) struct Edit {
    marker: Marker,
    update: Vec<u8>,
}

pub(super) fn prepare(
    conn: &rusqlite::Connection,
    key: &DocKey,
    before: &str,
    after: &str,
) -> Result<Option<Edit>, RuntimeError> {
    let Some(marker) = read_marker_in(conn, key)? else {
        return Ok(None);
    };
    if marker.content_kind != ContentKind::Richdoc {
        return Ok(None);
    }
    let doc = load_doc_in(conn, key)?;
    if doc.has_pending_dependencies() {
        return Ok(None);
    }
    prepare_doc(&doc, marker, before, after)
}

pub(super) fn prepare_doc(
    doc: &Ydoc,
    marker: Marker,
    before: &str,
    after: &str,
) -> Result<Option<Edit>, RuntimeError> {
    let Some(old) = crate::links::rewrite::targets(before) else {
        return Ok(None);
    };
    let Some(new) = crate::links::rewrite::targets(after) else {
        return Ok(None);
    };
    let changed: Vec<_> = old
        .iter()
        .zip(&new)
        .filter(|(old, new)| old.literal != new.literal)
        .collect();
    if old.len() != new.len()
        || changed.is_empty()
        || changed
            .iter()
            .any(|(old, new)| old.markdown != new.markdown)
    {
        return Ok(None);
    }
    let update = retarget(doc, before, after, &changed);
    Ok(update.map(|update| Edit { marker, update }))
}

type Spans = (String, Vec<(std::ops::Range<usize>, usize)>);

/// Point each changed link at its new target: a wikilink element, a link
/// mark, or letters someone typed that the editor keeps as text.
fn retarget(
    doc: &Ydoc,
    before: &str,
    after: &str,
    changed: &[(&Target, &Target)],
) -> Option<Vec<u8>> {
    let mut current = None;
    // The ordinal of the one span at `range`, `None` when no span sits there,
    // and a refusal when the note doesn't read as `before`.
    let mut find = |(projection, spans): &Spans, range: &std::ops::Range<usize>| {
        if projection != before
            && !*current.get_or_insert_with(|| {
                doc.project(ContentKind::Richdoc)
                    .and_then(|canonical| {
                        doc.settled_markdown(canonical, || Ok(Some(before.to_owned())), None)
                    })
                    .is_ok_and(|settled| settled.content == before)
            })
        {
            return None;
        }
        let ranges: Vec<_> = spans.iter().map(|(r, _)| r.clone()).collect();
        let mapped = crate::links::rewrite::map_ranges(projection, before, &ranges)?;
        let matches: Vec<_> = mapped
            .iter()
            .zip(spans)
            .filter(|(mapped, _)| mapped.as_ref() == Some(range))
            .map(|(_, (_, ordinal))| *ordinal)
            .collect();
        match matches[..] {
            [] => Some(None),
            [ordinal] => Some(Some(ordinal)),
            _ => None,
        }
    };
    let (mut wikilinks, mut hrefs) = (None, None);
    let mut edits = [Vec::new(), Vec::new()];
    let mut letters = Vec::new();
    for (old, new) in changed {
        let spans = if old.markdown {
            hrefs.get_or_insert_with(|| doc.link_spans())
        } else {
            wikilinks.get_or_insert_with(|| doc.wikilink_spans())
        };
        if let Some(ordinal) = find(spans.as_ref().ok()?, &old.range)? {
            edits[usize::from(old.markdown)].push((ordinal, new.stored.clone()));
        } else {
            let typed = doc.letter_spans(&old.literal).ok()?;
            let ordinal = find(&typed, &old.range)??;
            letters.push((old.literal.clone(), ordinal, new.literal.clone()));
        }
    }
    let [wikilinks, hrefs] = &edits;
    doc.stage_link_targets(after, wikilinks, hrefs, &letters)
        .ok()
}

pub(super) fn append(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    edit: &Edit,
    author: Option<&str>,
    now: i64,
) -> Result<(), RuntimeError> {
    if read_marker_in(tx, key)?.as_ref() != Some(&edit.marker) {
        return Err(DomainError::UndoRefused {
            path: path.into(),
            reason: "source changed",
        }
        .into());
    }
    let (actor, attribution) = dohc_engine_domain::moment_author_attribution(author);
    let mut outcome = record_update_in_tx(
        tx,
        key,
        &edit.update,
        actor.as_deref(),
        attribution.as_ref(),
        now,
    )?;
    super::ydoc::journal_recovery_append_in_tx(
        tx,
        key,
        path,
        ContentKind::Richdoc,
        &edit.update,
        actor.as_deref(),
        attribution.as_ref(),
        // `record_update_in_tx` already refused an adopted owner, whose
        // activation alone a preparation blocks.
        &Default::default(),
        &mut outcome,
        now,
    )?;
    Ok(())
}

pub(super) fn settled(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    moment: &dohc_engine_domain::MomentRecord,
    sha: &str,
    now: i64,
) -> Result<(), DomainError> {
    let settled = Settlement {
        sha256: Some(sha),
        moment_order: Some(moment.moment_order),
        path: None,
        coverage: Coverage::Head,
    };
    settlement::record_settlement_in(tx, key, &settled, now)
        .map_err(StorageError::persist_public)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn baseline(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    root: &std::path::Path,
    key: &DocKey,
    path: &str,
    token: &CancellationToken,
    recorder: &dyn super::materialization::SelfWriteRecorder,
    relevant: impl FnOnce(&str) -> bool,
) -> Result<bool, RuntimeError> {
    let Some(marker) = store.read_with(|c| read_marker_in(c, key))? else {
        return Ok(false);
    };
    if marker.content_kind != ContentKind::Richdoc {
        return Ok(false);
    }
    let doc = store.read_with(|c| load_doc_in(c, key))?;
    if doc.has_pending_dependencies() {
        return Ok(false);
    }
    let Ok(projection) = doc.project(marker.content_kind) else {
        return Ok(false);
    };
    let text = doc
        .preserved_markdown_source(&projection.content)
        .unwrap_or(projection.content);
    if !relevant(&text) {
        return Ok(false);
    }
    store.read_with(|c| {
        super::history_operations::check_path_ownership(
            c,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            path,
        )
    })?;
    let head = dohc_engine_domain::VersionedTextStore::new(store)
        .read_text(&key.workspace_id, &key.version_id, path)?
        .ok_or(DomainError::FileNotFound)?;
    let request = super::ydoc::SettleRequest {
        key,
        path,
        content_kind: marker.content_kind,
        lineage_claim_id: marker.lineage_claim_id.as_deref(),
        expected_head_sha: Some(head.blob_sha256),
        restore_generation: None,
        drain_deferred: false,
        use_reader: false,
        consent: None,
        purpose: super::ydoc::SettlePurpose::LinkBaseline,
    };
    let outcome = super::ydoc::ydoc_settle_on_store(
        store,
        cache,
        root,
        &request,
        recorder,
        crate::links::now_ms(),
        &dohc_engine_storage::NoFaults,
        token,
        None,
    );
    match outcome.and_then(super::ydoc::YdocSettleOutcome::into_settlement_for_internal_caller) {
        Ok(_) => {}
        Err(error) if error.code() == "file-locked" => return Err(StorageError::FileLocked.into()),
        Err(
            error @ RuntimeError::Collab(
                dohc_engine_collab::CollabError::MarkdownWitnessCheckPending { .. }
                | dohc_engine_collab::CollabError::MarkdownReaderPending(_),
            ),
        ) => return Err(error),
        Err(RuntimeError::MarkdownWriteHeld { .. }) => return Ok(false),
        Err(RuntimeError::Collab(_)) => return Ok(false),
        Err(RuntimeError::Domain(DomainError::InvalidInput {
            reason: "ydoc-remote-updates-pending",
        })) => return Ok(false),
        Err(error) => return Err(error),
    }
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn write(
    store: &mut EngineStore,
    input: &WriteText,
    root: &std::path::Path,
    key: &DocKey,
    edit: &Edit,
    expected: &str,
    hook: &dyn Fn(&rusqlite::Transaction<'_>) -> Result<(), RuntimeError>,
    faults: &dyn FaultInjector,
) -> Result<(), RuntimeError> {
    let disk = dohc_engine_files::materialize::write_precondition_sha256(root, &input.path)?;
    if disk.as_deref() != Some(expected) {
        return Err(DomainError::WritePreconditionFailed {
            current_sha256: disk,
        }
        .into());
    }
    match store.write_with(faults, |tx| {
        append(
            tx,
            key,
            &input.path,
            edit,
            input.author_json.as_deref(),
            input.now_ms,
        )?;
        #[cfg(test)]
        if CRASH_AFTER_APPEND.replace(false) {
            return Err(RuntimeError::OperationCrashed);
        }
        let result = write_text_in_tx(tx, input)?;
        dohc_engine_domain::enqueue_write(tx, &result, Preimage::Present(expected.into()), "ydoc")?;
        crate::search::upsert_file_search_index(
            tx,
            root,
            &input.workspace_id,
            &input.version_id,
            &input.object_id,
            &input.path,
            &input.text,
        )?;
        settled(
            tx,
            key,
            &result.moment,
            &result.snapshot.blob_sha256,
            input.now_ms,
        )?;
        hook(tx)?;
        Ok::<_, RuntimeError>(())
    })? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_collab::{FileExportLane, LineageClaimStatus, Regime};
    use yrs::{Any, Map as _, ReadTxn as _, Text as _, Transact as _, Xml as _, XmlElementPrelim};

    fn linked(target: &str) -> Ydoc {
        let written = yrs::Doc::new();
        let meta = written.get_or_insert_map("meta");
        let sequence = written.get_or_insert_text("sequence");
        {
            let mut txn = written.transact_mut();
            meta.insert(&mut txn, "schemaVersion", 2.0);
            let line = sequence.insert_embed(&mut txn, 0, XmlElementPrelim::empty("block"));
            line.insert_attribute(&mut txn, "type", Any::from("paragraph"));
            line.insert_attribute(&mut txn, "path", Any::from(Vec::<Any>::new()));
            sequence.insert(&mut txn, 1, "See ");
            let link = sequence.insert_embed(&mut txn, 5, XmlElementPrelim::empty("wikilink"));
            link.insert_attribute(&mut txn, "target", Any::from(target));
            sequence.insert(&mut txn, 6, " here");
        }
        let doc = Ydoc::wire();
        doc.apply(
            &written
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .unwrap();
        doc
    }

    fn marker() -> Marker {
        Marker {
            file_export_lane: FileExportLane::Off,
            content_kind: ContentKind::Richdoc,
            regime: Regime::LocalOnly,
            head_update_seq: 0,
            head_snapshot_seq: 0,
            lineage_claim_status: LineageClaimStatus::Unclaimed,
            lineage_claim_id: None,
            lineage_parent_claim_id: None,
            lineage_epoch_tag: None,
            path: None,
            base_origin_id: None,
            base_origin_seq: None,
            base_relay_seq: None,
            base_relay_confirmed_absent: false,
        }
    }

    #[test]
    fn a_rename_rewrites_a_wikilink_in_a_format_two_note() {
        let doc = linked("old");
        let (before, after) = ("See [[old]] here\n", "See [[new]] here\n");
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, before);
        let edit = prepare_doc(&doc, marker(), before, after)
            .unwrap()
            .expect("the rename");
        doc.apply(&edit.update).unwrap();
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, after);
    }

    #[test]
    fn a_rename_rewrites_links_typed_as_letters_and_keeps_the_formatting_beside_them() {
        let written = yrs::Doc::new();
        let meta = written.get_or_insert_map("meta");
        let sequence = written.get_or_insert_text("sequence");
        {
            let mut txn = written.transact_mut();
            meta.insert(&mut txn, "schemaVersion", 2.0);
            let line = sequence.insert_embed(&mut txn, 0, XmlElementPrelim::empty("block"));
            line.insert_attribute(&mut txn, "type", Any::from("paragraph"));
            line.insert_attribute(&mut txn, "path", Any::from(Vec::<Any>::new()));
            sequence.insert(&mut txn, 1, "See ");
            let bold = yrs::types::Attrs::from([("bold".into(), Any::Map(Default::default()))]);
            sequence.insert_with_attributes(&mut txn, 5, "bold", bold);
            let plain = yrs::types::Attrs::from([("bold".into(), Any::Null)]);
            sequence.insert_with_attributes(&mut txn, 9, " [[old]] and [it](old.md) here", plain);
        }
        let doc = Ydoc::wire();
        doc.apply(
            &written
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .unwrap();
        let before = "See **bold** [[old]] and [it](old.md) here\n";
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, before);
        let after = "See **bold** [[new]] and [it](new.md) here\n";
        let edit = prepare_doc(&doc, marker(), before, after)
            .unwrap()
            .expect("the rename");
        doc.apply(&edit.update).unwrap();
        assert_eq!(doc.project(ContentKind::Richdoc).unwrap().content, after);
    }

    #[test]
    fn a_rename_rewrites_a_format_two_note_whose_file_kept_an_outside_save() {
        let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
        doc.format_two_wikilinks_for_test("Run `npm install` first\n\nSee [[old]] here\n")
            .unwrap();
        let before = "Run [`npm install`](https://example.com) first\n\nSee [[old]] here\n";
        doc.preserve_folded_markdown_source(before).unwrap();
        renames_old_to_new(&doc, before);
    }

    #[test]
    fn a_rename_rewrites_a_note_whose_file_body_kept_its_raw_html() {
        let doc = Ydoc::wire();
        doc.richdoc_wikilinks_after_markdown_for_test(
            "Hello <b>hidden</b> world",
            "See [[old]] here",
        )
        .unwrap();
        renames_old_to_new(&doc, "Hello <b>hidden</b> world\n\nSee [[old]] here\n");
    }

    /// Renames `[[old]]` in a note whose file `before` the settled rule keeps
    /// and the strict rule refuses, then checks the note settles to the
    /// renamed file.
    fn renames_old_to_new(doc: &Ydoc, before: &str) {
        let canonical = doc.project(ContentKind::Richdoc).unwrap();
        assert_ne!(canonical.content, before);
        assert_eq!(doc.preserved_markdown_source(&canonical.content), None);
        let after = before.replace("[[old]]", "[[new]]");
        let edit = prepare_doc(doc, marker(), before, &after)
            .unwrap()
            .expect("the rename");
        doc.apply(&edit.update).unwrap();
        let canonical = doc.project(ContentKind::Richdoc).unwrap();
        assert!(canonical.content.contains("See [[new]] here"));
        let settled = doc
            .settled_markdown(canonical, || Ok::<_, ()>(Some(after.clone())), None)
            .unwrap();
        assert_eq!(settled.content, after);
    }
}
