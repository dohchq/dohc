//! Large files between computers, through a relay that stores them.
use std::sync::Arc;

use dohc_engine_domain::{
    CaptureIngest, CaptureIngestBinary, CaptureRetire, CreateNamedVersion, DomainError,
    RenameTextFile, ResolveConflictKind, ResolveTextConflict, RollbackTextFileMutation,
    TextConflict, capture_ingest_binary_in_tx, capture_ingest_in_tx, capture_retire_in_tx,
    load_text_conflict_in_tx, rename_text_in_tx,
};
use dohc_engine_storage::{FILE_PART_BYTES, MAX_ORDINARY_FILE_BYTES, StorageError, hex_sha256};

use super::*;

/// What the relay holds and was asked.
#[derive(Default)]
struct Held {
    log: Vec<ReplicationEnvelope>,
    blobs: BTreeMap<String, Vec<u8>>,
    files: BTreeMap<String, FileParts>,
    uploads: Vec<usize>,
    announced: Vec<String>,
    /// Answers every upload from this one on with an error.
    cut_off_after: Option<usize>,
    no_large_files: bool,
    unsupported_requests: usize,
    /// A file it has no room for.
    too_much: Option<String>,
    /// A file it asks for again each time.
    keeps_losing: Option<String>,
    /// Drops the uploaded parts of each file once it has the file.
    forgets_parts: bool,
}

#[derive(Clone, Default)]
struct Relay(Arc<Mutex<Held>>);

impl Relay {
    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.0.lock().unwrap()
    }

    /// The length of each upload since the last call.
    fn uploads(&self) -> Vec<usize> {
        std::mem::take(&mut self.held().uploads)
    }

    fn file_changes(&self) -> usize {
        let held = self.held();
        let changes = held.log.iter().filter(|op| op.op_kind == "moment.append");
        changes.count()
    }
}

macro_rules! refused {
    ($($method:ident($request:ty) -> $response:ty;)*) => {
        $(fn $method(&self, _req: $request) -> Result<$response, RelayError> {
            Err(RelayError::InvalidResponse)
        })*
    };
}

impl RelayTransport for Relay {
    fn push(&self, req: PushRequest) -> Result<PushResponse, RelayError> {
        let mut held = self.held();
        if req.pending_large_files {
            assert!(req.ops.is_empty());
            held.announced.extend(
                req.work_references
                    .iter()
                    .map(|mapping| mapping.reference.clone()),
            );
        }
        let accepted = req.ops.len();
        for mut op in req.ops {
            // As the relay does, so that no computer waits for lost content.
            for field in [
                "payloadAfterBlobSha256",
                "payloadBeforeBlobSha256",
                "beforeBlobSha256",
            ] {
                if let Some(sha) = op.payload[field].as_str()
                    && !held.blobs.contains_key(sha)
                    && !held.files.contains_key(sha)
                {
                    return Err(RelayError::BlobReferenceMissing);
                }
            }
            let known = held
                .log
                .iter()
                .any(|row| (&row.origin_id, row.origin_seq) == (&op.origin_id, op.origin_seq));
            if !known {
                op.relay_seq = Some(held.log.len() as i64 + 1);
                held.log.push(op);
            }
        }
        let current_max_origin_seq = held
            .log
            .iter()
            .filter(|op| op.origin_id == req.origin_id)
            .map(|op| op.origin_seq)
            .max()
            .unwrap_or(-1);
        Ok(PushResponse {
            registered_references: req
                .work_references
                .into_iter()
                .map(|mapping| mapping.reference)
                .collect(),
            settlement_refusals: Vec::new(),
            hosted_refusals: Vec::new(),
            accepted,
            inserted: accepted,
            skipped: 0,
            current_max_origin_seq,
        })
    }

    fn pull(&self, req: PullRequest) -> Result<PullResponse, RelayError> {
        let held = self.held();
        let from = usize::try_from(req.cursor.max(0))
            .unwrap()
            .min(held.log.len());
        let ops: Vec<_> = held.log[from..].iter().take(req.limit).cloned().collect();
        let next = from + ops.len();
        Ok(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            has_more: next < held.log.len(),
            next_cursor: next as i64,
            ops,
        })
    }

    fn lookup_log_coordinate(
        &self,
        req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError> {
        let held = self.held();
        let row = held
            .log
            .iter()
            .find(|op| op.origin_id == req.origin_id && op.origin_seq == req.origin_seq);
        Ok(row.cloned().map_or(
            LogCoordinateResponse::Absent,
            LogCoordinateResponse::Present,
        ))
    }

    fn blobs_have(&self, req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        let held = self.held();
        let mut missing = req.sha256s;
        missing.retain(|sha| !held.blobs.contains_key(sha) && !held.files.contains_key(sha));
        Ok(BlobHaveResponse { missing })
    }

    fn upload_blob(&self, req: BlobUploadRequest) -> Result<(), RelayError> {
        let mut held = self.held();
        if held.too_much.as_ref() == Some(&req.sha256) {
            return Err(RelayError::QuotaExceeded);
        }
        if held.cut_off_after == Some(0) {
            return Err(RelayError::Partitioned);
        }
        held.cut_off_after = held.cut_off_after.map(|left| left - 1);
        assert_eq!(hex_sha256(&req.bytes), req.sha256);
        assert!(req.bytes.len() <= MAX_ORDINARY_FILE_BYTES);
        held.uploads.push(req.bytes.len());
        held.blobs.insert(req.sha256, req.bytes);
        Ok(())
    }

    fn upload_file(&self, req: FileUploadRequest) -> Result<FileUploadResponse, RelayError> {
        let mut held = self.held();
        if held.no_large_files {
            held.unsupported_requests += 1;
            return Err(RelayError::LargeFilesUnsupported);
        }
        if held.too_much.as_ref() == Some(&req.sha256) {
            return Err(RelayError::QuotaExceeded);
        }
        if req.parts.byte_length <= MAX_ORDINARY_FILE_BYTES as u64 {
            return Err(RelayError::BadRequest);
        }
        let mut missing: Vec<_> = req.parts.part_sha256s.clone();
        if held.keeps_losing.as_ref() != Some(&req.sha256) {
            missing.retain(|part| !held.blobs.contains_key(part));
        }
        if missing.is_empty() {
            held.files.insert(req.sha256, req.parts);
            if held.forgets_parts {
                held.blobs.clear();
            }
        }
        Ok(FileUploadResponse { missing })
    }

    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError> {
        let held = self.held();
        let one = |blob: BlobDownloadSpec| {
            let whole = |sha: &String| held.blobs.get(sha).cloned().ok_or(RelayError::BlobMissing);
            let Some(file) = held.files.get(&blob.sha256) else {
                let bytes = whole(&blob.sha256)?;
                return Ok(BlobDownloadResponse { bytes, parts: None });
            };
            Ok(match blob.part {
                None => BlobDownloadResponse {
                    bytes: Vec::new(),
                    parts: Some(file.clone()),
                },
                Some(part) => BlobDownloadResponse {
                    bytes: whole(&file.part_sha256s[part])?,
                    parts: None,
                },
            })
        };
        Ok(BlobDownloadBatchResponse {
            results: req.blobs.into_iter().map(one).collect(),
        })
    }

    refused! {
        probe(ProbeRequest) -> ProbeResponse;
        claim_workspace(ClaimRequest) -> ClaimResponse;
        rotate_epoch(EpochRequest) -> EpochResponse;
        upload_key_envelope(KeyEnvelopeRequest) -> KeyEnvelopeResponse;
        download_key_envelope(KeyEnvelopeDownloadRequest) -> KeyEnvelopeDownloadResponse;
        shared_channel_pull(SharedChannelRequest) -> SharedChannelResponse;
        share_log_push(ShareLogPushRequest) -> PushResponse;
        share_view_pull(ShareViewRequest) -> ShareViewResponse;
        share_blob(ShareBlobRequest) -> BlobDownloadResponse;
        share_blob_upload(ShareBlobUploadRequest) -> ();
        share_proposal_submit(ShareProposalSubmitRequest) -> ShareProposalSubmitResponse;
        share_collection_write(ShareCollectionWriteRequest) -> ShareCollectionWriteResponse;
    }
}

const FILMS: u8 = 6;

/// Film 0 fits the ordinary limit. The others have 11 parts and differ in the
/// last one.
fn film(film: u8) -> Vec<u8> {
    let parts = if film == 0 { 2 } else { 11 };
    let mut bytes = Vec::with_capacity(parts * FILE_PART_BYTES);
    for part in 1..parts {
        bytes.resize(part * FILE_PART_BYTES, part as u8);
    }
    bytes.resize(parts * FILE_PART_BYTES, 200 + film);
    bytes
}

fn film_sha(film_number: u8) -> &'static str {
    static SHAS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    &SHAS.get_or_init(|| (0..FILMS).map(|number| hex_sha256(&film(number))).collect())
        [usize::from(film_number)]
}

/// Something someone does on a computer.
type Act<'a> = &'a dyn Fn(&mut Computer);

struct Computer {
    engine: EngineStore,
    name: &'static str,
    relay: RelaySyncClient<Relay>,
    /// The id of the next change made here, and its time.
    next: i64,
    /// Whether the home syncs. If not, a change isn't put in the log.
    syncs: bool,
    /// Removed once the store is closed.
    _scratch: ScratchDir,
}

impl Computer {
    fn new(name: &'static str, relay: &Relay) -> Self {
        let (scratch, _path, mut engine) = open_store();
        adopt_join_identity(
            &mut engine,
            "ws",
            name,
            "epoch-1",
            "stream-1",
            1_000,
            &NoFaults,
        )
        .unwrap();
        VersionedTextStore::new(&mut engine)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .unwrap();
        engine.enable_large_files(1_000).unwrap();
        let mut computer = Self {
            syncs: true,
            _scratch: scratch,
            engine,
            name,
            relay: RelaySyncClient::new(relay.clone()),
            next: 2_000,
        };
        computer.sync();
        computer
    }

    fn change(
        &mut self,
        make: impl FnOnce(&rusqlite::Transaction<'_>, i64, String) -> Result<String, DomainError>,
    ) {
        self.next += 1;
        let (now, id) = (self.next, format!("{}-{}", self.name, self.next));
        let syncs = self.syncs;
        let changes = |tx: &rusqlite::Transaction<'_>| -> i64 {
            tx.query_row("SELECT COUNT(*) FROM moments", [], |row| row.get(0))
                .unwrap()
        };
        self.engine
            .write_with(&NoFaults, |tx| {
                let before = changes(tx);
                let moment = make(tx, now, id)?;
                // Saving a file as it is makes no change.
                if syncs && changes(tx) > before {
                    journal_moment_append_in_tx(tx, "ws", &moment).unwrap();
                }
                Ok::<_, DomainError>(())
            })
            .unwrap();
    }

    fn save_in(&mut self, version: &str, path: &str, number: u8) {
        let is_small = number == 0;
        let input = CaptureIngestBinary {
            workspace_id: "ws".into(),
            version_id: version.into(),
            path: path.into(),
            bytes: film(number),
            metadata_origin: "capture".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 0,
            request_id: None,
            claim_foreign_head: true,
            track_large: self.tracks(version, path).unwrap_or(!is_small),
        };
        self.change(|tx, now_ms, _| {
            let input = CaptureIngestBinary { now_ms, ..input };
            capture_ingest_binary_in_tx(tx, &input).map(|saved| saved.moment_id)
        });
    }

    fn write_in(&mut self, version: &str, path: &str, text: &str) {
        let input = CaptureIngest {
            workspace_id: "ws".into(),
            version_id: version.into(),
            path: path.into(),
            text: text.into(),
            metadata_origin: "capture".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 0,
            request_id: None,
            claim_foreign_head: true,
        };
        self.change(|tx, now_ms, _| {
            let input = CaptureIngest { now_ms, ..input };
            capture_ingest_in_tx(tx, &input).map(|saved| saved.moment.moment_id)
        });
    }

    fn save(&mut self, path: &str, number: u8) {
        self.save_in("main", path, number);
    }

