//! Bringing large files to a relay, before the changes that name them.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::time::{Duration, Instant};

use dohc_engine_domain::work_references::{WorkTarget, pending_work_references};
use dohc_engine_storage::{EngineStore, FaultInjector, TxnOutcome};

use crate::hydration::BlobKind;
use crate::large_file_send::{LargeFile, Next, goes_in_parts, large_files, next, send_in_tx};
use crate::moment_apply::large_files::{show_file_here_in_tx, waits_for_an_answer};
use crate::relay::{PushWorkspaceProgress, local, local_blob_bytes, push_identity};
use crate::{
    BlobHaveRequest, BlobUploadRequest, FileParts, FileUploadRequest, MAX_BLOB_UPLOAD_BATCH,
    MAX_SMALL_FILE_UPLOAD_BATCH, RelayError, RelaySyncClient, RelayTransport, ReplicationEnvelope,
    SyncError, SyncIdentity,
};

/// How long one call goes on starting uploads. The next one goes on from the
/// parts the relay has by then.
const SEND_BUDGET: Duration = Duration::from_secs(5);
/// How often a relay may still ask for parts that it was sent.
const MAX_ASKS: u8 = 3;

type Revision = (String, String, String);

/// An upload can span many calls. Only count a retry when the relay
/// asks again after a complete round or loses an acknowledged part.
#[derive(Default)]
pub(crate) struct FileRounds {
    files: BTreeMap<Revision, FileRound>,
    sending: Option<SentBatch>,
}

#[derive(Default)]
struct FileRound {
    lost: u8,
    acknowledged: BTreeSet<String>,
    complete: bool,
}

struct SentBatch {
    revision: Revision,
    parts: Vec<String>,
    completes_round: bool,
}

impl FileRounds {
    fn acknowledge(&mut self) {
        if let Some(batch) = self.sending.take() {
            let round = self.files.entry(batch.revision).or_default();
            round.acknowledged.extend(batch.parts);
            round.complete = batch.completes_round;
        }
    }

    fn accepts_request(&mut self, key: &Revision, missing: &[String]) -> bool {
        let Some(round) = self.files.get_mut(key) else {
            return true;
        };
        if round.complete || missing.iter().any(|part| round.acknowledged.contains(part)) {
            round.lost += 1;
            round.acknowledged.clear();
            round.complete = false;
        }
        round.lost < MAX_ASKS
    }
}

/// Content the relay has, as far as this pass knows.
#[derive(Default)]
pub(crate) struct RelayContent {
    pub(crate) blobs: BTreeSet<String>,
    /// Stop asking for multipart uploads during this scan. Previously
    /// published files can still shrink to an ordinary upload or be deleted.
    pub(crate) parts_unsupported: bool,
    /// Earlier refusals in this scan, by version, object and content. A
    /// changed file gets a fresh attempt even when its old manifest failed.
    pub(crate) refused: BTreeMap<Revision, RelayError>,
    pub(crate) rounds: FileRounds,
    file: Option<FileUpload>,
    pub(crate) upload_pace: UploadPace,
    /// Something was uploaded, so the next call goes on from more than this one
    /// did, however slow the connection is.
    pub(crate) has_sent: bool,
}

/// How many ordinary files to upload together.
pub(crate) struct UploadPace {
    pub(crate) files: usize,
    /// When the last of them were sent, and the first of those.
    sending: Option<(Instant, String)>,
}

impl Default for UploadPace {
    fn default() -> Self {
        Self {
            files: MAX_BLOB_UPLOAD_BATCH,
            sending: None,
        }
    }
}

impl UploadPace {
    /// Asking again for the same files, as a push does until they are sent,
    /// keeps the time they began.
    pub(crate) fn sends(&mut self, first: &str) {
        if self.sending.as_ref().is_none_or(|(_, sha)| sha != first) {
            self.sending = Some((Instant::now(), first.to_owned()));
        }
    }

    /// Sends more together once the relay took the last ones quickly. The
    /// changes before a batch wait for all of it, so a slow connection goes back
    /// to a few. The number holds until then: a refusal answers only the same
    /// batch.
    pub(crate) fn arrived(&mut self) {
        if let Some((sent_at, _)) = self.sending.take() {
            self.files = match sent_at.elapsed().as_secs() {
                0 => (self.files * 4).min(MAX_SMALL_FILE_UPLOAD_BATCH),
                1..4 => self.files,
                _ => MAX_BLOB_UPLOAD_BATCH,
            };
        }
    }
}

