use super::*;
use dohc_engine_collab::ContentKind;
use yrs::types::text::YChange;
use yrs::updates::decoder::Decode;
use yrs::{Any, Doc, Out, ReadTxn, Text, Transact, Update};

const WORKSPACE: &str = "rpc-offline-typing";
const PATH: &str = "notes/trip.md";
const FIRST: &str = "Alpha one.\n\nBeta two.\n\nGamma three.\n\nDelta four.\n";
const EDITED: &str =
    "Alpha changed.\n\nBeta two.\n\nGamma changed.\n\nDelta four.\n\nEpsilon added.\n";
const SAVED: &str =
    "Alpha saved.\n\nBeta two.\n\nGamma changed.\n\nDelta four.\n\nEpsilon saved.\n";

/// One computer with its own engine, on the relay both share.
pub(super) struct Computer {
    service: Arc<EngineService>,
    pub(super) transport: InProcessTransport<EngineService>,
    pub(super) workspace: WorkspaceHandle,
    id: u64,
    pub(super) path: &'static str,
    // Drop both service references before trying to remove the open database.
    pub(super) scratch: ScratchDir,
    _reader: ScratchDir,
}

impl Computer {
    pub(super) async fn new(relay: &FakeRelay) -> Self {
        let scratch = ScratchDir::new().unwrap();
        // The app's engine has a reader, which lets it write a file's Markdown
        // in its own style.
        let reader = ScratchDir::new().unwrap();
        let service = Arc::new(EngineService::new());
        service.configure_reader(super::artifact_recovery::witness_reader(
            &reader,
            "witness-safe",
        ));
        let transport = InProcessTransport::new(Arc::clone(&service));
        let workspace = open_workspace(&transport, &scratch, relay, 1, WORKSPACE).await;
        let mut id = 1;
        seed_main(&transport, &workspace, &mut id, WORKSPACE).await;
        seed_sync_identity(&transport, &workspace, &mut id, WORKSPACE).await;
        let mut computer = Self {
            service,
            transport,
            workspace,
            id,
            path: PATH,
            scratch,
            _reader: reader,
        };
        // A workspace that has never sent anything keeps no live copy of a
        // note its page closed.
        computer.push(relay).await;
        computer
    }

    pub(super) async fn call(&mut self, method: &str, params: Value) -> Value {
        call(
            &self.transport,
            &self.workspace,
            &mut self.id,
            method,
            params,
        )
        .await
    }

    pub(super) async fn push(&mut self, relay: &FakeRelay) {
        self.call("sync.push", json!({"workspaceId":WORKSPACE}))
            .await;
        publish_pushed_ops(relay, WORKSPACE, &self.scratch);
    }

    pub(super) async fn pull(&mut self) {
        pull_materialize_and_commit(&self.transport, &self.workspace, &mut self.id, WORKSPACE)
            .await;
    }

    pub(super) fn file(&self) -> String {
        std::fs::read_to_string(self.scratch.path().join(self.path)).unwrap()
    }

    /// Edits the note in a live editor and closes it, as its page does.
    pub(super) async fn edit_live(&mut self, edit: impl FnOnce(&[u8]) -> Vec<u8>) {
        let session = self.type_live(edit).await;
        self.call("ydoc.settle", json!({"sessionId":session})).await;
        self.call("ydoc.close", json!({"sessionId":session})).await;
    }

    /// Edits the file in a live editor, which stays open.
    pub(super) async fn type_live(&mut self, edit: impl FnOnce(&[u8]) -> Vec<u8>) -> Value {
        let kind = if self.path.ends_with(".md") {
            "richdoc"
        } else {
            "plaintext"
        };
        let mut opened = self
            .call(
                "ydoc.open",
                json!({"versionId":"main","path":self.path,"contentKind":kind}),
            )
            .await;
        let session = opened["sessionId"].take();
        self.id += 1;
        let state = service_call_with_busy_retry(
            self.service.as_ref(),
            RequestContext::unbounded().with_capability("blobs"),
            request(
                self.id,
                "ydoc.resync",
                Some(self.workspace.clone()),
                json!({"sessionId":session}),
            ),
        )
        .await
        .unwrap();
        let update = edit(&state.blob_egress.expect("the note's state").bytes);
        let update = base64::engine::general_purpose::STANDARD.encode(update);
        self.call(
            "ydoc.recordUpdate",
            json!({
                "expectedLineageClaimId":state.response.result["lineageClaimId"],
                "sessionId":session,"updateBase64":update,
            }),
        )
        .await;
        session
    }