    /// Keep a film in one row, as an app's file is. The home's own file then
    /// has no parts either.
    fn keep_whole(&mut self, number: u8) {
        self.engine
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::put_binary_blob(tx, &film(number)).map(drop)
            })
            .unwrap();
    }

    /// Go through every change made here, as a home that starts to sync does.
    fn journal_all(&mut self) {
        let order = "group_concat(moment_id,',' ORDER BY moment_order)";
        let moments = self.text(&format!("SELECT {order} FROM moments"));
        self.engine
            .write_with(&NoFaults, |tx| {
                for moment in moments.split(',') {
                    journal_moment_append_in_tx(tx, "ws", moment).unwrap();
                }
                Ok::<_, DomainError>(())
            })
            .unwrap();
    }

    fn has_parts(&self) -> bool {
        self.text("SELECT CAST(count(*) AS TEXT) FROM file_part_order") != "0"
    }

    fn rename(&mut self, from: &str, to: &str) {
        self.rename_in("main", from, to);
    }

    fn rename_in(&mut self, version: &str, from: &str, to: &str) {
        self.change(|tx, now_ms, moment_id| {
            let input = RenameTextFile {
                workspace_id: "ws".into(),
                version_id: version.into(),
                from_path: from.into(),
                to_path: to.into(),
                moment_id,
                request_id: None,
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
            };
            rename_text_in_tx(tx, &input, |_, _| Ok(())).map(|renamed| renamed.moment.moment_id)
        });
    }

    fn delete(&mut self, path: &str) {
        self.delete_and("main", path, "");
    }

    /// Delete `path` and run `sql` before the delete can be sent. `{newest}` in
    /// it is the delete.
    fn delete_and(&mut self, version: &str, path: &str, sql: &str) {
        self.change(|tx, now_ms, _| {
            let input = CaptureRetire {
                workspace_id: "ws".into(),
                version_id: version.into(),
                path: path.into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms,
                request_id: None,
                only_if_text_head: false,
                only_if_capture_origin: false,
                allow_ydoc_origin: true,
            };
            let gone = capture_retire_in_tx(tx, &input)?;
            let moment_id = gone.retired.unwrap().moment.moment_id;
            tx.execute_batch(&sql.replace("{newest}", &moment_id))
                .unwrap();
            Ok(moment_id)
        });
    }

    /// Take back the last change to the main version, which was to `path`.
    fn roll_back(&mut self, path: &str) {
        let input = RollbackTextFileMutation {
            workspace_id: "ws".into(),
            version_id: "main".into(),
            path: path.into(),
            mutation_moment_id: self.text(
                "SELECT moment_id FROM moments WHERE version_id='main' \
                     ORDER BY moment_order DESC LIMIT 1",
            ),
            request_id: None,
            metadata_origin: "api".into(),
            author_json: None,
        };
        VersionedTextStore::new(&mut self.engine)
            .rollback_text_file_mutation_with(
                &input,
                &NoFaults,
                |_, _| Ok(()),
                |tx, _, _, moment, _| {
                    journal_moment_append_in_tx(tx, "ws", moment).unwrap();
                    Ok(())
                },
            )
            .unwrap();
    }

    fn fork(&mut self) {
        self.fork_as("draft");
    }

    fn fork_as(&mut self, version: &str) {
        self.fork_from("main", version);
    }

    fn fork_from(&mut self, from: &str, version: &str) {
        self.next += 1;
        let input = CreateNamedVersion {
            workspace_id: "ws".into(),
            new_version_id: version.into(),
            name: version.into(),
            from_version_id: from.into(),
            now_ms: self.next,
            request_id: None,
        };
        VersionedTextStore::new(&mut self.engine)
            .create_named_version_with(&input, &NoFaults, |tx, version| {
                journal_version_create_in_tx(tx, version).unwrap();
                Ok(())
            })
            .unwrap();
    }

    /// Answer the one open question.
    fn choose(&mut self, resolution: ResolveConflictKind) {
        self.try_choose(resolution).unwrap();
    }

    fn try_choose(&mut self, resolution: ResolveConflictKind) -> Result<(), DomainError> {
        let conflict_id = self.asked();
        self.try_answer(conflict_id, resolution)
    }

    /// An open question.
    fn asked(&self) -> String {
        self.text("SELECT conflict_id FROM conflicts WHERE status='open'")
    }

    fn try_answer(
        &mut self,
        conflict_id: String,
        resolution: ResolveConflictKind,
    ) -> Result<(), DomainError> {
        // As the app lists it now.
        let review_id = self
            .engine
            .read_with(|conn| {
                let tx = conn.unchecked_transaction().unwrap();
                let shown = load_text_conflict_in_tx(&tx, "ws", &conflict_id)?;
                Ok::<_, DomainError>(
                    shown.and_then(|mut shown| crate::review_conflict_in(&tx, &mut shown).unwrap()),
                )
            })
            .unwrap();
        let review_id = review_id.as_deref();
        self.next += 1;
        let id = format!("{}-{}", self.name, self.next);
        let input = ResolveTextConflict {
            workspace_id: "ws".into(),
            conflict_id,
            resolution,
            object_id: format!("{id}-object"),
            write_moment_id: format!("{id}-write"),
            delete_moment_id: format!("{id}-delete"),
            metadata_origin: "api".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: self.next,
            request_id: None,
            conflict_answer_budget_bytes: usize::MAX,
        };
        let still_shows =
            |tx: &rusqlite::Transaction<'_>, conflict: &mut TextConflict, id: &str| {
                crate::answer_review_in_tx(tx, conflict, id, input.now_ms)
                    .unwrap()
                    .then_some(())
                    .ok_or(DomainError::ConflictStaleTarget)
            };
        VersionedTextStore::new(&mut self.engine)
            .resolve_reviewed_text_conflict_with(
                &input,
                review_id.map(|id| (id, &still_shows as &dohc_engine_domain::ReviewedAnswer<'_>)),
                &NoFaults,
                |tx, conflict, _| {
                    let is_reviewed = review_id.is_some();
                    let plan =
                        prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict, is_reviewed);
                    Ok(plan.unwrap())
                },
                |tx, result, plan| {
                    commit_local_conflict_resolve_v1_in_tx(tx, &plan, result).unwrap();
                    Ok(())
                },
            )
            .map(|_| ())
    }

    /// Answer a question. When another film has the name, free that first, as
    /// someone must whose two films have each other's names elsewhere.
    fn choose_what_fits(&mut self, resolution: ResolveConflictKind) {
        match self.try_choose(resolution.clone()) {
            Err(DomainError::TargetPathExists) => {
                let taken = self.text(
                    "SELECT incoming_path FROM conflicts WHERE conflict_id=\
                       (SELECT conflict_id FROM conflicts WHERE status='open')",
                );
                let files = self.files();
                let free = ["film.mov", "cut.mov", "end.mov", "spare.mov", "extra.mov"]
                    .into_iter()
                    .find(|name| !files.contains(name))
                    .unwrap();
                self.rename(&taken, free);
                self.try_choose(resolution).unwrap();
            }
            chosen => chosen.unwrap(),
        }
    }

    fn send(&mut self) -> Result<LargeFilesSent, RelayError> {
        loop {
            let sent = self.relay.send_large_files(
                &mut self.engine,
                "ws",
                &NoFaults,
                &mut PushWorkspaceProgress::default(),
            )?;
            if !sent.has_more {
                return Ok(sent);
            }
        }
    }

    fn push(&mut self) {
        let outcome = self
            .relay
            .push_workspace(
                &mut self.engine,
                "ws",
                &NoFaults,
                &NoLiveLeases,
                3_000,
                usize::MAX,
            )
            .unwrap();
        assert!(
            matches!(outcome, SyncPassOutcome::Complete { .. }),
            "{outcome:?}"
        );
    }

    fn pull(&mut self) {
        loop {
            let page = self
                .relay
                .fetch_pull(&mut self.engine, "ws", &NoFaults)
                .unwrap();
            let outcome = self
                .relay
                .apply_pull(
                    &mut self.engine,
                    &mut Default::default(),
                    "ws",
                    &page,
                    &NoFaults,
                    &NoLiveLeases,
                    3_000,
                )
                .unwrap();
            let SyncPassOutcome::Complete {
                refusals,
                pending_cursor,
                has_more,
                ..
            } = outcome
            else {
                panic!("{outcome:?}");
            };
            assert_eq!(refusals, [], "{} refused a change", self.name);
            if let Some(cursor) = pending_cursor {
                self.relay
                    .commit_pull_cursor(
                        &mut self.engine,
                        "ws",
                        &cursor,
                        &NoFaults,
                        &NoLiveLeases,
                        3_000,
                    )
                    .unwrap();
            }
            if !has_more {
                return;
            }
        }
    }

    fn sync(&mut self) {
        assert_eq!(self.send().unwrap().refused, []);
        self.push();
        self.pull();
    }

    fn text(&self, sql: &str) -> String {
        self.engine
            .read_with(|conn| conn.query_row(sql, [], |row| row.get::<_, Option<String>>(0)))
            .unwrap()
            .unwrap_or_default()
    }

    /// Each file of `version` as `path film`, or `path digest` for text.
    fn files_in(&self, version: &str) -> String {
        let mut files = self.text(&format!(
            "SELECT group_concat(path||' '||COALESCE(binary_sha256,blob_sha256),', ' ORDER BY path) \
             FROM snapshots WHERE version_id='{version}'"
        ));
        for number in 0..FILMS {
            files = files.replace(film_sha(number), &number.to_string());
        }
        files
    }

    /// Without it, a file can't be written to disk or saved again.
    fn has_the_change_each_file_names(&self) {
        let missing = self.text(
            "SELECT group_concat(s.version_id||' '||s.path) FROM snapshots s \
             WHERE NOT EXISTS(SELECT 1 FROM moments m \
               WHERE m.workspace_id=s.workspace_id AND m.moment_id=s.latest_moment_id)",
        );
        assert_eq!(missing, "", "{}", self.name);
    }

    /// `number`, or film 1 where film 0 would make it an ordinary file: two
    /// changes to one of those don't always end the same everywhere.
    fn can_be(&self, version: &str, path: &str, number: u8) -> u8 {
        let file = LargeFile {
            workspace_id: "ws".into(),
            version_id: version.into(),
            object_id: self.text(&format!(
                "SELECT max(object_id) FROM snapshots \
                 WHERE version_id='{version}' AND path='{path}'"
            )),
        };
        let is_sent = self
            .engine
            .read_with(|conn| crate::large_file_send::is_large_elsewhere(conn, &file));
        if is_sent.unwrap() {
            number
        } else {
            number.max(1)
        }
    }

    /// Whether the film at `path` is a large file here, if there is one.
    fn tracks(&self, version: &str, path: &str) -> Option<bool> {
        let tracks = self.text(&format!(
            "SELECT max(EXISTS(SELECT 1 FROM large_files l WHERE l.object_id=s.object_id))||'' \
             FROM snapshots s WHERE version_id='{version}' AND path='{path}'"
        ));
        (!tracks.is_empty()).then_some(tracks == "1")
    }

    fn files(&self) -> String {
        self.files_in("main")
    }

    fn questions(&self) -> usize {
        self.text("SELECT CAST(count(*) AS TEXT) FROM conflicts WHERE status='open'")
            .parse()
            .unwrap()
    }
}

/// Sync every computer until none has anything new for another. A file waits for
/// its question, so one that a pull closed can leave something to send.
fn settle(relay: &Relay, computers: &mut [&mut Computer]) {
    let state = |computers: &[&mut Computer]| {
        let asked: Vec<_> = computers.iter().map(|one| one.questions()).collect();
        (relay.held().log.len(), asked)
    };
    for _ in 0..8 {
        let before = state(computers);
        for computer in &mut *computers {
            computer.sync();
        }
        if state(computers) == before {
            for computer in computers {
                computer.has_the_change_each_file_names();
            }
            return;
        }
    }
    panic!("the computers answer each other for ever");
}

fn assert_everywhere(computers: &[&mut Computer], files: &str) {
    for computer in computers {
        assert_eq!(computer.files(), files, "{}", computer.name);
        assert_eq!(computer.questions(), 0, "{}", computer.name);
    }
}

/// Two or three computers that all have `film.mov`, as film 1.
fn with_a_film(names: &[&'static str]) -> (Relay, Vec<Computer>) {
    let relay = Relay::default();
    let mut computers: Vec<_> = names
        .iter()
        .map(|name| Computer::new(name, &relay))
        .collect();
    computers[0].save("film.mov", 1);
    settle(&relay, &mut computers.iter_mut().collect::<Vec<_>>());
    for computer in &computers {
        assert_eq!(computer.files(), "film.mov 1");
    }
    relay.uploads();
    (relay, computers)
}

#[test]
fn a_film_reaches_the_other_computer_and_an_edit_sends_only_what_changed() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    // Nothing names the film before the relay has it.
    desk.push();
    assert_eq!(relay.file_changes(), 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_eq!(relay.uploads(), [FILE_PART_BYTES; 11]);
    assert_everywhere(&[&mut desk, &mut laptop], "film.mov 1");

    // Versions in between stay here. Only the last one is sent.
    desk.save("film.mov", 2);
    desk.save("film.mov", 3);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_eq!(relay.uploads(), [FILE_PART_BYTES]);
    assert_eq!(relay.file_changes(), 2);
    assert_everywhere(&[&mut desk, &mut laptop], "film.mov 3");

    laptop.save("film.mov", 4);
    settle(&relay, &mut [&mut laptop, &mut desk]);
    laptop.rename("film.mov", "cut.mov");
    settle(&relay, &mut [&mut laptop, &mut desk]);
    assert_eq!(relay.uploads(), [FILE_PART_BYTES]);
    assert_everywhere(&[&mut desk, &mut laptop], "cut.mov 4");

    // One that shrank goes whole, like any file of its size.
    desk.save("cut.mov", 0);
    settle(&relay, &mut [&mut laptop, &mut desk]);
    assert_eq!(relay.uploads(), [2 * FILE_PART_BYTES]);
    assert_everywhere(&[&mut desk, &mut laptop], "cut.mov 0");

    desk.delete("cut.mov");
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_everywhere(&[&mut desk, &mut laptop], "");
    assert_eq!(relay.file_changes(), 6);
}

#[test]
fn a_name_is_free_elsewhere_as_soon_as_it_is_free_here() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    // Edited and moved before the edit could be sent, and the name used again.
    desk.save("film.mov", 2);
    desk.rename("film.mov", "old.mov");
    desk.save("film.mov", 3);
    desk.push();
    laptop.pull();
    assert_eq!(laptop.files(), "old.mov 1");
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 3, old.mov 2");
}

