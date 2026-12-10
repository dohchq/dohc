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
    let canonical = doc.project(ContentKind::Richdoc).ok()?;
    doc.settled_markdown(canonical, || Ok::<_, ()>(Some(head.text.clone())), None)
        .ok()
        .map(|settled| settled.content)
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

impl ActorHandle {
    /// Take a live owner note's outside save at `path` into the owner draft. Only a
    /// save over the bytes dohc last wrote to the file or last took in, onto a draft
    /// that still shows them, is taken; any other is kept as it is. A taken save is
    /// marked on its hold, so the note's next write may replace it.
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
            let Some(head) = VersionedTextStore::new(store)
                .read_text(&key.workspace_id, &key.version_id, &path)?
                .filter(|head| head.object_id == key.object_id)
            else {
                return kept;
            };
            let hold = store
                .read_with(|conn| held_outside_changes::hold_in(conn, &key.workspace_id, &path))?
                .filter(|hold| hold.object_id == key.object_id);
            let taken = hold.as_ref().and_then(|hold| hold.taken_sha256.clone());
            if hold.is_some_and(|hold| {
                hold.observed_sha256 != sha && taken.as_ref() != Some(&hold.observed_sha256)
            }) {
                return kept;
            }
            let unchanged = Ok(Ok((OutsideChangeTake::Unchanged, Some(sha.clone()))));
            if taken.as_ref() == Some(&sha) || (taken.is_none() && text == head.text) {
                return unchanged;
            }
            let doc = match draft_doc(store, cache, &descriptor) {
                Ok(doc) => doc,
                Err(error) => return Ok(Err(error)),
            };
            let Some(shown) = shown_text(&doc, &head) else {
                return kept;
            };
            let mark = |store: &mut EngineStore| {
                store
                    .write_with(&NoFaults, |tx| {
                        dohc_engine_storage::text::insert(tx, &sha, text.len() as i64, &text, true)
                            .map_err(dohc_engine_storage::StorageError::persist_public)?;
                        held_outside_changes::record_in(
                            tx,
                            &held_outside_changes::HeldOutsideChange {
                                workspace_id: key.workspace_id.clone(),
                                version_id: key.version_id.clone(),
                                object_id: key.object_id.clone(),
                                path: path.clone(),
                                observed_sha256: sha.clone(),
                                observed_size: text.len() as u64,
                                first_observed_at_ms: now_ms,
                                observed_at_ms: now_ms,
                                taken_sha256: Some(sha.clone()),
                            },
                        )
                    })
                    .map(drop)
            };
            if shown == text {
                mark(store)?;
                return unchanged;
            }
            let base_sha = match &taken {
                Some(taken) if hex_sha256(shown.as_bytes()) == *taken => taken.clone(),
                None if !descriptor.native_unsettled
                    && descriptor.pending_bytes == 0
                    && shown == head.text =>
                {
                    head.blob_sha256.clone()
                }
                _ => return kept,
            };
            if doc.has_reader_source() {
                return kept;
            }
            let Ok(update) =
                doc.fold_outside_save_derived(ContentKind::Richdoc, &text, Some(&shown))
            else {
                return kept;
            };
            if update.len() > dohc_engine_collab::limits::MAX_YDOC_UPDATE_BYTES
                || shown_text(&doc, &head).as_deref() != Some(text.as_str())
            {
                return kept;
            }
            let identity = format!(
                "{sha}:{base_sha}:{}:{}:{}:{path}",
                head.latest_moment_id,
                descriptor.revision,
                hex_sha256(&update)
            );
            let appended = draft::append_draft_cached(
                store,
                cache,
                &key.workspace_id,
                OwnerDraftAppendInput {
                    person_edit: false,
                    binding: descriptor.binding,
                    expected_revision: Some(descriptor.revision),
                    append_key: format!("outside-change:{}", hex_sha256(identity.as_bytes())),
                    update,
                    now_ms,
                    agent_declaration: None,
                    agent_run_id: None,
                    automation_declaration: None,
                },
                &NoFaults,
            );
            if let Err(error) = appended {
                return Ok(Err(error));
            }
            mark(store)?;
            Ok(Ok((OutsideChangeTake::Taken, Some(sha))))
        })
        .await
    }
}