    pub(super) async fn history(&mut self) -> Vec<Value> {
        self.call("moments.list", json!({"versionId":"main","limit":100}))
            .await["moments"]
            .as_array()
            .unwrap()
            .clone()
    }

    /// Restores the note to how it was before its last edit to `text`, as
    /// History does.
    pub(super) async fn restore_before(&mut self, text: &str) {
        let moments = self.history().await;
        let moment = moments
            .iter()
            .find(|moment| moment["afterText"] == text && moment["syncRecordOnly"] != true)
            .unwrap_or_else(|| panic!("no moment for {text:?}: {moments:#?}"));
        let before = moment["beforeText"].as_str().unwrap();
        self.call(
            "versionedText.write",
            json!({
                "versionId":"main","path":self.path,"text":before,"origin":"restore","publish":true,
                "restoreBeforeMomentId":moment["momentId"],
                "expectedSha256":hex_sha256(self.file().as_bytes()),
            }),
        )
        .await;
        flush_capture(&self.transport, &self.workspace, &mut self.id).await;
    }

    /// One complete save. Stage beside the workspace so capture never sees the
    /// empty file between truncating the old contents and writing the new ones.
    pub(super) async fn save_file(&mut self, text: &str) {
        let before = self.file();
        let staging = ScratchDir::new().unwrap();
        let saved = staging.join("saved");
        std::fs::write(&saved, text).unwrap();
        std::fs::rename(saved, self.scratch.join(self.path)).unwrap();
        self.wait_for_save(&before, text).await;
    }

    pub(super) async fn wait_for_save(&mut self, before: &str, text: &str) {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let history = self.history().await;
            let latest = history
                .iter()
                .find(|m| m["path"] == self.path && m["syncRecordOnly"] == false);
            if let Some(save) = latest.filter(|m| m["afterText"] == text) {
                assert_eq!(save["beforeText"], before, "{save}");
                assert_eq!(self.file(), text);
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "missing save of {text:?}: {history:?}"
            );
            self.call("capture.reconcile", json!({})).await;
            flush_capture(&self.transport, &self.workspace, &mut self.id).await;
        }
    }

    pub(super) async fn has_in_history(&mut self, text: &str) -> bool {
        let history = self.history().await;
        history.iter().any(|moment| moment["afterText"] == text)
    }

    pub(super) async fn questions(&mut self) -> usize {
        self.call("conflicts.list", json!({})).await["conflicts"]
            .as_array()
            .unwrap()
            .len()
    }
}

/// The update `edit` makes to a note's `state`.
fn edited(state: &[u8], edit: impl FnOnce(&mut yrs::TransactionMut, &yrs::TextRef)) -> Vec<u8> {
    let doc = Doc::with_options(yrs::Options {
        offset_kind: yrs::OffsetKind::Utf16,
        ..yrs::Options::default()
    });
    let sequence = doc.get_or_insert_text("sequence");
    let mut txn = doc.transact_mut();
    txn.apply_update(Update::decode_v1(state).unwrap()).unwrap();
    let before = txn.state_vector();
    edit(&mut txn, &sequence);
    txn.encode_state_as_update_v1(&before)
}

/// The note `markdown` as a live page holds it: with the empty line its editor
/// keeps below the last one, which no file shows.
pub(super) fn page(state: &[u8], markdown: &str) -> Vec<u8> {
    let mut note = Ydoc::wire();
    note.apply(state).unwrap();
    let new = note.note_schema_version() != 2;
    if new {
        note = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
    }
    note.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, markdown)
        .unwrap();
    if !new {
        return note.encode_full_state();
    }
    let line = edited(&note.encode_full_state(), |txn, sequence| {
        let end = sequence.len(txn);
        let line = sequence.insert_embed(txn, end, yrs::XmlElementPrelim::empty("block"));
        yrs::Xml::insert_attribute(&line, txn, "type", "paragraph");
        yrs::Xml::insert_attribute(&line, txn, "path", Any::from(Vec::<Any>::new()));
    });
    note.apply(&line).unwrap();
    note.encode_full_state()
}