/// A file on its way to the relay.
struct FileUpload {
    sha256: String,
    parts: FileParts,
    /// What the relay still asked for. `None` before it is asked, and again
    /// once all of that was sent.
    missing: Option<Vec<String>>,
    batch: usize,
    /// When this batch started, and its first part. The deferred transport
    /// confirms the whole batch together, or leaves it to replay the error.
    sending: Option<(Instant, String)>,
}

/// One pass over a workspace's large files.
#[derive(Default)]
pub(crate) struct LargeFilePass {
    references: Vec<crate::WorkReferenceMapping>,
    files: VecDeque<LargeFile>,
    /// Those that wait for another version of the file.
    later: Vec<LargeFile>,
    /// Content that was uploaded for the first of `files`.
    uploaded: Option<String>,
    sent: LargeFilesSent,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LargeFilesSent {
    /// The server declined multipart uploads but also refused a separate
    /// file. Keep that refusal so its own card can say why.
    pub parts_unsupported: bool,
    /// There are new changes to push.
    pub has_changes: bool,
    /// Files whose content the relay did not take.
    pub refused: Vec<LargeFileRefusal>,
    /// Another call has more to send.
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LargeFileRefusal {
    pub file: LargeFile,
    pub sha256: String,
    pub error: RelayError,
}

impl PushWorkspaceProgress {
    /// A batch can arrive after the caller stopped waiting. As with an
    /// on-time reply, ask again before publishing.
    pub fn finish_file_batch(&mut self) {
        self.relay_content.rounds.acknowledge();
    }

    /// The caller stopped waiting for parts. Report the files that already
    /// finished or were refused before this one, just as at the send budget.
    pub fn unfinished_large_files(&self) -> LargeFilesSent {
        LargeFilesSent {
            has_more: true,
            ..self
                .large_files
                .as_ref()
                .map(|pass| pass.sent.clone())
                .unwrap_or_default()
        }
    }
}

/// A file can change here while its home does not sync. A question about it
/// can't be answered until it shows that.
fn show_files_in_questions(
    store: &mut EngineStore,
    faults: &dyn FaultInjector,
    files: &[LargeFile],
) -> Result<(), RelayError> {
    let asked = store
        .read_with(|conn| {
            let mut asked = Vec::new();
            for file in files {
                if waits_for_an_answer(conn, &file.workspace_id, &file.version_id, &file.object_id)?
                {
                    asked.push(file);
                }
            }
            Ok::<_, SyncError>(asked)
        })
        .map_err(local)?;
    if asked.is_empty() {
        return Ok(());
    }
    let shown = store.write_with(faults, |tx| {
        asked.iter().try_for_each(|file| {
            show_file_here_in_tx(tx, &file.workspace_id, &file.version_id, &file.object_id)
        })
    });
    match shown.map_err(local)? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => Err(local(SyncError::FaultCrash)),
    }
}

impl RelayError {
    /// Whether an upload refusal is about this file, so the others can still go.
    pub fn is_file_refusal(&self) -> bool {
        matches!(
            self,
            Self::QuotaExceeded
                | Self::PayloadTooLarge
                | Self::BadRequest
                | Self::BlobInvalid
                // As when it keeps losing parts of this file.
                | Self::InvalidResponse
        )
    }
}

impl<T: RelayTransport> RelaySyncClient<T> {
    /// Upload what changed in large files, and put those changes in the log
    /// for the next push. Files already here when this first runs are sent as
    /// they are now, along with the copies named versions began with.
    /// While it answers `has_more`, call it again with a new
    /// `progress`.
    pub fn send_large_files(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        progress: &mut PushWorkspaceProgress,
    ) -> Result<LargeFilesSent, RelayError> {
        let identity = push_identity(store, workspace_id)?;
        progress.is_for(&identity);
        let until = progress.started + SEND_BUDGET;
        if progress.large_files.is_none() {
            let files = store
                .read_with(|conn| {
                    if crate::hosted::is_hosted(conn, workspace_id)?
                        || !crate::workspace_replicates_with_relay(conn, workspace_id)?
                    {
                        return Ok(Vec::new());
                    }
                    large_files(conn, workspace_id)
                })
                .map_err(local)?;
            show_files_in_questions(store, faults, &files)?;
            let mut references = Vec::new();
            if !files.is_empty() {
                for mapping in
                    pending_work_references(store, workspace_id).map_err(crate::relay::domain)?
                {
                    let WorkTarget::File {
                        version_id,
                        object_id,
                    } = &mapping.target
                    else {
                        continue;
                    };
                    if version_id != "main"
                        || !files.iter().any(|file| {
                            &file.version_id == version_id && &file.object_id == object_id
                        })
                    {
                        continue;
                    }
                    if store
                        .read_with(|conn| {
                            crate::large_file_send::has_large_head(
                                conn,
                                workspace_id,
                                version_id,
                                object_id,
                            )
                        })
                        .map_err(local)?
                    {
                        references.push(mapping);
                    }
                }
            }
            progress.large_files = Some(LargeFilePass {
                references,
                files: files.into(),
                ..LargeFilePass::default()
            });
        }
        let content = &mut progress.relay_content;
        let pass = progress
            .large_files
            .as_mut()
            .ok_or(RelayError::InvalidResponse)?;
        if !pass.references.is_empty() {
            crate::relay::register_large_file_references(
                self.transport(),
                store,
                &identity,
                &pass.references,
            )?;
            pass.references.clear();
        }
        let mut waited = false;
        loop {
            let Some(file) = pass.files.front().cloned() else {
                if waited || pass.later.is_empty() {
                    break;
                }
                waited = true;
                pass.files.extend(pass.later.drain(..));
                continue;
            };
            let todo = store
                .read_with(|conn| next(conn, &file, pass.uploaded.as_deref()))
                .map_err(local)?;
            match todo {
                Next::Nothing => {
                    pass.files.pop_front();
                    pass.uploaded = None;
                }
                Next::Later => {
                    pass.later.extend(pass.files.pop_front());
                    pass.uploaded = None;
                }
                Next::Upload(sha256) => {
                    let key = (
                        file.version_id.clone(),
                        file.object_id.clone(),
                        sha256.clone(),
                    );
                    let result = match content.refused.get(&key) {
                        Some(error) => Err(error.clone()),
                        None => {
                            self.upload_content(store, &identity, &file, &sha256, until, content)
                        }
                    };
                    match result {
                        Ok(true) => pass.uploaded = Some(sha256),
                        Ok(false) => {
                            return Ok(LargeFilesSent {
                                has_more: true,
                                ..pass.sent.clone()
                            });
                        }
                        Err(RelayError::LargeFilesUnsupported) => {
                            content.parts_unsupported = true;
                            content.file = None;
                            pass.files.pop_front();
                            pass.uploaded = None;
                        }
                        Err(error) if error.is_file_refusal() => {
                            content.file = None;
                            content.refused.insert(key, error.clone());
                            pass.sent.refused.push(LargeFileRefusal {
                                file,
                                sha256,
                                error,
                            });
                            pass.files.pop_front();
                            pass.uploaded = None;
                        }
                        Err(error) => return Err(error),
                    }
                }
                Next::Ordinary | Next::Begin(_) | Next::Change(_) => {
                    let sent = store
                        .write_with(faults, |tx| send_in_tx(tx, &file, pass.uploaded.as_deref()));
                    match sent.map_err(local)? {
                        TxnOutcome::Committed(()) => {}
                        TxnOutcome::Crashed { .. } => return Err(local(SyncError::FaultCrash)),
                    }
                    pass.sent.has_changes = true;
                    if todo == Next::Ordinary {
                        // Sent in every version, and the rest is for a push.
                        pass.files.retain(|other| other.object_id != file.object_id);
                        pass.later.retain(|other| other.object_id != file.object_id);
                        pass.uploaded = None;
                    }
                }
            }
        }
        if content.parts_unsupported && pass.sent.refused.is_empty() {
            return Err(RelayError::LargeFilesUnsupported);
        }
        pass.sent.parts_unsupported = content.parts_unsupported;
        Ok(pass.sent.clone())
    }