#[test]
fn a_change_undone_before_it_was_sent_sends_nothing() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let before = relay.held().log.len();
    computers[0].save("film.mov", 2);
    computers[0].save("film.mov", 1);
    computers[0].sync();
    assert_eq!(relay.held().log.len(), before);
    assert!(relay.uploads().is_empty());
    // One that was not undone keeps its place in History, and who made it.
    computers[0].save("film.mov", 3);
    computers[0].sync();
    let sent = relay.held().log.last().unwrap().payload["momentId"].clone();
    let made = computers[0].text("SELECT latest_moment_id FROM snapshots");
    assert_eq!(sent, json!(made));
    let before = relay.held().log.len();
    // One made and deleted before it was sent never existed elsewhere.
    computers[0].save("other.mov", 2);
    computers[0].delete("other.mov");
    computers[0].sync();
    assert_eq!(relay.held().log.len(), before);
}

#[test]
fn an_interrupted_upload_goes_on_from_the_parts_that_arrived() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    desk.save("film.mov", 1);
    relay.held().cut_off_after = Some(7);
    assert_eq!(desk.send(), Err(RelayError::Partitioned));
    assert_eq!(relay.uploads().len(), 7);
    desk.push();
    assert_eq!(relay.file_changes(), 0);

    relay.held().cut_off_after = None;
    desk.sync();
    assert_eq!(relay.uploads().len(), 4);
    assert_eq!(relay.file_changes(), 1);
}

/// Each call finds its time used up, as when the relay takes long to answer.
#[test]
fn a_slow_relay_gets_a_part_in_each_call() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    desk.write_in("main", "note.txt", "one");
    desk.save("film.mov", 1);
    let late = || {
        let mut progress = PushWorkspaceProgress::default();
        progress.started -= std::time::Duration::from_secs(60);
        progress.end_preparation();
        progress
    };
    let calls_to_send = |desk: &mut Computer| {
        let mut calls = 0;
        loop {
            calls += 1;
            let sent = desk
                .relay
                .send_large_files(&mut desk.engine, "ws", &NoFaults, &mut late())
                .unwrap();
            assert_eq!(relay.uploads().len(), 1);
            if !sent.has_more {
                return calls;
            }
        }
    };
    assert_eq!(calls_to_send(&mut desk), 11);

    // The same goes for a push that brings back a film the relay lost. The
    // change before the film goes first, without a part of it.
    relay.held().blobs.clear();
    relay.held().files.clear();
    let mut pushes = 0;
    loop {
        pushes += 1;
        let outcome = desk
            .relay
            .resume_push_workspace(
                &mut desk.engine,
                "ws",
                &NoFaults,
                &NoLiveLeases,
                3_000,
                usize::MAX,
                &mut late(),
            )
            .unwrap();
        let SyncPassOutcome::Complete { has_more, .. } = outcome else {
            panic!("{outcome:?}");
        };
        assert_eq!(relay.uploads().len(), 1);
        if !has_more {
            break;
        }
    }
    assert_eq!(pushes, 12);
    assert_eq!(relay.file_changes(), 2);

    // And for a small film, which goes as a whole.
    desk.fork();
    desk.save("film.mov", 2);
    desk.save_in("draft", "film.mov", 0);
    assert_eq!(calls_to_send(&mut desk), 2);
}

#[test]
fn activation_sends_only_the_draft_base_after_a_file_was_deleted_in_both_versions() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 2);
    desk.save("film.mov", 1);
    desk.fork();
    desk.save_in("draft", "film.mov", 3);
    desk.delete("film.mov");
    desk.delete_and("draft", "film.mov", "");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    for computer in [&desk, &laptop] {
        assert_eq!(computer.files_in("draft"), "");
        assert_eq!(computer.files_in("main"), "");
        assert_eq!(computer.text("SELECT binary_sha256 FROM fork_base_snapshots WHERE version_id='draft' AND path='film.mov'"), film_sha(1));
    }
    assert_eq!(
        relay
            .held()
            .files
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [film_sha(1)]
    );
    assert_eq!(relay.uploads(), [FILE_PART_BYTES; 11]);
}

#[test]
fn activation_when_the_draft_starting_copy_does_not_fit() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    let pending = |computer: &Computer| {
        computer
            .engine
            .read_with(|conn| crate::large_file_send::unsent_large_files(conn, "ws", "draft"))
            .unwrap()
    };
    desk.save("film.mov", 1);
    desk.fork();
    desk.save("film.mov", 2);
    desk.save_in("draft", "film.mov", 3);
    relay.held().too_much = Some(film_sha(1).to_owned());
    let sent = desk.send().unwrap();
    let files = pending(&desk);
    assert_eq!(sent.refused.len(), 1);
    assert_eq!(sent.refused[0].error, RelayError::QuotaExceeded);
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].sha256, film_sha(3));
    assert_eq!(
        files[0].required_copy,
        Some(crate::RequiredFileCopy {
            version_id: "draft".to_owned(),
            sha256: sent.refused[0].sha256.clone(),
            byte_length: 11 * FILE_PART_BYTES as u64,
        })
    );
    // Even a small replacement has to wait for the starting copy.
    desk.save_in("draft", "film.mov", 0);
    let smaller = pending(&desk);
    assert_eq!(smaller[0].sha256, film_sha(0));
    assert_eq!(smaller[0].required_copy, files[0].required_copy);
    relay.held().too_much = None;
    desk.sync();
    laptop.pull();
    assert!(pending(&desk).is_empty());
    assert_eq!(laptop.files_in("draft"), "film.mov 0");
    assert_eq!(laptop.files_in("main"), "film.mov 2");
}

#[test]
fn activation_can_be_reversed_without_blocking_a_smaller_replacement() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("a.mov", 1);
    desk.save("b.mov", 1);
    desk.sync();
    laptop.pull();
    relay.uploads();
    relay.held().no_large_files = true;
    let first =
        desk.text("SELECT path FROM snapshots WHERE version_id='main' ORDER BY object_id LIMIT 1");
    let second = if first == "a.mov" { "b.mov" } else { "a.mov" };
    desk.save(&first, 2);
    desk.save(second, 0);
    desk.save("c.mov", 3);
    relay.held().too_much = Some(film_sha(0).to_owned());
    let mixed = desk.send().unwrap();
    assert!(mixed.parts_unsupported);
    assert_eq!(mixed.refused.len(), 1);
    assert_eq!(mixed.refused[0].sha256, film_sha(0));
    assert_eq!(mixed.refused[0].error, RelayError::QuotaExceeded);
    relay.held().too_much = None;
    relay.held().unsupported_requests = 0;
    assert_eq!(desk.send(), Err(RelayError::LargeFilesUnsupported));
    assert_eq!(relay.held().unsupported_requests, 1);
    desk.push();
    laptop.pull();
    let expected = if first == "a.mov" {
        "a.mov 1, b.mov 0"
    } else {
        "a.mov 0, b.mov 1"
    };
    assert_eq!(laptop.files_in("main"), expected);
    assert_eq!(relay.uploads(), [film(0).len()]);
    relay.held().no_large_files = false;
    desk.sync();
    laptop.pull();
    assert_eq!(laptop.files_in("main"), desk.files_in("main"));
}

#[test]
fn a_relay_without_large_files_is_sent_none_of_one() {
    let relay = Relay::default();
    relay.held().no_large_files = true;
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    assert_eq!(desk.send(), Err(RelayError::LargeFilesUnsupported));
    assert!(relay.uploads().is_empty());
    // Everything else goes on.
    desk.push();
    laptop.pull();
    assert_eq!(laptop.files(), "");
}

#[test]
fn a_film_the_relay_does_not_take_holds_up_no_other() {
    for error in [RelayError::QuotaExceeded, RelayError::InvalidResponse] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        desk.save("a.mov", 1);
        desk.save("b.mov", 2);
        let film = Some(film_sha(1).to_owned());
        if error == RelayError::QuotaExceeded {
            relay.held().too_much = film;
        } else {
            relay.held().keeps_losing = film;
        }
        let sent = desk.send().unwrap();
        assert!(sent.has_changes);
        let [refusal] = &sent.refused[..] else {
            panic!("{sent:?}");
        };
        assert_eq!(refusal.sha256, film_sha(1));
        assert_eq!(refusal.error, error);
        desk.push();
        laptop.pull();
        assert_eq!(laptop.files(), "b.mov 2");
    }
}

/// Main has a small film that others don't know as large until the draft's was
/// sent. Both go in one pass.
#[test]
fn a_film_goes_right_after_the_version_it_waits_for() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.fork();
    desk.save("film.mov", 0);
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert_eq!(laptop.files(), "film.mov 0");
    assert_eq!(laptop.files_in("draft"), "film.mov 1");
}

#[test]
fn activation_shows_a_small_main_file_waiting_for_a_deleted_drafts_base() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.fork();
    desk.save("film.mov", 0);
    desk.delete_and("draft", "film.mov", "");
    let pending = |computer: &Computer| {
        computer
            .engine
            .read_with(|conn| crate::large_file_send::unsent_large_files(conn, "ws", "main"))
            .unwrap()
    };
    relay.held().no_large_files = true;
    assert_eq!(desk.send(), Err(RelayError::LargeFilesUnsupported));
    desk.push();
    laptop.pull();
    assert_eq!(laptop.files_in("main"), "");
    assert_eq!(pending(&desk).len(), 1);
    relay.held().no_large_files = false;
    relay.held().too_much = Some(film_sha(1).to_owned());
    let sent = desk.send().unwrap();
    assert_eq!(sent.refused[0].file.version_id, "draft");
    assert_eq!(sent.refused[0].sha256, film_sha(1));
    let files = pending(&desk);
    let required = files[0].required_copy.as_ref().unwrap();
    assert_eq!(required.version_id, "draft");
    assert_eq!(required.sha256, film_sha(1));
    assert_eq!(required.byte_length, 11 * FILE_PART_BYTES as u64);
    relay.held().too_much = Some(film_sha(0).to_owned());
    let sent = desk.send().unwrap();
    assert_eq!(sent.refused[0].sha256, film_sha(0));
    assert!(pending(&desk)[0].required_copy.is_none());
    relay.held().too_much = None;
    desk.send().unwrap();
    assert_eq!(pending(&desk).len(), 1);
    desk.push();
    assert!(pending(&desk).is_empty());
    laptop.pull();
    assert_eq!(laptop.files_in("main"), "film.mov 0");
    assert_eq!(laptop.files_in("draft"), "");
}

#[test]
fn activation_resumes_in_order_after_an_unpublished_upload_expires_during_opt_out() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.send().unwrap();
    relay.uploads();
    {
        let mut held = relay.held();
        held.blobs.clear();
        held.files.clear();
        held.no_large_files = true;
    }
    desk.write_in("main", "note.md", "later");
    let blocked = desk.relay.push_workspace(
        &mut desk.engine,
        "ws",
        &NoFaults,
        &NoLiveLeases,
        3_000,
        usize::MAX,
    );
    assert!(matches!(blocked, Err(RelayError::LargeFilesUnsupported)));
    assert!(relay.uploads().is_empty());
    laptop.pull();
    assert_eq!(laptop.files_in("main"), "");
    // Incoming edits are independent of this computer's push cursor.
    laptop.write_in("main", "incoming.md", "incoming");
    laptop.push();
    desk.pull();
    assert!(desk.files_in("main").contains("incoming.md"));
    relay.held().no_large_files = false;
    desk.push();
    laptop.pull();
    assert_eq!(laptop.files_in("main"), desk.files_in("main"));
    let files = laptop.files_in("main");
    assert!(files.contains("note.md") && files.contains("film.mov 1"));
}

