use super::*;
use dohc_engine_collab::owner_outbox::draft::{self, OwnerDraftAppendInput};
use dohc_engine_collab::{ContentKind, DocKey, OwnerOutboxError, Ydoc};
use dohc_engine_domain::{TextSnapshot, VersionedTextStore};
use dohc_engine_files::MAX_CAPTURE_TEXT_BYTES;
use dohc_engine_files::materialize::{PublicationTarget, read_publication_target};
use dohc_engine_storage::{NoFaults, held_outside_changes, hex_sha256};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OutsideChangeTake {
    Taken,
    Unchanged,
    Kept,
}

fn shown_text(doc: &Ydoc, head: &TextSnapshot) -> Option<String> {
    let canonical = doc.project(ContentKind::Richdoc).ok()?.content;
    doc.settled_markdown_source(&canonical, || Ok::<_, ()>(Some(head.text.clone())))
        .ok()?
        .or(Some(canonical))
}

fn draft_doc(
    store: &EngineStore,
    cache: &mut WriterDocCache,
    descriptor: &draft::OwnerDraftDescriptor,
) -> Result<Ydoc, OwnerOutboxError> {
    let snapshot =
        draft::open_draft_cached(store, cache, &descriptor.binding, descriptor.revision)?;
    let doc = Ydoc::wire();
    doc.apply(&snapshot.initial_update)
        .map_err(|_| OwnerOutboxError::Corrupt)?;
    Ok(doc)
}

/// Whether the owner draft of `change`'s note already shows its bytes.
pub(super) fn taken_in(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    change: &held_outside_changes::HeldOutsideChange,
) -> bool {
    let Ok(key) = DocKey::new(&change.workspace_id, &change.version_id, &change.object_id) else {
        return false;
    };
    let Ok(Some(head)) =
        VersionedTextStore::new(store).read_text(&key.workspace_id, &key.version_id, &change.path)
    else {
        return false;
    };
    let Ok(Some(descriptor)) = store.read_with(|conn| draft::descriptor_for_key_in(conn, &key))
    else {
        return false;
    };
    draft_doc(store, cache, &descriptor).is_ok_and(|doc| {
        shown_text(&doc, &head)
            .is_some_and(|text| hex_sha256(text.as_bytes()) == change.observed_sha256)
    })
}

impl ActorHandle {
    /// Take a live owner note's outside save at `path` into the owner draft. Only a
    /// save over the bytes dohc last wrote to the file, onto a draft that still shows
    /// them, is taken; any other is kept as it is.
    pub async fn take_outside_change(
        &self,
        key: DocKey,
        path: String,
        root: PathBuf,
        now_ms: i64,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<Result<(OutsideChangeTake, Option<String>), OwnerOutboxError>, RuntimeError> {
        self.run(move |store, cache| {
            let _reservation = reservation;
            let kept = Ok(Ok((OutsideChangeTake::Kept, None)));
            let marker = dohc_engine_collab::read_marker(store, &key)?;
            if marker.as_ref().is_none_or(|marker| {
                marker.content_kind != ContentKind::Richdoc
                    || marker.path.as_deref() != Some(path.as_str())
            }) {
                return kept;
            }
            let descriptor = match store.read_with(|conn| draft::descriptor_for_key_in(conn, &key))
            {
                Ok(Some(descriptor)) if descriptor.binding.current_path == path => descriptor,
                Ok(_) => return kept,
                Err(error) => return Ok(Err(error)),
            };
            let PublicationTarget::Bytes(bytes) = read_publication_target(&root, &path)? else {
                return kept;
            };
            if bytes.len() as u64 > MAX_CAPTURE_TEXT_BYTES {
                return kept;
            }
            let Ok(text) = String::from_utf8(bytes) else {
                return kept;
            };
            let sha = hex_sha256(text.as_bytes());
            let hold = store
                .read_with(|conn| held_outside_changes::hold_in(conn, &key.workspace_id, &path))?;
            if hold.is_some_and(|hold| hold.observed_sha256 != sha) {
                return kept;
            }
            let Some(head) = VersionedTextStore::new(store)
                .read_text(&key.workspace_id, &key.version_id, &path)?
                .filter(|head| head.object_id == key.object_id)
            else {
                return kept;
            };
            let doc = match draft_doc(store, cache, &descriptor) {
                Ok(doc) => doc,
                Err(error) => return Ok(Err(error)),
            };
            let Some(shown) = shown_text(&doc, &head) else {
                return kept;
            };
            if shown == text {
                return Ok(Ok((OutsideChangeTake::Unchanged, Some(sha))));
            }
            if descriptor.native_unsettled
                || descriptor.pending_bytes != 0
                || shown != head.text
                || doc.has_reader_source()
            {
                return kept;
            }
            let Ok(mut update) =
                doc.fold_outside_save_derived(ContentKind::Richdoc, &text, Some(&head.text))
            else {
                return kept;
            };
            if doc
                .project(ContentKind::Richdoc)
                .is_ok_and(|canonical| canonical.content != text)
            {
                let Ok(merged) = doc
                    .preserve_folded_markdown_source(&text)
                    .and_then(|source| dohc_engine_collab::merge_updates(&[update, source]))
                else {
                    return kept;
                };
                update = merged;
            }
            if update.len() > dohc_engine_collab::limits::MAX_YDOC_UPDATE_BYTES
                || shown_text(&doc, &head).as_deref() != Some(text.as_str())
            {
                return kept;
            }
            let appended = draft::append_draft_cached(
                store,
                cache,
                &key.workspace_id,
                OwnerDraftAppendInput {
                    person_edit: false,
                    binding: descriptor.binding,
                    expected_revision: Some(descriptor.revision),
                    append_key: format!(
                        "outside-change:{}",
                        hex_sha256(format!("{sha}:{}:{path}", descriptor.revision).as_bytes())
                    ),
                    update,
                    now_ms,
                    agent_declaration: None,
                    agent_run_id: None,
                    automation_declaration: None,
                },
                &NoFaults,
            );
            Ok(appended.map(|_| (OutsideChangeTake::Taken, Some(sha))))
        })
        .await
    }
}