    /// Returns whether the relay has all of it now, or time ran out first.
    fn upload_content(
        &self,
        store: &EngineStore,
        identity: &SyncIdentity,
        file: &LargeFile,
        sha256: &str,
        until: Instant,
        content: &mut RelayContent,
    ) -> Result<bool, RelayError> {
        let length = store
            .read_with(|conn| crate::large_file_send::stored_length(conn, sha256))
            .map_err(local)?
            .and_then(|length| u64::try_from(length).ok())
            .ok_or(RelayError::BlobInvalid)?;
        if goes_in_parts(length) {
            if content.parts_unsupported {
                return Err(RelayError::LargeFilesUnsupported);
            }
            return self.upload_file_parts(store, identity, file, sha256, until, content);
        }
        content.rounds.sending = None;
        if content.blobs.contains(sha256) {
            return Ok(true);
        }
        if content.has_sent && Instant::now() >= until {
            return Ok(false);
        }
        let asked = [sha256.to_owned()];
        let response = self.transport().blobs_have(BlobHaveRequest {
            workspace_id: identity.workspace_id.clone(),
            replication_epoch: identity.replication_epoch.clone(),
            stream_identity: identity.stream_identity.clone(),
            sha256s: asked.to_vec(),
        })?;
        if !response.validated_missing(&asked)?.is_empty() {
            let bytes = local_blob_bytes(store, sha256, BlobKind::Binary)?
                .ok_or(RelayError::BlobInvalid)?;
            self.transport()
                .upload_blobs(vec![part_upload(identity, sha256, bytes)])?;
            content.has_sent = true;
        }
        content.blobs.insert(sha256.to_owned());
        Ok(true)
    }