#[test]
fn a_push_brings_back_a_film_the_relay_lost() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    desk.save("cut.mov", 0);
    desk.save("film.mov", 1);
    desk.send().unwrap();
    relay.uploads();
    {
        let mut held = relay.held();
        held.blobs.clear();
        held.files.clear();
    }
    desk.push();
    // The change before the film doesn't wait for its parts.
    let uploads = relay.uploads();
    assert_eq!(uploads[0], film(0).len());
    assert_eq!(uploads[1..], [FILE_PART_BYTES; 11]);
    let mut laptop = Computer::new("laptop", &relay);
    laptop.pull();
    assert_eq!(laptop.files(), "cut.mov 0, film.mov 1");
}

#[test]
fn a_part_the_relay_lost_between_two_films_is_sent_again() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    desk.save("a.mov", 1);
    desk.save("b.mov", 2);
    relay.held().forgets_parts = true;
    assert_eq!(desk.send().unwrap().refused, []);
    assert_eq!(relay.uploads().len(), 22);
    assert_eq!(relay.held().files.len(), 2);
}

#[test]
fn what_one_relay_has_says_nothing_about_another() {
    let identity = |epoch: &str| SyncIdentity {
        workspace_id: "ws".into(),
        origin_id: "desk".into(),
        replication_epoch: epoch.into(),
        stream_identity: "stream-1".into(),
    };
    let mut progress = PushWorkspaceProgress::default();
    let part = || vec!["a".repeat(64)];
    progress.is_for(&identity("epoch-1"));
    progress.relay_content.blobs.extend(part());
    progress.is_for(&identity("epoch-1"));
    assert_eq!(progress.relay_content.blobs.len(), 1);
    progress.large_files = Some(Default::default());
    progress.is_for(&identity("epoch-1"));
    assert!(progress.large_files.is_some());
    progress.is_for(&identity("epoch-2"));
    assert!(progress.relay_content.blobs.is_empty());
    assert!(progress.large_files.is_none());
}

/// The one it replaced is what the next change starts from.
#[test]
fn a_push_brings_back_a_film_that_was_replaced_since() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    computers[0].save("film.mov", 2);
    computers[0].send().unwrap();
    {
        let mut held = relay.held();
        held.blobs.clear();
        held.files.clear();
    }
    computers[0].push();
    computers[1].pull();
    assert_eq!(computers[1].files(), "film.mov 2");
}

/// Nobody else ever had the large film, so it is an ordinary file to them.
#[test]
fn a_film_that_shrank_before_it_was_sent_is_an_ordinary_file() {
    for is_in_a_draft in [false, true] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        desk.save("film.mov", 1);
        if is_in_a_draft {
            desk.fork();
        }
        desk.save("film.mov", 0);
        // The draft still has the large one, and it is one file.
        assert_eq!(desk.tracks("main", "film.mov"), Some(is_in_a_draft));
        desk.rename("film.mov", "cut.mov");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_everywhere(&[&mut desk, &mut laptop], "cut.mov 0");
        assert_eq!(laptop.files_in("draft"), desk.files_in("draft"));
        for computer in [&desk, &laptop] {
            let tracks = computer.tracks("main", "cut.mov");
            assert_eq!(tracks, Some(is_in_a_draft), "{}", computer.name);
        }
        laptop.rename("cut.mov", "end.mov");
        settle(&relay, &mut [&mut laptop, &mut desk]);
        assert_everywhere(&[&mut desk, &mut laptop], "end.mov 0");
        desk.delete("end.mov");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_everywhere(&[&mut desk, &mut laptop], "");
    }
}

/// The draft began with the large film and shrank as well, before either was
/// sent. The other computer gets an ordinary file in both.
#[test]
fn a_film_that_shrank_in_every_version_is_an_ordinary_file() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.syncs = false;
    desk.save("film.mov", 1);
    desk.save("film.mov", 0);
    desk.syncs = true;
    assert_eq!(desk.tracks("main", "film.mov"), Some(true));
    desk.fork();
    desk.save_in("draft", "film.mov", 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    for computer in [&desk, &laptop] {
        assert_eq!(computer.tracks("main", "film.mov"), Some(false));
        assert_eq!(computer.files(), "film.mov 0");
        assert_eq!(computer.files_in("draft"), "film.mov 0");
        assert_eq!(computer.questions(), 0);
    }
    assert_eq!(relay.uploads(), [2 * FILE_PART_BYTES]);
}

/// Every draft began with another small state of the film.
#[test]
fn a_film_that_shrank_goes_to_any_number_of_drafts() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.syncs = false;
    desk.save("film.mov", 1);
    desk.save("film.mov", 0);
    for number in 0..35 {
        desk.fork_as(&format!("draft{number}"));
        let (from, to) = [("film.mov", "cut.mov"), ("cut.mov", "film.mov")][number % 2];
        desk.rename(from, to);
    }
    desk.syncs = true;
    desk.sync();
    assert_eq!(desk.tracks("main", "cut.mov"), Some(false));
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_everywhere(&[&mut desk, &mut laptop], "cut.mov 0");
    for number in 0..35 {
        let files = ["film.mov 0", "cut.mov 0"][number % 2];
        assert_eq!(
            laptop.files_in(&format!("draft{number}")),
            files,
            "{number}"
        );
    }
}

/// The film shrank and became an ordinary file. Someone takes that back.
#[test]
fn a_film_that_is_large_again_is_sent() {
    for is_whole in [false, true] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        if is_whole {
            desk.keep_whole(1);
        }
        desk.save("film.mov", 1);
        assert_eq!(desk.has_parts(), !is_whole);
        desk.save("film.mov", 0);
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(desk.tracks("main", "film.mov"), Some(false));
        desk.roll_back("film.mov");
        assert_eq!(desk.tracks("main", "film.mov"), Some(true));
        desk.save("note.pdf", 0);
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_everywhere(&[&mut desk, &mut laptop], "film.mov 1, note.pdf 0");
    }
}

/// A home that starts to sync again goes through all its changes. Those from
/// when the film was large still can't go as they were made.
#[test]
fn a_film_that_is_ordinary_again_sends_none_of_its_large_changes() {
    let then: [Act<'_>; 4] = [
        &|desk| desk.rename("film.mov", "cut.mov"),
        &|desk| {
            desk.save("film.mov", 2);
            desk.save("film.mov", 0);
        },
        &|desk| {
            desk.save("film.mov", 2);
            desk.save("film.mov", 0);
            desk.delete("film.mov");
        },
        // The first of these follows a change that is sent.
        &|desk| {
            desk.rename("film.mov", "cut.mov");
            desk.rename("cut.mov", "end.mov");
        },
    ];
    for (then, is_whole) in then.iter().flat_map(|then| [(then, false), (then, true)]) {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        if is_whole {
            desk.keep_whole(1);
            desk.keep_whole(2);
        }
        desk.syncs = false;
        desk.save("film.mov", 1);
        assert_eq!(desk.has_parts(), !is_whole);
        desk.save("film.mov", 0);
        desk.fork();
        then(&mut desk);
        let order = "FROM moments ORDER BY moment_order";
        let moments: Vec<String> = desk
            .text(&format!("SELECT group_concat(moment_id) {order}"))
            .split(',')
            .map(str::to_owned)
            .collect();
        let is_deleted = desk.files().is_empty();
        let sent = "SELECT group_concat(json_extract(payload_json,'$.momentId'),',' ORDER BY rowid) \
             FROM replication_log WHERE op_kind='moment.append'";

        desk.send().unwrap();
        // The draft's film is a change of the draft.
        let mut expected =
            desk.text("SELECT latest_moment_id FROM snapshots WHERE version_id='draft'");
        assert!(expected.starts_with("large_file_"), "{expected}");
        if !is_deleted {
            expected = format!("{},{expected}", moments.last().unwrap());
        }
        assert_eq!(desk.text(sent), expected);
        assert_eq!(desk.tracks("draft", "film.mov"), Some(false));

        set(&mut desk, "DELETE FROM replication_log");
        desk.engine
            .write_with(&NoFaults, |tx| {
                for moment in &moments {
                    journal_moment_append_in_tx(tx, "ws", moment).unwrap();
                }
                Ok::<_, DomainError>(())
            })
            .unwrap();
        assert_eq!(desk.text(sent), expected);
    }
}

/// The small film that follows the large one is only there to recover something,
/// or goes with an answer. Nothing is sent of it, nor of the large one.
#[test]
fn a_large_change_is_not_sent_as_it_was_when_nothing_follows_it() {
    let newest = "(SELECT moment_id FROM moments ORDER BY moment_order DESC LIMIT 1)";
    let recovery =
        format!("UPDATE moments SET metadata_origin='capture-recovery' WHERE moment_id={newest}");
    let answer = format!(
        "INSERT INTO replication_pending_conflict_bundles VALUES(1,'ws','asked',1,0,1); \
         INSERT INTO replication_pending_conflict_ops VALUES(1,1,'moment.append','{{}}',1); \
         INSERT INTO replication_pending_conflict_moments VALUES('ws',1,1,{newest})"
    );
    for sql in [recovery, answer] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        desk.save("film.mov", 1);
        desk.save("film.mov", 0);
        desk.sync();
        assert_eq!(relay.file_changes(), 1);
        desk.syncs = false;
        desk.roll_back("film.mov");
        let large = desk.text(&format!("SELECT {newest}"));
        desk.save("film.mov", 0);
        set(&mut desk, &sql);
        desk.send().unwrap();
        assert_eq!(desk.tracks("main", "film.mov"), Some(false));
        desk.engine
            .write_with(&NoFaults, |tx| {
                journal_moment_append_in_tx(tx, "ws", &large).unwrap();
                Ok::<_, DomainError>(())
            })
            .unwrap();
        desk.push();
        assert_eq!(relay.file_changes(), 1, "{sql}");
    }
}

/// Nobody needs a large edit that was undone while the home did not sync.
#[test]
fn a_film_that_was_large_for_a_while_is_not_sent_as_it_was() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.save("film.mov", 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    desk.syncs = false;
    desk.roll_back("film.mov");
    desk.save("film.mov", 0);
    desk.send().unwrap();
    assert_eq!(desk.tracks("main", "film.mov"), Some(false));
    desk.journal_all();
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_everywhere(&[&mut desk, &mut laptop], "film.mov 0");
    let log = format!("{:?}", relay.held().log);
    assert!(log.contains(film_sha(0)) && !log.contains(film_sha(1)));
}

/// A new file at the name of a deleted large one may grow as large. Until it
/// does it is an ordinary file, though none of its changes was ever large.
#[test]
fn a_small_film_at_the_name_of_a_large_one_is_sent_once() {
    // Taking back a delete is sent at once.
    let then: [(Act<'_>, usize); 2] = [
        (
            &|desk| {
                desk.rename("cut.mov", "spare.mov");
                desk.rename("spare.mov", "end.mov");
            },
            1,
        ),
        (
            &|desk| {
                desk.delete("cut.mov");
                desk.roll_back("cut.mov");
                desk.rename("cut.mov", "end.mov");
            },
            2,
        ),
    ];
    for (then, changes) in then {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        desk.syncs = false;
        desk.save("film.mov", 1);
        // The film keeps its id, so the next file at this name gets its own.
        desk.rename("film.mov", "cut.mov");
        desk.delete("cut.mov");
        desk.save("cut.mov", 0);
        assert_eq!(desk.tracks("main", "cut.mov"), Some(true));
        then(&mut desk);
        desk.journal_all();
        desk.journal_all();
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_everywhere(&[&mut desk, &mut laptop], "end.mov 0");
        assert_eq!(relay.file_changes(), changes);
    }
}

/// The draft deleted the film before the home synced. The film itself was sent
/// from the main version, but nobody was told that the draft had it.
#[test]
fn a_draft_does_not_delete_a_film_nobody_was_told_it_had() {
    let then: [Act<'_>; 4] = [
        &|desk| desk.delete_and("draft", "film.mov", ""),
        &|desk| {
            desk.rename_in("draft", "film.mov", "cut.mov");
            desk.delete_and("draft", "cut.mov", "");
        },
        &|_| (),
        &|desk| {
            desk.rename_in("draft", "film.mov", "cut.mov");
            desk.save_in("draft", "cut.mov", 2);
        },
    ];
    // Main's film, and the draft's where it still has one.
    let sent = [("", 1), ("", 1), ("film.mov 0", 2), ("cut.mov 2", 2)];
    for (then, (draft, changes)) in then.iter().zip(sent) {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        desk.syncs = false;
        desk.save("film.mov", 1);
        desk.save("film.mov", 0);
        desk.fork();
        then(&mut desk);
        desk.journal_all();
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_everywhere(&[&mut desk, &mut laptop], "film.mov 0");
        assert_eq!(relay.file_changes(), changes, "{draft}");
        for computer in [&desk, &laptop] {
            assert_eq!(computer.files_in("draft"), draft, "{}", computer.name);
        }
    }
}

/// The film a draft began with was replaced before anyone was sent it, so no
/// other computer has the change that made it.
#[test]
fn a_draft_can_begin_with_a_film_nobody_was_sent() {
    for draft_moves_on in [false, true] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
        let [desk, laptop] = &mut computers[..] else {
            unreachable!()
        };
        desk.save("film.mov", 2);
        desk.fork();
        desk.save("film.mov", 3);
        if draft_moves_on {
            desk.save_in("draft", "film.mov", 4);
        }
        settle(&relay, &mut [desk, laptop]);
        assert_everywhere(&[desk, laptop], "film.mov 3");
        let number = if draft_moves_on { 4 } else { 2 };
        assert_eq!(laptop.files_in("draft"), format!("film.mov {number}"));

        laptop.save_in("draft", "film.mov", number);
        laptop.save_in("draft", "film.mov", 5);
        settle(&relay, &mut [desk, laptop]);
        assert_everywhere(&[desk, laptop], "film.mov 3");
        for computer in [&*desk, &*laptop] {
            assert_eq!(computer.files_in("draft"), "film.mov 5");
        }
    }
}