/// Types each text straight after the words it names.
fn typed(state: &[u8], texts: &[(&str, &str)]) -> Vec<u8> {
    edited(state, |txn, sequence| {
        for (after, text) in texts {
            let (mut at, mut found) = (0, None);
            for chunk in sequence.diff(txn, YChange::identity) {
                if let Out::Any(Any::String(letters)) = &chunk.insert {
                    if let Some(byte) = letters.find(after) {
                        found = Some(at + (byte + after.len()) as u32);
                    }
                    at += letters.encode_utf16().count() as u32;
                } else {
                    at += 1;
                }
            }
            sequence.insert(txn, found.expect("the words"), text);
        }
    })
}

/// Two computers hold a page edited live twice. A types `texts` without a
/// connection while `other` happens on B, then both sync. With `sent_first`,
/// the typing reaches B before that. Gives the text both end with and how many
/// questions A and B ask. Both keep the text as typed in History.
async fn typing_beside(
    texts: &[(&str, &str)],
    sent_first: bool,
    other: impl AsyncFnOnce(&mut Computer),
) -> (String, [usize; 2]) {
    let relay = FakeRelay::start(RelayState::default());
    let mut b = Computer::new(&relay).await;
    b.edit_live(|state| page(state, FIRST)).await;
    b.edit_live(|state| page(state, EDITED)).await;
    b.push(&relay).await;
    let mut a = Computer::new(&relay).await;
    a.pull().await;
    assert_eq!([a.file(), b.file()], [EDITED, EDITED]);

    a.edit_live(|state| typed(state, texts)).await;
    let typing = a.file();
    if sent_first {
        a.push(&relay).await;
        b.pull().await;
        assert_eq!(b.file(), typing);
    }
    other(&mut b).await;
    b.push(&relay).await;
    for _ in 0..3 {
        a.push(&relay).await;
        a.pull().await;
        b.pull().await;
        b.push(&relay).await;
    }
    assert_eq!(a.file(), b.file());
    for computer in [&mut a, &mut b] {
        let history = computer.history().await;
        assert!(
            history.iter().any(|moment| moment["afterText"] == typing),
            "{history:#?}"
        );
    }
    (a.file(), [a.questions().await, b.questions().await])
}

const AT_LINE_ENDS: [(&str, &str); 3] = [
    ("Alpha changed.", " TYPED-FIRST"),
    ("Beta two.", " TYPED-BETWEEN"),
    ("Epsilon added.", " TYPED-LAST"),
];

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_save_over_offline_typing_keeps_it_at_the_end_of_its_lines() {
    let (file, questions) =
        typing_beside(&AT_LINE_ENDS, false, async |b| b.save_file(SAVED).await).await;
    assert_eq!(
        file,
        "Alpha saved. TYPED-FIRST\n\nBeta two. TYPED-BETWEEN\n\nGamma changed.\n\nDelta four.\n\nEpsilon saved. TYPED-LAST\n"
    );
    assert_eq!(questions, [0, 0]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_over_offline_typing_keeps_it_at_the_end_of_its_lines() {
    let (file, questions) = typing_beside(&AT_LINE_ENDS, false, async |b| {
        b.restore_before(EDITED).await
    })
    .await;
    assert_eq!(
        file,
        "Alpha one. TYPED-FIRST\n\nBeta two. TYPED-BETWEEN\n\nGamma three.\n\nDelta four. TYPED-LAST\n"
    );
    assert_eq!(questions, [0, 0]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn typing_inside_a_line_a_restore_removes_is_kept_after_the_line_above() {
    let (file, questions) = typing_beside(&[("Epsilon", " TYPED")], false, async |b| {
        b.restore_before(EDITED).await
    })
    .await;
    assert_eq!(
        file,
        "Alpha one.\n\nBeta two.\n\nGamma three.\n\nDelta four. TYPED\n"
    );
    assert_eq!(questions, [0, 0]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restore_after_typing_arrived_takes_it_out_and_history_keeps_it() {
    let (file, questions) = typing_beside(&AT_LINE_ENDS, true, async |b| {
        b.restore_before(EDITED).await
    })
    .await;
    assert_eq!(file, FIRST);
    assert_eq!(questions, [0, 0]);
}