    /// Upload a file past the ordinary limit, starting nothing new from
    /// `until` on. Returns whether the relay has it all.
    pub(crate) fn upload_file_parts(
        &self,
        store: &EngineStore,
        identity: &SyncIdentity,
        file: &LargeFile,
        sha256: &str,
        until: Instant,
        content: &mut RelayContent,
    ) -> Result<bool, RelayError> {
        let RelayContent {
            blobs,
            file: slot,
            has_sent,
            rounds,
            ..
        } = content;
        let key = (
            file.version_id.clone(),
            file.object_id.clone(),
            sha256.to_owned(),
        );
        if slot.as_ref().is_none_or(|upload| upload.sha256 != sha256) {
            rounds.sending = None;
            *slot = Some(FileUpload::read(store, sha256)?);
        }
        let upload = slot.as_mut().ok_or(RelayError::InvalidResponse)?;
        loop {
            if let Some((sent_at, first)) = &upload.sending
                && blobs.contains(first)
            {
                rounds.acknowledge();
                // A slow connection sends fewer parts at a time, because a
                // batch that is cut off is lost whole.
                upload.batch = match sent_at.elapsed().as_secs() {
                    0 => (upload.batch * 2).min(MAX_BLOB_UPLOAD_BATCH),
                    1..4 => upload.batch,
                    _ => (upload.batch / 2).max(1),
                };
                upload.sending = None;
            }
            let Some(missing) = &upload.missing else {
                let response = self.transport().upload_file(FileUploadRequest {
                    workspace_id: identity.workspace_id.clone(),
                    replication_epoch: identity.replication_epoch.clone(),
                    stream_identity: identity.stream_identity.clone(),
                    version_id: file.version_id.clone(),
                    object_id: file.object_id.clone(),
                    sha256: sha256.to_owned(),
                    parts: upload.parts.clone(),
                })?;
                if response.missing.is_empty() {
                    rounds.files.remove(&key);
                    *slot = None;
                    return Ok(true);
                }
                if !rounds.accepts_request(&key, &response.missing)
                    || !response
                        .missing
                        .iter()
                        .all(|part| upload.parts.part_sha256s.contains(part))
                {
                    return Err(RelayError::InvalidResponse);
                }
                // It can have lost a part since it took it.
                for part in &response.missing {
                    blobs.remove(part);
                }
                upload.missing = Some(response.missing);
                continue;
            };
            let batch = missing
                .iter()
                .filter(|part| !blobs.contains(*part))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .take(upload.batch)
                .cloned()
                .collect::<Vec<_>>();
            let Some(first) = batch.first() else {
                upload.missing = None;
                continue;
            };
            // A refusal belongs to the exact request. Consume it even if the
            // time for starting new uploads ran out while it was on the wire.
            if upload.sending.is_none() && *has_sent && Instant::now() >= until {
                return Ok(false);
            }
            let uploads = batch
                .iter()
                .map(|part| {
                    let bytes = upload.part(store, part)?;
                    Ok(part_upload(identity, part, bytes))
                })
                .collect::<Result<Vec<_>, RelayError>>()?;
            upload.sending = Some((Instant::now(), first.clone()));
            let complete = missing
                .iter()
                .all(|part| blobs.contains(part) || batch.contains(part));
            rounds.sending = Some(SentBatch {
                revision: key.clone(),
                parts: batch.clone(),
                completes_round: complete,
            });
            self.transport().upload_blobs(uploads)?;
            *has_sent = true;
            blobs.extend(batch);
        }
    }
}

fn part_upload(identity: &SyncIdentity, sha256: &str, bytes: Vec<u8>) -> BlobUploadRequest {
    BlobUploadRequest {
        workspace_id: identity.workspace_id.clone(),
        replication_epoch: identity.replication_epoch.clone(),
        stream_identity: identity.stream_identity.clone(),
        sha256: sha256.to_owned(),
        bytes,
    }
}

fn read_error(error: dohc_engine_storage::StorageError) -> RelayError {
    match error {
        dohc_engine_storage::StorageError::BlobIntegrity { .. } => RelayError::BlobInvalid,
        error => local(error.into()),
    }
}

impl FileUpload {
    fn read(store: &EngineStore, sha256: &str) -> Result<Self, RelayError> {
        let part_sha256s = store
            .read_with(|conn| dohc_engine_storage::file_part_digests(conn, sha256))
            .map_err(read_error)?
            .ok_or(RelayError::BlobInvalid)?;
        let byte_length = store
            .read_with(|conn| crate::large_file_send::stored_length(conn, sha256))
            .map_err(local)?
            .and_then(|length| u64::try_from(length).ok())
            .ok_or(RelayError::BlobInvalid)?;
        Ok(Self {
            sha256: sha256.to_owned(),
            parts: FileParts {
                byte_length,
                part_sha256s,
            },
            missing: None,
            batch: 1,
            sending: None,
        })
    }