/// The same, for a film that is an ordinary file by the time it is sent.
#[test]
fn a_draft_can_begin_with_a_small_film_nobody_was_sent() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.syncs = false;
    desk.save("film.mov", 1);
    desk.save("film.mov", 0);
    desk.syncs = true;
    desk.fork();
    desk.rename("film.mov", "cut.mov");
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_eq!(laptop.tracks("main", "cut.mov"), Some(false));
    laptop.save_in("draft", "film.mov", 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    for computer in [&desk, &laptop] {
        assert_eq!(computer.files(), "cut.mov 0");
        assert_eq!(computer.files_in("draft"), "film.mov 0");
        assert_eq!(computer.questions(), 0);
    }
}

/// Both computers know the film that a draft began with by the same change, so
/// what either does to it later is no question for the other.
#[test]
fn a_small_film_of_a_draft_can_change_on_either_computer() {
    let then: [Act<'_>; 4] = [
        &|computer| computer.rename_in("draft", "film.mov", "cut.mov"),
        &|computer| {
            computer.rename_in("draft", "film.mov", "cut.mov");
            computer.rename_in("draft", "cut.mov", "film.mov");
        },
        &|computer| computer.delete_and("draft", "film.mov", ""),
        &|computer| {
            computer.rename_in("draft", "film.mov", "note.txt");
            computer.write_in("draft", "note.txt", "one");
            computer.write_in("draft", "note.txt", "two");
        },
    ];
    for (index, then) in then.iter().enumerate() {
        for is_changed_elsewhere in [false, true] {
            for main_moves_on in [false, true] {
                let relay = Relay::default();
                let mut desk = Computer::new("desk", &relay);
                let mut laptop = Computer::new("laptop", &relay);
                desk.syncs = false;
                desk.save("film.mov", 1);
                desk.save("film.mov", 0);
                desk.syncs = true;
                desk.fork();
                if main_moves_on {
                    desk.rename("film.mov", "end.mov");
                }
                settle(&relay, &mut [&mut desk, &mut laptop]);
                let changed = if is_changed_elsewhere {
                    &mut laptop
                } else {
                    &mut desk
                };
                then(changed);
                changed.fork_from("draft", "later");
                let files = changed.files_in("draft");
                settle(&relay, &mut [&mut desk, &mut laptop]);
                for computer in [&desk, &laptop] {
                    let name = format!("{index} {} {}", computer.name, main_moves_on);
                    assert_eq!(computer.questions(), 0, "{name}");
                    assert_eq!(computer.files_in("draft"), files, "{name}");
                    assert_eq!(computer.files_in("later"), files, "{name}");
                }
            }
        }
    }
}

/// `note.txt` with the text "one" in a draft on two computers. It was a large
/// film first, and is one again in the main version if `is_large_again`.
fn with_a_note(is_large_again: bool) -> (Relay, Computer, Computer) {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.save("film.mov", 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    if is_large_again {
        laptop.fork();
        laptop.rename_in("draft", "film.mov", "note.txt");
        laptop.write_in("draft", "note.txt", "one");
        desk.roll_back("film.mov");
    } else {
        desk.rename("film.mov", "note.txt");
        desk.write_in("main", "note.txt", "one");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        desk.fork();
    }
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_eq!(
        desk.tracks("main", "film.mov") == Some(true),
        is_large_again
    );
    (relay, desk, laptop)
}

fn a_note(text: &str) -> String {
    format!("note.txt {}", hex_sha256(text.as_bytes()))
}

#[test]
fn text_that_once_was_a_large_film_still_syncs() {
    for is_large_again in [false, true] {
        let (relay, mut desk, mut laptop) = with_a_note(is_large_again);
        for text in ["two", "three"] {
            desk.write_in("draft", "note.txt", text);
            settle(&relay, &mut [&mut desk, &mut laptop]);
            assert_eq!(laptop.files_in("draft"), a_note(text));
            // While the file is large in another version, it keeps its name.
            if !is_large_again {
                laptop.rename_in("draft", "note.txt", "list.txt");
                laptop.rename_in("draft", "list.txt", "note.txt");
            }
            settle(&relay, &mut [&mut desk, &mut laptop]);
            assert_eq!(desk.files_in("draft"), a_note(text));
            assert_eq!(desk.questions() + laptop.questions(), 0);
        }
        assert_eq!(laptop.files(), desk.files());

        desk.fork_from("draft", "copy");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(laptop.files_in("copy"), a_note("three"));
        laptop.write_in("copy", "note.txt", "four");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(desk.files_in("copy"), a_note("four"));
        assert_eq!(desk.questions() + laptop.questions(), 0);
    }
}

/// Text follows its own rules where two computers change it at once.
#[test]
fn two_edits_of_text_that_once_was_a_large_film_settle() {
    let answers = [
        ResolveConflictKind::ApplyIncoming,
        ResolveConflictKind::KeepCurrent,
    ];
    for (is_large_again, answer) in [false, true]
        .into_iter()
        .flat_map(|again| answers.clone().map(|answer| (again, answer)))
    {
        let (relay, mut desk, mut laptop) = with_a_note(is_large_again);
        desk.write_in("draft", "note.txt", "desk");
        laptop.write_in("draft", "note.txt", "laptop");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(desk.questions(), 1);
        desk.choose(answer);
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(desk.questions() + laptop.questions(), 0);
        assert_eq!(laptop.files_in("draft"), desk.files_in("draft"));
        let changes = relay.file_changes();
        desk.sync();
        laptop.sync();
        assert_eq!(relay.file_changes(), changes);
        laptop.write_in("draft", "note.txt", "both");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(desk.files_in("draft"), a_note("both"));
        assert_eq!(desk.questions() + laptop.questions(), 0);
        assert_eq!(relay.file_changes(), changes + 1);
    }
}

/// The question closes though the file is sent as one that once was large.
#[test]
fn a_question_closes_when_a_film_that_once_was_large_is_deleted_here_too() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.save("film.mov", 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_eq!(desk.tracks("main", "film.mov"), Some(false));
    desk.syncs = false;
    desk.rename("film.mov", "cut.mov");
    laptop.delete("film.mov");
    laptop.push();
    desk.pull();
    assert_eq!(desk.questions(), 1);
    desk.syncs = true;
    desk.delete("cut.mov");
    assert_eq!(desk.questions(), 0);
    settle(&relay, &mut [&mut desk, &mut laptop]);
    assert_eq!(desk.questions() + laptop.questions(), 0);
    assert_eq!(desk.files() + &laptop.files(), "");
}

/// Two notes that want one name are asked about as any two notes are, also
/// where one of them once was a large film or is one in another version.
#[test]
fn a_question_about_text_that_once_was_a_large_film_is_an_ordinary_one() {
    let asked = |(relay, mut desk, mut laptop): (Relay, Computer, Computer)| {
        let mut seen = Vec::new();
        let mut look = |desk: &Computer, laptop: &Computer| {
            for computer in [desk, laptop] {
                let questions = computer.text(
                    "SELECT COALESCE(group_concat(q,'; ' ORDER BY q),'') FROM (SELECT \
                       status||' '||path||' '||current_exists||' '||current_path||' '|| \
                       COALESCE(current_blob_sha256,'')||' '||incoming_exists||' '|| \
                       incoming_path||' '||COALESCE(incoming_blob_sha256,'') AS q FROM conflicts)",
                );
                seen.push((questions, computer.files_in("draft")));
            }
        };
        laptop.syncs = false;
        laptop.write_in("draft", "note.txt", "laptop");
        laptop.syncs = true;
        desk.delete_and("draft", "note.txt", "");
        desk.write_in("draft", "note.txt", "desk");
        desk.sync();
        laptop.pull();
        assert_eq!(laptop.questions(), 2);
        look(&desk, &laptop);
        // Both sides change while the questions are open.
        desk.write_in("draft", "note.txt", "desk again");
        desk.sync();
        laptop.pull();
        look(&desk, &laptop);
        laptop.write_in("draft", "note.txt", "laptop again");
        laptop.sync();
        look(&desk, &laptop);
        settle(&relay, &mut [&mut desk, &mut laptop]);
        look(&desk, &laptop);
        seen
    };
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.write_in("main", "note.txt", "one");
    desk.fork();
    settle(&relay, &mut [&mut desk, &mut laptop]);
    let ordinary = asked((relay, desk, laptop));
    for is_large_again in [false, true] {
        assert_eq!(asked(with_a_note(is_large_again)), ordinary);
    }
}

/// Only a large film is sent as it is now. Of text, others get every edit.
#[test]
fn every_edit_of_text_that_once_was_a_large_film_is_sent() {
    for is_large_again in [false, true] {
        let (relay, mut desk, mut laptop) = with_a_note(is_large_again);
        desk.syncs = false;
        for text in ["two", "three", "four"] {
            desk.write_in("draft", "note.txt", text);
        }
        let edits = "SELECT group_concat(moment_id,',' ORDER BY moment_order) FROM (\
               SELECT * FROM moments WHERE version_id='draft' ORDER BY moment_order DESC LIMIT 3)";
        let made = desk.text(edits);
        desk.engine
            .write_with(&NoFaults, |tx| {
                for moment in made.split(',') {
                    journal_moment_append_in_tx(tx, "ws", moment).unwrap();
                }
                Ok::<_, DomainError>(())
            })
            .unwrap();
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(laptop.text(edits), made);
        assert_eq!(laptop.files_in("draft"), a_note("four"));
    }
}

/// What was only kept here to recover it is not sent. The edit after it then
/// follows the text that others have, and both stay text.
#[test]
fn text_that_once_was_a_large_film_follows_what_was_sent_of_it() {
    let (relay, mut desk, mut laptop) = with_a_note(false);
    for version in ["draft", "main"] {
        desk.syncs = false;
        desk.write_in(version, "note.txt", "kept");
        set(
            &mut desk,
            "UPDATE moments SET metadata_origin='capture-recovery' WHERE moment_id=\
               (SELECT moment_id FROM moments ORDER BY moment_order DESC LIMIT 1)",
        );
        desk.syncs = true;
        desk.write_in(version, "note.txt", "two");
        let sent = desk.text(
            "SELECT json_extract(payload_json,'$.beforeContentKind')||' '|| \
               json_extract(payload_json,'$.beforeBlobSha256')||' '|| \
               json_extract(payload_json,'$.payloadAfterContentKind') \
             FROM replication_log ORDER BY rowid DESC LIMIT 1",
        );
        assert_eq!(sent, format!("text {} text", hex_sha256(b"one")));
        settle(&relay, &mut [&mut desk, &mut laptop]);
        assert_eq!(laptop.files_in(version), a_note("two"));
        assert_eq!(desk.questions() + laptop.questions(), 0);
    }
}

/// An older dohc reads the log of a home until that names a large file. It
/// knows no file that comes later than its draft, only a draft's own changes.
#[test]
fn an_older_dohc_is_only_told_what_it_knows() {
    let then: [Act<'_>; 4] = [
        &|_| (),
        &|desk| desk.rename("film.mov", "cut.mov"),
        &|desk| desk.delete_and("draft", "film.mov", ""),
        // Nobody has it any more, so nobody needs to know of it.
        &|desk| {
            desk.delete("film.mov");
            desk.delete_and("draft", "film.mov", "");
        },
    ];
    for (index, then) in then.iter().enumerate() {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        desk.syncs = false;
        desk.save("film.mov", 1);
        desk.save("film.mov", 0);
        desk.syncs = true;
        desk.fork();
        then(&mut desk);
        settle(&relay, &mut [&mut desk]);
        let changes = [2, 2, 1, 0][index];
        assert_eq!(relay.file_changes(), changes, "{index}");
        let held = relay.held();
        let drafts = held
            .log
            .iter()
            .filter(|op| op.op_kind == "version.create" && op.payload["versionId"] == "draft");
        let rows: Vec<_> = drafts
            .map(|op| op.payload["forkSnapshots"].clone())
            .collect();
        assert_eq!(rows, [json!([])], "{index}");
    }
}

/// The draft moves on from the film it began with before anyone was sent that,
/// and another file takes the name.
#[test]
fn a_draft_can_move_on_from_a_film_nobody_was_sent() {
    for is_small in [false, true] {
        for is_deleted in [false, true] {
            let relay = Relay::default();
            let mut desk = Computer::new("desk", &relay);
            let mut laptop = Computer::new("laptop", &relay);
            desk.syncs = false;
            desk.save("film.mov", 1);
            if is_small {
                desk.save("film.mov", 0);
            }
            desk.syncs = true;
            desk.fork();
            let mut files = "film.mov 0".to_owned();
            if is_deleted {
                desk.delete_and("draft", "film.mov", "");
            } else {
                desk.rename_in("draft", "film.mov", "cut.mov");
                files = format!("cut.mov {}, {files}", u8::from(!is_small));
            }
            desk.save_in("draft", "film.mov", 0);
            settle(&relay, &mut [&mut desk, &mut laptop]);
            for computer in [&desk, &laptop] {
                assert_eq!(computer.files_in("draft"), files, "{}", computer.name);
                assert_eq!(computer.questions(), 0, "{}", computer.name);
            }
        }
    }
}

/// The film is small by the time it is sent, after its draft. The laptop uses
/// that draft, and has or had something at the film's name.
#[test]
fn a_small_film_that_comes_after_its_draft_is_new_there() {
    for name_is_taken in [false, true] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        desk.syncs = false;
        desk.save("film.mov", 1);
        desk.save("film.mov", 0);
        desk.syncs = true;
        desk.fork();
        desk.push();
        laptop.pull();
        assert_eq!(laptop.files_in("draft"), "");
        set(
            &mut laptop,
            "INSERT OR REPLACE INTO active_versions VALUES ('ws','draft')",
        );
        if name_is_taken {
            laptop.save_in("draft", "film.mov", 2);
        }
        desk.send().unwrap();
        desk.push();
        laptop.pull();
        let to_disk = laptop.text(
            "SELECT group_concat(payload_hash) FROM engine_requests \
             WHERE kind='sync-materialization' AND payload_hash LIKE '%\"draft\"%'",
        );
        assert!(to_disk.contains("film.mov"), "{to_disk}");
        settle(&relay, &mut [&mut desk, &mut laptop]);
        let kept = if name_is_taken {
            "film (this computer).mov 2, "
        } else {
            ""
        };
        for computer in [&desk, &laptop] {
            assert_eq!(computer.files_in("draft"), format!("{kept}film.mov 0"));
            assert_eq!(computer.questions(), 0);
        }
    }
}