    fn part(&self, store: &EngineStore, part_sha256: &str) -> Result<Vec<u8>, RelayError> {
        let position = self
            .parts
            .part_sha256s
            .iter()
            .position(|part| part == part_sha256)
            .ok_or(RelayError::InvalidResponse)?;
        store
            .read_with(|conn| {
                dohc_engine_storage::read_file_part(conn, &self.sha256, position, part_sha256)
            })
            .map_err(read_error)
    }
}

/// The first large file in `ops` whose content is missing at the relay and
/// goes there in parts, after the place of its change in `ops`.
pub(crate) fn file_in_parts(
    store: &EngineStore,
    workspace_id: &str,
    ops: &[ReplicationEnvelope],
    missing: &BTreeSet<String>,
) -> Result<Option<(usize, LargeFile, String)>, RelayError> {
    if missing.is_empty() {
        return Ok(None);
    }
    store
        .read_with(|conn| {
            for (place, op) in ops.iter().enumerate() {
                let rows = match op.op_kind.as_str() {
                    "moment.append" => std::slice::from_ref(&op.payload),
                    "version.create" => op.payload["forkSnapshots"]
                        .as_array()
                        .map_or(&[][..], Vec::as_slice),
                    _ => continue,
                };
                for row in rows {
                    let (Some(version_id), Some(object_id)) =
                        (op.payload["versionId"].as_str(), row["objectId"].as_str())
                    else {
                        continue;
                    };
                    for field in [
                        "payloadAfterBlobSha256",
                        "payloadBeforeBlobSha256",
                        "beforeBlobSha256",
                        "blobSha256",
                    ] {
                        let Some(sha256) = row[field].as_str() else {
                            continue;
                        };
                        let length = crate::large_file_send::stored_length(conn, sha256)?;
                        if missing.contains(sha256)
                            && length.is_some_and(|length| goes_in_parts(length.max(0) as u64))
                            && dohc_engine_storage::is_large_file(conn, workspace_id, object_id)?
                        {
                            let file = LargeFile {
                                workspace_id: workspace_id.to_owned(),
                                version_id: version_id.to_owned(),
                                object_id: object_id.to_owned(),
                            };
                            return Ok(Some((place, file, sha256.to_owned())));
                        }
                    }
                }
            }
            Ok(None)
        })
        .map_err(local)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_upload_that_took_long_sends_few_files_next_however_often_it_was_asked_for() {
        let mut pace = UploadPace::default();
        for files in [16, 64, 128, 128] {
            pace.sends("quick");
            pace.arrived();
            assert_eq!(pace.files, files);
        }
        pace.sending = Instant::now()
            .checked_sub(Duration::from_secs(5))
            .map(|sent_at| (sent_at, "slow".to_owned()));
        pace.sends("slow");
        pace.arrived();
        assert_eq!(pace.files, MAX_BLOB_UPLOAD_BATCH);
    }
}