/// A backup from before the change was sent does not know that it was.
#[test]
fn a_restored_backup_takes_back_the_changes_it_made() {
    for is_delete in [false, true] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
        let [desk, laptop] = &mut computers[..] else {
            unreachable!()
        };
        desk.save("film.mov", 2);
        desk.rename("film.mov", "cut.mov");
        if is_delete {
            desk.delete("cut.mov");
        }
        settle(&relay, &mut [desk, laptop]);
        // What the backup restores has none of the log after the first film.
        set(
            desk,
            "DELETE FROM replication_log WHERE op_kind='moment.append' AND rowid<>\
               (SELECT MIN(rowid) FROM replication_log WHERE op_kind='moment.append')",
        );
        let mut again = relay.held().log.last().unwrap().clone();
        again.origin_id = "desk-before".into();
        again.origin_seq = 0;
        crate::apply_replication_envelope(
            &mut desk.engine,
            &mut Default::default(),
            &again,
            &NoFaults,
            &NoLiveLeases,
        )
        .unwrap();
        assert_eq!(desk.files(), if is_delete { "" } else { "cut.mov 2" });
    }
}

/// Run `sql` on this computer alone.
fn set(computer: &mut Computer, sql: &str) {
    computer
        .engine
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(sql).map_err(StorageError::persist_public)
        })
        .unwrap();
}

#[test]
fn a_home_that_does_not_sync_or_only_hosts_sends_nothing() {
    let relay = Relay::default();
    for table in ["sync_relay_cursors", "hosted_replicas"] {
        let mut desk = Computer::new("desk", &relay);
        desk.save("film.mov", 1);
        if table == "hosted_replicas" {
            set(
                &mut desk,
                "INSERT INTO hosted_replicas(workspace_id,created_at_ms) VALUES('ws',1)",
            );
        } else {
            set(
                &mut desk,
                "DELETE FROM sync_relay_cursors; DELETE FROM sync_relay_push_state",
            );
        }
        assert!(!desk.send().unwrap().has_changes, "{table}");
        assert!(relay.uploads().is_empty(), "{table}");
    }
}

/// Only what a person did here goes to other computers.
#[test]
fn a_film_that_is_missing_or_kept_aside_here_is_left_alone_elsewhere() {
    let newest = "(SELECT moment_id FROM moments ORDER BY moment_order DESC LIMIT 1)";
    let (relay, mut computers) = with_a_film(&["desk"]);
    let desk = &mut computers[0];
    let before = relay.held().log.len();

    // Kept aside to recover something else.
    desk.save("film.mov", 2);
    set(
        desk,
        &format!("UPDATE moments SET metadata_origin='capture-recovery' WHERE moment_id={newest}"),
    );
    assert!(!desk.send().unwrap().has_changes);
    set(
        desk,
        &format!("UPDATE moments SET metadata_origin='capture' WHERE moment_id={newest}"),
    );
    desk.sync();
    assert_eq!(relay.held().log.len(), before + 1);

    // A delete that can still fail.
    let job = "INSERT INTO materialization_jobs(job_id,target_path,content_sha256,preimage_present, \
           target_generation,created_at_ms,operation,workspace_id) \
         VALUES('restore-delete-mat_{newest}','film.mov', \
           (SELECT MIN(sha256) FROM binary_blobs),1,1,1,'delete','ws')";
    desk.delete_and("main", "film.mov", job);
    assert!(!desk.send().unwrap().has_changes);
    set(desk, "DELETE FROM materialization_jobs");
    desk.sync();
    assert_eq!(relay.held().log.len(), before + 2);

    // Gone, though nobody deleted it.
    desk.save("film.mov", 3);
    desk.sync();
    set(desk, "DELETE FROM path_aliases; DELETE FROM snapshots");
    assert!(!desk.send().unwrap().has_changes);
    assert_eq!(relay.held().log.len(), before + 3);
}

/// The draft's film is gone here, though nobody deleted it. Others can still
/// merge the draft, and don't get a film it doesn't have.
#[test]
fn a_draft_is_not_given_a_film_it_lost_before_that_was_sent() {
    for is_replaced in [false, true] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
        let [desk, laptop] = &mut computers[..] else {
            unreachable!()
        };
        desk.save("film.mov", 2);
        desk.fork();
        if is_replaced {
            desk.save("film.mov", 3);
        }
        set(
            desk,
            "DELETE FROM path_aliases WHERE version_id='draft'; \
             DELETE FROM snapshots WHERE version_id='draft'",
        );
        settle(&relay, &mut [desk, laptop]);
        let number = if is_replaced { 3 } else { 2 };
        assert_everywhere(&[desk, laptop], &format!("film.mov {number}"));
        assert_eq!(laptop.files_in("draft"), "");
        assert_eq!(
            laptop.text(&format!(
                "SELECT group_concat(path) FROM fork_base_snapshots \
                 WHERE version_id='draft' AND binary_sha256='{}'",
                film_sha(2)
            )),
            "film.mov"
        );
    }
}

/// The film changes on two computers at once, and one or both people answer.
fn an_edit_on_each_side(first: Act<'_>, second: Act<'_>) {
    use ResolveConflictKind::{ApplyIncoming, KeepCurrent};
    let answers = [KeepCurrent, ApplyIncoming];
    let mut third_syncs_first = false;
    for answer in &answers {
        for other_answer in answers.iter().map(Some).chain([None]) {
            third_syncs_first = !third_syncs_first;
            let (relay, mut computers) = with_a_film(&["desk", "laptop", "studio"]);
            let [desk, laptop, studio] = &mut computers[..] else {
                unreachable!()
            };
            first(desk);
            second(laptop);
            desk.send().unwrap();
            desk.push();
            if third_syncs_first {
                studio.sync();
            }
            laptop.sync();
            desk.sync();
            studio.sync();
            for computer in [&*desk, &*laptop, &*studio] {
                assert_eq!(computer.questions(), 1, "{}", computer.name);
            }

            desk.choose(answer.clone());
            let mut chosen = desk.files();
            if let Some(other_answer) = other_answer {
                laptop.choose(other_answer.clone());
                let other = laptop.files();
                settle(&relay, &mut [desk, laptop, studio]);
                if other != chosen {
                    // Two people chose differently, so everyone is asked again.
                    assert!(desk.questions() + laptop.questions() > 0);
                    let asked = if desk.questions() > 0 {
                        &mut *desk
                    } else {
                        &mut *laptop
                    };
                    asked.choose(KeepCurrent);
                    chosen = asked.files();
                }
            }
            settle(&relay, &mut [desk, laptop, studio]);
            assert_everywhere(&[desk, laptop, studio], &chosen);
        }
    }
}

#[test]
fn two_edits_settle_on_every_computer() {
    an_edit_on_each_side(&|desk| desk.save("film.mov", 2), &|laptop| {
        laptop.save("film.mov", 3);
    });
}

#[test]
fn an_edit_and_a_move_with_an_edit_settle_on_every_computer() {
    an_edit_on_each_side(&|desk| desk.save("film.mov", 2), &|laptop| {
        laptop.save("film.mov", 3);
        laptop.rename("film.mov", "cut.mov");
    });
}

#[test]
fn an_edit_and_a_delete_settle_on_every_computer() {
    an_edit_on_each_side(&|desk| desk.save("film.mov", 2), &|laptop| {
        laptop.delete("film.mov");
    });
}

#[test]
fn a_film_with_an_open_question_is_not_sent_until_someone_answers() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.save("film.mov", 2);
    laptop.save("film.mov", 3);
    settle(&relay, &mut [desk]);
    laptop.sync();
    desk.sync();
    assert_eq!((desk.questions(), laptop.questions()), (1, 1));

    let before = relay.held().log.len();
    desk.save("film.mov", 4);
    desk.rename("film.mov", "cut.mov");
    desk.sync();
    assert_eq!(relay.held().log.len(), before);

    laptop.choose(ResolveConflictKind::KeepCurrent);
    settle(&relay, &mut [laptop, desk]);
    // The person at the desk went on meanwhile, so they still choose.
    assert!(desk.questions() > 0);
    assert_eq!(desk.files(), "cut.mov 4");
}

/// The film that is asked about leaves its name before anyone answers.
#[test]
fn a_question_about_a_name_can_be_answered_once_the_name_is_free() {
    use ResolveConflictKind::{ApplyIncoming, KeepCurrent};
    // Two computers that add `cut.mov` add the same file. The film that is
    // renamed to it is another one.
    for (is_same_file, move_to, answer, then) in [
        (false, None, ApplyIncoming, "cut.mov 1"),
        (false, None, KeepCurrent, "film.mov 1"),
        (
            false,
            Some("end.mov"),
            ApplyIncoming,
            "cut.mov 1, end.mov 3",
        ),
        (false, Some("end.mov"), KeepCurrent, "end.mov 3, film.mov 1"),
        (true, None, ApplyIncoming, "cut.mov 2, film.mov 1"),
        (true, None, KeepCurrent, "film.mov 1"),
        (
            true,
            Some("end.mov"),
            ApplyIncoming,
            "cut.mov 2, film.mov 1",
        ),
        (true, Some("end.mov"), KeepCurrent, "end.mov 3, film.mov 1"),
    ] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
        let [desk, laptop] = &mut computers[..] else {
            unreachable!()
        };
        laptop.save("cut.mov", 3);
        if is_same_file {
            desk.save("cut.mov", 2);
        } else {
            // A name is only asked about once others can have its file.
            laptop.send().unwrap();
            laptop.push();
            desk.rename("film.mov", "cut.mov");
        }
        desk.send().unwrap();
        desk.push();
        laptop.pull();
        assert!(laptop.questions() > 0);
        match move_to {
            Some(name) => laptop.rename("cut.mov", name),
            None => laptop.delete("cut.mov"),
        }
        while laptop.questions() > 0 {
            laptop.choose(answer.clone());
        }
        assert_eq!(laptop.files(), then);
        settle(&relay, &mut [desk, laptop]);
        // The desk can still have its own question about that name.
        while desk.questions() > 0 {
            desk.choose(KeepCurrent);
            settle(&relay, &mut [desk, laptop]);
        }
        assert_eq!(laptop.files(), desk.files());
        assert_eq!(laptop.questions(), 0);
    }
}

/// The film here changed after the question, while the home did not sync, and
/// the answer comes before that change is sent.
#[test]
fn an_answer_does_not_replace_a_film_changed_here_since() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.save("film.mov", 2);
    laptop.save("film.mov", 3);
    desk.sync();
    laptop.sync();
    desk.sync();
    assert_eq!((desk.questions(), laptop.questions()), (1, 1));
    laptop.choose(ResolveConflictKind::KeepCurrent);
    laptop.sync();

    desk.syncs = false;
    desk.save("film.mov", 4);
    desk.syncs = true;
    desk.pull();
    assert_eq!((desk.files().as_str(), desk.questions()), ("film.mov 4", 1));
    desk.choose(ResolveConflictKind::KeepCurrent);
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 4");
}

/// The question shows the film as it is by the time someone answers.
#[test]
fn a_question_can_be_answered_after_a_change_while_the_home_did_not_sync() {
    for resolution in [
        ResolveConflictKind::KeepCurrent,
        ResolveConflictKind::ApplyIncoming,
    ] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
        let [desk, laptop] = &mut computers[..] else {
            unreachable!()
        };
        desk.save("film.mov", 2);
        laptop.save("film.mov", 3);
        laptop.sync();
        desk.sync();
        assert_eq!(desk.questions(), 1);
        desk.syncs = false;
        desk.save("film.mov", 4);
        desk.syncs = true;
        desk.sync();
        let kept = match resolution {
            ResolveConflictKind::KeepCurrent => "film.mov 4",
            _ => "film.mov 3",
        };
        desk.choose(resolution);
        assert_eq!((desk.files().as_str(), desk.questions()), (kept, 0));
        settle(&relay, &mut [desk, laptop]);
        assert_everywhere(&[desk, laptop], kept);
    }
}

/// Someone who still looks at the question from before can't answer this one.
#[test]
fn a_question_that_shows_another_film_is_another_question() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.save("film.mov", 2);
    laptop.save("film.mov", 3);
    laptop.sync();
    desk.sync();
    let mut seen = vec![desk.asked()];
    desk.sync();
    assert_eq!(desk.asked(), seen[0]);
    for number in [4, 2] {
        desk.save("film.mov", number);
        let now = desk.asked();
        assert!(!seen.contains(&now));
        seen.push(now);
    }
    desk.choose(ResolveConflictKind::KeepCurrent);
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 2");
}

/// The other computer goes on while someone here looks at the question.
#[test]
fn a_question_that_shows_another_incoming_film_is_another_question() {
    use ResolveConflictKind::{ApplyIncoming, KeepCurrent};
    let then: [(Act<'_>, &str); 3] = [
        (&|laptop| laptop.save("film.mov", 4), "film.mov 4"),
        (&|laptop| laptop.rename("film.mov", "cut.mov"), "cut.mov 3"),
        (&|laptop| laptop.delete("film.mov"), ""),
    ];
    for ((then, theirs), syncs) in then.iter().flat_map(|then| [(then, true), (then, false)]) {
        for answer in [ApplyIncoming, KeepCurrent] {
            let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
            let [desk, laptop] = &mut computers[..] else {
                unreachable!()
            };
            desk.save("film.mov", 2);
            laptop.save("film.mov", 3);
            laptop.sync();
            desk.sync();
            let seen = desk.asked();
            then(laptop);
            laptop.sync();
            // Another film here at the same moment changes nothing about that.
            desk.syncs = syncs;
            if !syncs {
                desk.save("film.mov", 5);
            }
            desk.syncs = true;
            desk.pull();
            assert_ne!(desk.asked(), seen);
            let before = desk.files();
            desk.try_answer(seen, answer.clone()).unwrap_err();
            assert_eq!((desk.files(), desk.questions()), (before.clone(), 1));
            desk.choose(answer.clone());
            settle(&relay, &mut [&mut *desk, &mut *laptop]);
            let kept = match answer {
                KeepCurrent => &before,
                _ => *theirs,
            };
            assert_everywhere(&[desk, laptop], kept);
        }
    }
}

/// A note that is asked about can have become a large file. What was kept for
/// the question then stays with it.
#[test]
fn what_was_kept_for_a_question_follows_it() {
    let (_relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.save("film.mov", 2);
    laptop.save("film.mov", 3);
    laptop.sync();
    desk.sync();
    let kept = "SELECT open_conflict_id||' '||(SELECT group_concat(request_id||' '||payload_hash) \
         FROM engine_requests WHERE kind='sync-ydoc-conflict-side') FROM ydoc_inactive_lineages";
    let keeps = |id: &str| format!("{id} sync-ydoc-conflict-side:{id} {id}");
    let asked = desk.asked();
    desk.engine
        .write_with(&NoFaults, |tx| {
            for bytes in [&b"parent"[..], b"successor"] {
                dohc_engine_storage::put_binary_blob(tx, bytes)?;
            }
            let (parent, successor) = (hex_sha256(b"parent"), hex_sha256(b"successor"));
            tx.execute(
                "INSERT INTO ydoc_inactive_lineages (workspace_id,version_id,object_id, \
                   lineage_claim_id,parent_claim_id,disposition,content_kind,epoch_tag, \
                   full_state_blob_sha256,state_vector_blob_sha256,open_conflict_id, \
                   recorded_at_ms,updated_at_ms) \
                 SELECT 'ws','main',current_object_id,?1,?2,'conflicting-successor','plaintext', \
                   ?1,?1,?1,conflict_id,1,1 FROM conflicts WHERE conflict_id=?3",
                [&successor, &parent, &asked],
            )
            .map_err(StorageError::persist_public)?;
            crate::ydoc_apply::record_ydoc_current_side_in_tx(tx, &asked, 0, 1).unwrap();
            Ok::<_, StorageError>(())
        })
        .unwrap();
    assert_eq!(desk.text(kept), keeps(&asked));
    desk.save("film.mov", 4);
    let here = desk.asked();
    assert_ne!(here, asked);
    assert_eq!(desk.text(kept), keeps(&here));
    laptop.save("film.mov", 5);
    laptop.sync();
    desk.pull();
    let there = desk.asked();
    assert_ne!(there, here);
    assert_eq!(desk.text(kept), keeps(&there));
}

/// Nothing is left to ask about a name that the other film gave up.
#[test]
fn a_question_about_a_name_closes_when_the_new_film_is_deleted() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    laptop.save("cut.mov", 3);
    laptop.send().unwrap();
    laptop.push();
    desk.save("film.mov", 1);
    desk.rename("film.mov", "cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert_eq!(laptop.questions(), 1);
    desk.delete("cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert_everywhere(&[&mut laptop], "cut.mov 3");
}

/// A small film nobody else has holds up no large one here once it is gone.
#[test]
fn a_question_about_a_name_closes_when_the_new_small_film_is_deleted() {
    for is_gone_here in [false, true] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        laptop.save("film.mov", 3);
        laptop.send().unwrap();
        laptop.push();
        desk.save("film.mov", 0);
        desk.push();
        laptop.pull();
        assert_eq!(laptop.questions(), 1);
        if is_gone_here {
            laptop.delete("film.mov");
        }
        desk.delete("film.mov");
        desk.push();
        laptop.pull();
        let files = if is_gone_here { "" } else { "film.mov 3" };
        assert_everywhere(&[&mut laptop], files);
        settle(&relay, &mut [&mut laptop, &mut desk]);
        assert_everywhere(&[&mut desk, &mut laptop], files);
    }
}

/// The new film can have the name once the one here is gone.
#[test]
fn a_new_small_film_can_take_its_name_once_that_is_free() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    laptop.save("film.mov", 3);
    laptop.send().unwrap();
    laptop.push();
    desk.save("film.mov", 0);
    desk.push();
    laptop.pull();
    assert_eq!(laptop.questions(), 1);
    laptop.delete("film.mov");
    laptop.choose(ResolveConflictKind::ApplyIncoming);
    settle(&relay, &mut [&mut laptop, &mut desk]);
    assert_everywhere(&[&mut desk, &mut laptop], "film.mov 0");
}

/// The file that had the name can be gone as well by then.
#[test]
fn a_question_about_a_name_closes_when_both_films_are_deleted() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    laptop.save("cut.mov", 3);
    laptop.send().unwrap();
    laptop.push();
    desk.save("film.mov", 1);
    desk.rename("film.mov", "cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    laptop.delete("cut.mov");
    assert_eq!(laptop.questions(), 1);
    desk.delete("cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert_everywhere(&[&mut laptop], "");
}

/// The file that has the name is an ordinary one, deleted on a third computer.
#[test]
fn a_question_about_a_name_follows_an_ordinary_file() {
    let relay = Relay::default();
    let [mut desk, mut laptop, mut studio] =
        ["desk", "laptop", "studio"].map(|name| Computer::new(name, &relay));
    laptop.save("cut.mov", 0);
    settle(&relay, &mut [&mut laptop, &mut studio]);
    desk.save("film.mov", 1);
    desk.rename("film.mov", "cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert_eq!(laptop.questions(), 1);
    studio.delete("cut.mov");
    studio.push();
    laptop.pull();
    laptop.choose(ResolveConflictKind::ApplyIncoming);
    assert_eq!(laptop.files(), "cut.mov 1");
}

/// An answer goes with the next push, without a pass over all large files.
#[test]
fn an_answer_is_ready_to_push() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.save("film.mov", 2);
    laptop.save("film.mov", 3);
    desk.sync();
    laptop.sync();
    laptop.choose(ResolveConflictKind::KeepCurrent);
    laptop.push();
    desk.pull();
    laptop.pull();
    assert_everywhere(&[desk, laptop], "film.mov 3");
    assert!(relay.held().log.last().unwrap().payload["answersMomentId"].is_string());
}

/// The other film is here too, under its own name. The question about the name
/// shows the film that has it.
#[test]
fn a_question_about_a_name_shows_the_film_that_has_it() {
    let (_relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    laptop.save("cut.mov", 3);
    laptop.send().unwrap();
    laptop.push();
    desk.rename("film.mov", "cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    laptop.save("cut.mov", 4);
    laptop.sync();
    assert_eq!(
        laptop.text(
            "SELECT group_concat(current_path,', ' ORDER BY current_path) \
             FROM conflicts WHERE status='open'"
        ),
        "cut.mov, film.mov"
    );
}

/// The film that has the name is deleted on a third computer.
#[test]
fn a_question_about_a_name_follows_a_delete_from_elsewhere() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop", "studio"]);
    let [desk, laptop, studio] = &mut computers[..] else {
        unreachable!()
    };
    laptop.save("cut.mov", 3);
    settle(&relay, &mut [laptop, studio]);
    desk.rename("film.mov", "cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert!(laptop.questions() > 0);

    studio.delete("cut.mov");
    studio.send().unwrap();
    studio.push();
    laptop.pull();
    while laptop.questions() > 0 {
        laptop.choose(ResolveConflictKind::ApplyIncoming);
    }
    assert_eq!(laptop.files(), "cut.mov 1");
}

/// A film that never got its name here gets it once the other one is gone.
#[test]
fn a_new_film_can_take_its_name_once_that_is_free() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    laptop.save("cut.mov", 3);
    laptop.send().unwrap();
    laptop.push();
    desk.save("film.mov", 1);
    desk.rename("film.mov", "cut.mov");
    desk.send().unwrap();
    desk.push();
    laptop.pull();
    assert_eq!(laptop.questions(), 1);
    laptop.delete("cut.mov");
    laptop.choose(ResolveConflictKind::ApplyIncoming);
    assert_eq!(laptop.files(), "cut.mov 1");
}

/// A new film has the name of the one that was deleted elsewhere.
#[test]
fn a_question_about_a_deleted_film_stays_with_that_film() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    laptop.save("film.mov", 2);
    desk.delete("film.mov");
    desk.sync();
    laptop.pull();
    assert_eq!(laptop.questions(), 1);
    // The question is not told of each change.
    laptop.syncs = false;
    laptop.rename("film.mov", "cut.mov");
    laptop.save("film.mov", 3);
    laptop.syncs = true;
    laptop.sync();
    laptop.choose(ResolveConflictKind::ApplyIncoming);
    assert_eq!(laptop.files(), "film.mov 3");
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 3");
}

/// The film deleted elsewhere has another name here, and a new one has its old.
#[test]
fn a_delete_can_be_accepted_after_the_film_was_renamed_here() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    laptop.rename("film.mov", "cut.mov");
    laptop.save("film.mov", 2);
    desk.delete("film.mov");
    desk.sync();
    laptop.pull();
    laptop.choose(ResolveConflictKind::ApplyIncoming);
    assert_eq!(laptop.files(), "film.mov 2");
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 2");
}

/// Deleting the film here as well answers the question, whatever has its name.
#[test]
fn a_film_deleted_on_both_computers_is_not_asked_about() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    laptop.save("film.mov", 2);
    desk.delete("film.mov");
    desk.sync();
    laptop.pull();
    assert_eq!(laptop.questions(), 1);
    laptop.rename("film.mov", "cut.mov");
    laptop.save("film.mov", 3);
    laptop.rename("film.mov", "end.mov");
    laptop.delete("cut.mov");
    assert_eq!(laptop.questions(), 0);
    laptop.rename("end.mov", "film.mov");
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 3");
}

/// One computer deletes the film while another renames it.
#[test]
fn a_film_renamed_after_it_was_deleted_here_can_come_back() {
    use ResolveConflictKind::{ApplyIncoming, KeepCurrent};
    for (answer, then) in [(ApplyIncoming, "cut.mov 1"), (KeepCurrent, "")] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
        let [desk, laptop] = &mut computers[..] else {
            unreachable!()
        };
        desk.rename("film.mov", "cut.mov");
        laptop.delete("film.mov");
        desk.sync();
        laptop.pull();
        laptop.choose(answer);
        settle(&relay, &mut [desk, laptop]);
        assert_everywhere(&[desk, laptop], then);
    }
}

#[test]
fn a_film_deleted_and_added_again_is_there_again() {
    let (relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.delete("film.mov");
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "");
    desk.save("film.mov", 2);
    settle(&relay, &mut [desk, laptop]);
    assert_everywhere(&[desk, laptop], "film.mov 2");
}

#[test]
fn a_version_begins_with_the_same_film_on_every_computer() {
    for sent_first in [false, true] {
        let relay = Relay::default();
        let mut desk = Computer::new("desk", &relay);
        let mut laptop = Computer::new("laptop", &relay);
        desk.save("film.mov", 1);
        if sent_first {
            settle(&relay, &mut [&mut desk, &mut laptop]);
        }
        desk.fork();
        // The version itself doesn't wait for the film.
        desk.push();
        laptop.pull();
        assert_eq!(
            laptop.files_in("draft"),
            if sent_first { "film.mov 1" } else { "" }
        );
        desk.save("film.mov", 2);
        desk.save_in("draft", "film.mov", 3);
        settle(&relay, &mut [&mut desk, &mut laptop]);
        for computer in [&desk, &laptop] {
            assert_eq!(computer.files(), "film.mov 2");
            assert_eq!(computer.files_in("draft"), "film.mov 3");
            assert_eq!(computer.questions(), 0);
            let base = computer
                .text("SELECT binary_sha256 FROM fork_base_snapshots WHERE version_id='draft'");
            assert_eq!(base, film_sha(1), "{}", computer.name);
        }
        // Content that comes after the draft moved on is only there for merging.
        let is_base_only = relay.held().log.iter().any(|op| {
            op.op_kind == "version.create"
                && op.payload["forkSnapshots"][0]["forkBaseOnly"] == json!(true)
        });
        assert_eq!(is_base_only, !sent_first);
    }
}

/// The film is what others have, though its last change here was not sent.
#[test]
fn a_version_begins_at_once_with_a_film_others_have() {
    let (_relay, mut computers) = with_a_film(&["desk", "laptop"]);
    let [desk, laptop] = &mut computers[..] else {
        unreachable!()
    };
    desk.save("film.mov", 2);
    desk.save("film.mov", 1);
    desk.fork();
    desk.push();
    laptop.pull();
    assert_eq!(laptop.files_in("draft"), "film.mov 1");
}

#[test]
fn a_film_damaged_here_is_not_sent_and_holds_up_no_other() {
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    desk.save("a.mov", 1);
    desk.save("b.mov", 2);
    let last = hex_sha256(&film(1)[10 * FILE_PART_BYTES..]);
    desk.engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE file_parts SET bytes=zeroblob(1048576) WHERE sha256=?1",
                [last],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    let sent = desk.send().unwrap();
    let [refusal] = &sent.refused[..] else {
        panic!("{sent:?}");
    };
    assert_eq!(refusal.sha256, film_sha(1));
    assert_eq!(refusal.error, RelayError::BlobInvalid);
    assert_eq!(relay.held().files.keys().collect::<Vec<_>>(), [film_sha(2)]);
}

/// The computer that deletes a film has a clock behind the one that added it,
/// and the third computer gets both changes at once.
#[test]
fn a_film_deleted_by_a_slow_clock_stays_deleted() {
    for number in [0, 2] {
        let (relay, mut computers) = with_a_film(&["desk", "laptop", "studio"]);
        let [desk, laptop, studio] = &mut computers[..] else {
            unreachable!()
        };
        // These have the films in one row, from an app. One gets all changes at
        // once, the other has the first film by then.
        let [mut attic, mut cellar] =
            ["attic", "cellar"].map(|name| Computer::new(name, &Relay::default()));
        for late in [&mut attic, &mut cellar] {
            for number in [1, 2] {
                late.keep_whole(number);
            }
            late.relay = RelaySyncClient::new(relay.clone());
        }
        cellar.pull();
        desk.next += 1_000;
        desk.save("cut.mov", number);
        desk.sync();
        laptop.sync();
        assert_eq!(laptop.files(), format!("cut.mov {number}, film.mov 1"));
        laptop.delete("cut.mov");
        laptop.sync();
        settle(&relay, &mut [&mut *studio, &mut *desk, &mut *laptop]);
        assert_everywhere(&[desk, laptop, studio], "film.mov 1");
        for late in [&mut attic, &mut cellar] {
            late.pull();
            assert!(!late.has_parts());
        }
        assert_everywhere(&[&mut attic, &mut cellar], "film.mov 1");
    }
}

/// What happened with a seed, shown when it fails.
struct Story(u64, Vec<String>);

impl Drop for Story {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("seed {}: {:#?}", self.0, self.1);
        }
    }
}

/// People on three computers do whatever they like, in any order. Once every
/// question is answered, everyone has the same files.
#[test]
fn any_changes_end_with_the_same_files_everywhere() {
    let seeds = std::env::var("LARGE_FILE_SEEDS").unwrap_or_else(|_| "0..4".into());
    let (from, to) = seeds.split_once("..").unwrap();
    let next = std::sync::atomic::AtomicU64::new(from.parse().unwrap());
    let to = to.parse::<u64>().unwrap();
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                loop {
                    let seed = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if seed >= to {
                        break;
                    }
                    any_changes_end_with_the_same_files(seed);
                }
            });
        }
    });
}

fn any_changes_end_with_the_same_files(seed: u64) {
    use ResolveConflictKind::{ApplyIncoming, KeepCurrent};
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xD1B5_4A32_D192_ED03;
    let mut pick = |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state >> 33) as usize % below
    };
    let (relay, mut computers) = with_a_film(&["desk", "laptop", "studio"]);
    let mut story = Story(seed, Vec::new());
    let mut has_draft = false;
    for _ in 0..20 {
        let computer = &mut computers[pick(3)];
        let files = computer.files();
        let paths: Vec<_> = files
            .split(", ")
            .filter_map(|file| file.rsplit_once(' '))
            .map(|(path, _)| path.to_owned())
            .collect();
        let free = ["film.mov", "cut.mov", "end.mov"]
            .into_iter()
            .find(|name| !paths.iter().any(|path| path == name));
        let path = (!paths.is_empty()).then(|| paths[pick(paths.len())].clone());
        let number = pick(usize::from(FILMS)) as u8;
        let step = match (pick(17), path, free) {
            (0..=3, Some(path), _) => {
                let number = computer.can_be("main", &path, number);
                computer.save(&path, number);
                format!("saves {path} {number}")
            }
            (4, _, Some(path)) => {
                let number = number.max(1);
                computer.save(path, number);
                format!("adds {path} {number}")
            }
            (5, Some(path), Some(to)) => {
                computer.rename(&path, to);
                format!("moves {path} to {to}")
            }
            (6, Some(path), _) => {
                computer.delete(&path);
                format!("deletes {path}")
            }
            (7, _, _) if computer.questions() > 0 => {
                let answer = [KeepCurrent, ApplyIncoming][pick(2)].clone();
                let step = format!("answers {answer:?}");
                computer.choose_what_fits(answer);
                step
            }
            (8, _, _) if computer.name == "desk" && !has_draft => {
                has_draft = true;
                computer.fork();
                "starts a draft".to_owned()
            }
            (9 | 10, _, _) if !computer.files_in("draft").is_empty() => {
                let files = computer.files_in("draft");
                let (path, _) = files.split(", ").next().unwrap().split_once(' ').unwrap();
                let number = computer.can_be("draft", path, number);
                computer.save_in("draft", path, number);
                format!("saves {path} {number} in the draft")
            }
            (11 | 12, _, _) => {
                computer.send().unwrap();
                computer.push();
                "sends".to_owned()
            }
            (13, _, _) => {
                computer.pull();
                "receives".to_owned()
            }
            _ => {
                computer.sync();
                "syncs".to_owned()
            }
        };
        story
            .1
            .push(format!("{} {step}: {}", computer.name, computer.files()));
    }
    let mut rounds = 0;
    loop {
        settle(&relay, &mut computers.iter_mut().collect::<Vec<_>>());
        for computer in &computers {
            story.1.push(format!(
                "= {}: {} ({} questions)",
                computer.name,
                computer.files(),
                computer.questions()
            ));
        }
        let Some(asked) = computers.iter_mut().find(|one| one.questions() > 0) else {
            break;
        };
        let answer = [KeepCurrent, ApplyIncoming][pick(2)].clone();
        let step = format!("{answer:?}");
        asked.choose_what_fits(answer);
        story
            .1
            .push(format!("{} answers {step}: {}", asked.name, asked.files()));
        rounds += 1;
        assert!(rounds < 40, "never settles");
    }
    let files: Vec<_> = computers
        .iter()
        .map(|one| (one.files(), one.files_in("draft")))
        .collect();
    assert!(files.iter().all(|one| *one == files[0]), "{files:?}");
}

#[test]
fn a_large_file_card_is_announced_only_by_the_sender() {
    use dohc_engine_domain::work_references::{
        WorkTargetInput, make_work_reference, pending_work_references,
    };
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    desk.save("film.mov", 1);
    desk.write_in("main", "note.md", "Caption");
    desk.push();
    assert!(relay.held().announced.is_empty());
    let mut link = |path: &str| {
        make_work_reference(
            &mut desk.engine,
            "ws",
            &WorkTargetInput::File {
                version_id: None,
                path: Some(path.to_owned()),
                object_id: None,
            },
            3_000,
            &NoFaults,
        )
        .unwrap()
        .reference
    };
    let ordinary = link("note.md");
    let film = link("film.mov");
    desk.send().unwrap();
    assert_eq!(relay.held().announced, [film]);
    let pending = pending_work_references(&desk.engine, "ws").unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].reference, ordinary);
    desk.push();
    assert!(
        pending_work_references(&desk.engine, "ws")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_large_file_card_waits_for_the_relay_to_accept_the_change() {
    fn pending(computer: &Computer) -> Vec<String> {
        computer
            .engine
            .read_with(|conn| crate::large_file_send::unsent_large_files(conn, "ws", "main"))
            .unwrap()
            .into_iter()
            .map(|file| file.path)
            .collect()
    }
    let relay = Relay::default();
    let mut desk = Computer::new("desk", &relay);
    let mut laptop = Computer::new("laptop", &relay);
    desk.save("film.mov", 1);
    desk.push();
    assert_eq!(pending(&desk), ["film.mov"]);
    desk.send().unwrap();
    assert_eq!(relay.file_changes(), 0);
    assert_eq!(pending(&desk), ["film.mov"]);
    desk.push();
    assert_eq!(relay.file_changes(), 1);
    assert!(pending(&desk).is_empty());
    laptop.pull();
    assert!(pending(&laptop).is_empty());

    desk.save("film.mov", 2);
    desk.send().unwrap();
    assert_eq!(relay.file_changes(), 1);
    assert_eq!(pending(&desk), ["film.mov"]);
    desk.push();
    assert!(pending(&desk).is_empty());

    // The draft can begin with bytes the relay already has, but the
    // version pointing at those bytes must still reach it.
    let pending_fork = |computer: &Computer| {
        computer
            .engine
            .read_with(|conn| crate::large_file_send::unsent_large_files(conn, "ws", "draft"))
            .unwrap()
            .into_iter()
            .map(|file| file.path)
            .collect::<Vec<_>>()
    };
    desk.fork();
    assert_eq!(pending_fork(&desk), ["film.mov"]);
    assert!(pending(&desk).is_empty());
    desk.push();
    assert!(pending_fork(&desk).is_empty());
    laptop.pull();
    assert!(pending_fork(&laptop).is_empty());
}
