//! Devices rename one file apart. Whoever answers, one answer settles every
//! device on the same file. Changes travel through one relay log.

use super::record_file_edit::{a_changes, a_journals, device, resolve_named, resolve_reviewed};
use super::*;
use dohc_engine_collab::{DocKey, Ydoc};
use dohc_engine_domain::ResolveConflictKind::{ApplyIncoming, ApplyMerged, KeepCurrent};
use dohc_engine_domain::{RenameTextFile, ResolveConflictKind, WriteBinaryFile, WriteText};

pub(super) const FILE: &str = "shared-file";
pub(super) const PDF: &[u8] = b"%PDF-1.4\0\xff";
const TEXT: &str = "Print 24 copies.";
pub(super) const ORIGINS: [&str; 3] = ["device-a", "device-b", "device-c"];
pub(super) const A: usize = 0;
pub(super) const B: usize = 1;
pub(super) const C: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Kind {
    Text,
    /// A note every device has open history for.
    Note,
    Pdf,
}

impl Kind {
    pub(super) fn path(self, name: &str) -> String {
        match self {
            Kind::Text => format!("{name}.txt"),
            Kind::Note => format!("{name}.md"),
            Kind::Pdf => format!("{name}.pdf"),
        }
    }
}

/// A and B change the file. The third device only listens.
pub(super) struct Devices {
    kind: Kind,
    pub(super) stores: [EngineStore; 3],
    pub(super) relay: Vec<ReplicationEnvelope>,
    /// Recovered copies every device keeps.
    copies: usize,
    _scratch: [ScratchDir; 3],
}

/// Every device holds the same settled file as `order`.
pub(super) fn devices(kind: Kind) -> Devices {
    let mut d = before_history(kind);
    if kind == Kind::Note {
        d.starts_history("order");
    }
    d.syncs();
    assert_eq!(d.open(), [0, 0, 0]);
    d
}

/// The same, with a note's open history still to come.
pub(super) fn before_history(kind: Kind) -> Devices {
    let [(a_scratch, a), (b_scratch, b), (c_scratch, c)] = ORIGINS.map(device);
    let mut d = Devices {
        kind,
        stores: [a, b, c],
        relay: Vec::new(),
        copies: 0,
        _scratch: [a_scratch, b_scratch, c_scratch],
    };
    if kind == Kind::Pdf {
        d.replaces(A, "order", PDF, "created", 10);
    } else {
        d.writes(A, "order", TEXT, "created", 10);
    }
    d.syncs();
    d
}

impl Devices {
    /// The same three devices again, so several answers can start here.
    pub(super) fn copy(&self) -> Devices {
        let [(a_scratch, a), (b_scratch, b), (c_scratch, c)] =
            self.stores.each_ref().map(|store| {
                let scratch = ScratchDir::new().expect("scratch");
                let path = engine_db_path(&scratch).expect("db path");
                store
                    .read_with(|conn| conn.execute("VACUUM INTO ?1", [path.to_str()]))
                    .expect("copy the device");
                let copy = EngineStore::open(&path, 2_000).expect("open the copy");
                (scratch, copy)
            });
        Devices {
            kind: self.kind,
            stores: [a, b, c],
            relay: self.relay.clone(),
            copies: self.copies,
            _scratch: [a_scratch, b_scratch, c_scratch],
        }
    }

    /// Send the relay what `who` journaled since it last did.
    pub(super) fn sends(&mut self, who: usize) {
        let origin = ORIGINS[who];
        let after = crate::read_pushed_seq(&self.stores[who], "ws", origin).expect("what was sent");
        let ops = list_replication_ops(&self.stores[who], "ws", origin, after, 500);
        self.relay.extend(ops.expect("journal"));
        self.stores[who]
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE sync_relay_push_state SET pushed_seq=( \
                       SELECT IFNULL(MAX(origin_seq),-1) FROM replication_log WHERE origin_id=?1)",
                    [origin],
                )
                .map_err(SyncError::persist)
            })
            .expect("record what was sent");
    }

    /// `who` gets the content that `ops` name, and no more.
    pub(super) fn downloads(&mut self, who: usize, ops: &[ReplicationEnvelope]) {
        use crate::hydration::BlobKind;
        use crate::relay::{collect_blob_refs, local_blob_bytes};
        for (sha, kinds) in collect_blob_refs(ops).expect("content") {
            for kind in kinds {
                let mut sources = self.stores.iter();
                let bytes =
                    sources.find_map(|from| local_blob_bytes(from, &sha, kind).expect("content"));
                let bytes = bytes.expect("content somebody sent");
                self.stores[who]
                    .write_with(&NoFaults, |tx| {
                        if kind != BlobKind::Text {
                            dohc_engine_storage::blob::put_binary_blob(tx, &bytes)?;
                            return Ok(());
                        }
                        let text = std::str::from_utf8(&bytes).expect("text");
                        tx.execute(
                            "INSERT OR IGNORE INTO blobs(sha256,byte_length,text) VALUES (?1,?2,?3)",
                            rusqlite::params![sha, text.len() as i64, text],
                        )
                        .map(drop)
                        .map_err(SyncError::persist)
                    })
                    .expect("download");
            }
        }
    }

    /// The device's store gets the binary content `op` names from `elsewhere`.
    fn downloads_from(&mut self, elsewhere: &Devices, who: usize, op: &ReplicationEnvelope) {
        let sha = op.payload["payloadAfterBlobSha256"]
            .as_str()
            .expect("content");
        let bytes = crate::relay::local_blob_bytes(
            &elsewhere.stores[B],
            sha,
            crate::hydration::BlobKind::Binary,
        )
        .expect("content")
        .expect("content somebody sent");
        self.stores[who].put_binary_blob(&bytes).expect("download");
    }

    /// One pull pass on `who`, which retries what an earlier pass held.
    pub(super) fn pulls(&mut self, who: usize, leases: &dyn LeaseProbe) {
        self.downloads(who, &self.relay.clone());
        let store = &mut self.stores[who];
        let end = i64::try_from(self.relay.len()).expect("a short log");
        let pages = (0..=self.relay.len()).map(|from| {
            let page = PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: self.relay[from..].to_vec(),
                next_cursor: end,
                has_more: false,
            };
            (i64::try_from(from).expect("a short log"), page)
        });
        let mut relay = PagedRelay::new(pages);
        let journaled = store
            .read_with(|conn| {
                conn.prepare("SELECT origin_id,origin_seq FROM replication_log")?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<Vec<(String, i64)>, _>>()
            })
            .expect("journal");
        for (origin, seq) in journaled {
            relay = relay.with_coordinate(&origin, seq, LogCoordinateResponse::Absent);
        }
        for (relay_seq, op) in (1..).zip(&self.relay) {
            let mut op = op.clone();
            op.relay_seq = Some(relay_seq);
            let (origin, seq) = (op.origin_id.clone(), op.origin_seq);
            relay = relay.with_coordinate(&origin, seq, LogCoordinateResponse::Present(op));
        }
        let client = RelaySyncClient::new(relay);
        let mut cache = WriterDocCache::new();
        let outcome = client
            .pull_chat_workspace(store, &mut cache, "ws", &NoFaults, leases, 2_100)
            .expect("pull");
        let SyncPassOutcome::Complete { pending_cursor, .. } = outcome else {
            panic!("{outcome:?}");
        };
        if let Some(cursor) = pending_cursor {
            client
                .commit_pull_cursor(store, "ws", &cursor, &NoFaults, leases, 2_100)
                .expect("commit the pull cursor");
        }
    }

    /// Everyone sends, then pulls. The second round delivers what an answer in
    /// the first one let go.
    pub(super) fn syncs(&mut self) {
        for _ in 0..2 {
            for who in 0..3 {
                self.sends(who);
            }
            for who in 0..3 {
                self.pulls(who, &NoLiveLeases);
            }
        }
    }

    /// Open history for the note under `name` reaches the relay.
    pub(super) fn starts_history(&mut self, name: &str) {
        self.starts_history_from(name, "device-d", TEXT);
    }

    pub(super) fn starts_history_from(&mut self, name: &str, origin: &str, text: &str) {
        let doc = Ydoc::wire();
        doc.plaintext_insert(0, text);
        let sha = self.stores[A]
            .put_binary_blob(&doc.encode_full_state())
            .expect("the note's history");
        self.relay.push(envelope(
            origin,
            0,
            "ydoc.update",
            json!({
                "versionId":"main", "objectId":FILE, "path":self.kind.path(name),
                "contentKind":"plaintext", "updateBlobSha256":sha, "lineageClaimId":sha,
                "isBaseState":true,
            }),
        ));
    }

    pub(super) fn renames(&mut self, who: usize, from: &str, to: &str, now_ms: i64) {
        let kind = self.kind;
        let input = RenameTextFile {
            workspace_id: "ws".into(),
            version_id: "main".into(),
            from_path: kind.path(from),
            to_path: kind.path(to),
            moment_id: format!("renamed-{from}-{to}"),
            request_id: None,
            metadata_origin: "local-file".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms,
        };
        a_journals(&mut self.stores[who], &input.moment_id, |tx| {
            let renamed = dohc_engine_domain::rename_text_in_tx(tx, &input, |_, _| Ok(()))
                .map_err(SyncError::corrupt)?;
            let resulting = if kind == Kind::Pdf {
                ResultingHead::BinaryOrAbsent
            } else {
                ResultingHead::Text {
                    path: &renamed.after.path,
                    text: &renamed.after.text,
                }
            };
            reconcile_local_resulting_head_in_tx(
                tx, "ws", "main", FILE, resulting, None, None, now_ms,
            )
            .map(drop)
        });
    }

    pub(super) fn writes(&mut self, who: usize, name: &str, text: &str, moment: &str, now_ms: i64) {
        let path = self.kind.path(name);
        a_journals(&mut self.stores[who], moment, |tx| {
            let input = WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: FILE.into(),
                moment_id: moment.into(),
                path: path.clone(),
                text: text.into(),
                metadata_origin: "local-file".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            };
            dohc_engine_domain::write_text_in_tx(tx, &input).map_err(SyncError::corrupt)?;
            let resulting = ResultingHead::Text { path: &path, text };
            reconcile_local_resulting_head_in_tx(
                tx, "ws", "main", FILE, resulting, None, None, now_ms,
            )
            .map(drop)
        });
    }

    pub(super) fn replaces(
        &mut self,
        who: usize,
        name: &str,
        bytes: &[u8],
        moment: &str,
        now_ms: i64,
    ) {
        let binary_sha256 = self.stores[who].put_binary_blob(bytes).expect("the PDF");
        let input = WriteBinaryFile {
            workspace_id: "ws".into(),
            version_id: "main".into(),
            object_id: FILE.into(),
            path: self.kind.path(name),
            binary_sha256,
            moment_id: moment.into(),
            metadata_origin: "local-file".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            materialize: None,
            now_ms,
        };
        a_journals(&mut self.stores[who], moment, |tx| {
            dohc_engine_domain::write_binary_file_in_tx(tx, &input).map_err(SyncError::corrupt)
        });
    }

    /// Another file under `name` on `who`.
    pub(super) fn other_file(&mut self, who: usize, name: &str, text: &str, now_ms: i64) {
        let path = self.kind.path(name);
        a_journals(&mut self.stores[who], "other-file", |tx| {
            let input = WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: "other-file".into(),
                moment_id: "other-file".into(),
                path: path.clone(),
                text: text.into(),
                metadata_origin: "local-file".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            };
            dohc_engine_domain::write_text_in_tx(tx, &input)
                .map(drop)
                .map_err(SyncError::corrupt)
        });
    }

    pub(super) fn deletes(&mut self, who: usize, name: &str, moment: &str, now_ms: i64) {
        let input = dohc_engine_domain::DeleteTextFile {
            workspace_id: "ws".into(),
            version_id: "main".into(),
            path: self.kind.path(name),
            moment_id: moment.into(),
            request_id: None,
            metadata_origin: "local-file".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms,
        };
        a_changes(&mut self.stores[who], moment, |tx| {
            dohc_engine_domain::delete_text_in_tx(tx, &input).map_err(SyncError::corrupt)?;
            let resulting = ResultingHead::BinaryOrAbsent;
            reconcile_local_resulting_head_in_tx(
                tx, "ws", "main", FILE, resulting, None, None, now_ms,
            )
            .map(drop)
        });
    }

    pub(super) fn edits(&mut self, who: usize, name: &str, text: &str, moment: &str, now_ms: i64) {
        if self.kind == Kind::Pdf {
            let bytes = [PDF, text.as_bytes()].concat();
            self.replaces(who, name, &bytes, moment, now_ms);
        } else {
            self.writes(who, name, text, moment, now_ms);
        }
    }

    fn edits_each(&mut self, who: usize, name: &str, texts: &[&str]) {
        for (now_ms, text) in (2_000..).zip(texts) {
            self.edits(who, name, text, &format!("edit-{now_ms}"), now_ms);
        }
    }

    /// B typed in its live note `name`. The typing reaches everyone, but no
    /// saved version of the file holds it.
    pub(super) fn b_types(&mut self, name: &str, text: &str) {
        self.types(B, name, text);
    }

    pub(super) fn types(&mut self, who: usize, name: &str, text: &str) {
        let key = DocKey::new("ws", "main", FILE).expect("the note");
        let (doc, claim) = self.stores[who]
            .read_with(|conn| {
                let marker = dohc_engine_collab::read_marker_in(conn, &key)?.expect("live note");
                Ok::<_, dohc_engine_collab::CollabError>((
                    dohc_engine_collab::load_doc_in(conn, &key)?,
                    marker.lineage_claim_id.expect("its history"),
                ))
            })
            .expect("the note");
        let sha = self.stores[who]
            .put_binary_blob(&doc.plaintext_insert(0, text))
            .expect("the typing");
        let sent = self.relay.iter().filter(|op| op.origin_id == "device-d");
        let sent = sent.count();
        // A pull applies entries in the order they were recorded.
        let last = self.relay.iter().map(|op| op.recorded_at_ms).max();
        let mut typing = envelope(
            "device-d",
            i64::try_from(sent).expect("a short log"),
            "ydoc.update",
            json!({
                "versionId":"main", "objectId":FILE, "path":self.kind.path(name),
                "contentKind":"plaintext", "updateBlobSha256":sha, "lineageClaimId":claim,
                "isBaseState":false,
            }),
        );
        typing.recorded_at_ms = typing.recorded_at_ms.max(last.unwrap_or(0));
        self.relay.push(typing);
    }

    /// The path and content of each side of the question `who` has open.
    fn sides(&self, who: usize) -> [(String, String); 2] {
        self.sides_of(who, "open")
    }

    /// The same for the question `who` had answered.
    fn answered(&self, who: usize) -> [(String, String); 2] {
        self.sides_of(who, "resolved")
    }

    fn sides_of(&self, who: usize, status: &str) -> [(String, String); 2] {
        self.stores[who]
            .read_with(|conn| {
                conn.query_row(
                    "SELECT current_path,COALESCE(current_blob_sha256,current_binary_sha256), \
                       incoming_path,COALESCE(incoming_blob_sha256,incoming_binary_sha256) \
                     FROM conflicts WHERE status=?1",
                    [status],
                    |row| Ok([(row.get(0)?, row.get(1)?), (row.get(2)?, row.get(3)?)]),
                )
            })
            .expect("one question")
    }

    fn answers(&mut self, who: usize, answer: ResolveConflictKind, name: &str) {
        resolve_named(&mut self.stores[who], answer, name, name);
    }

    /// The questions each device has open.
    pub(super) fn open(&self) -> [i64; 3] {
        self.stores.each_ref().map(|store| {
            store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT COUNT(*) FROM conflicts WHERE status='open'",
                        [],
                        |row| row.get(0),
                    )
                })
                .expect("open questions")
        })
    }

    #[track_caller]
    fn settled_as(&self, kept: &str, case: &str) {
        assert_eq!(self.settled(case).0, self.kind.path(kept), "{case}");
    }

    /// Nobody is asked anything, and every device holds the same recovered
    /// copies and one file. Returns its path and content.
    #[track_caller]
    fn settled(&self, case: &str) -> (String, String) {
        assert_eq!(self.open(), [0, 0, 0], "{case}: nobody is asked");
        let [a, b, c] = self.stores.each_ref().map(files);
        assert_eq!(a, b, "{case}: A and B");
        assert_eq!(a, c, "{case}: A and the third device");
        let (copies, file): (Vec<_>, Vec<_>) = a
            .into_iter()
            .partition(|(_, object, ..)| object.starts_with("ydoc-recovery-object-"));
        assert_eq!(copies.len(), self.copies, "{case}: recovered copies");
        let [(path, object, content, ..)] = file.try_into().expect("one file");
        assert_eq!(object, FILE, "{case}");
        (path, content)
    }
}

/// Every file the device holds: its path, object and content, the paths that
/// name it, and where its live document is.
pub(super) fn files(store: &EngineStore) -> Vec<(String, String, String, String, Option<String>)> {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT s.path,s.object_id,COALESCE(s.blob_sha256,s.binary_sha256), \
                   (SELECT group_concat(a.path) FROM path_aliases a WHERE a.object_id=s.object_id), \
                   (SELECT d.path FROM ydoc_docs d WHERE d.object_id=s.object_id) \
                 FROM snapshots s ORDER BY s.path",
            )?
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
            })?
            .collect()
        })
        .expect("files")
}

/// The file both computers are asked about, as `who` has it.
pub(super) fn file(d: &Devices, who: usize) -> Option<(String, String)> {
    files(&d.stores[who])
        .into_iter()
        .find(|file| file.1 == FILE)
        .map(|(path, _, content, ..)| (path, content))
}

/// The path and content each answered question says was kept.
fn decisions(store: &EngineStore) -> Vec<(String, String)> {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT CASE chosen_from WHEN 'current' THEN current_path ELSE incoming_path END, \
                   CASE chosen_from WHEN 'current' THEN COALESCE(current_blob_sha256,current_binary_sha256) \
                     ELSE COALESCE(incoming_blob_sha256,incoming_binary_sha256) END \
                 FROM conflicts WHERE status='resolved' \
                   AND (chosen_from,resolution) IN (VALUES ('current','kept-current'),('incoming','applied-incoming')) \
                 ORDER BY updated_at_ms,created_at_ms",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
        })
        .expect("decisions")
}

/// A renamed the file to `left` and B to `right`, and everyone is asked.
/// `first` is whose rename reaches the relay first.
fn renamed_apart(kind: Kind, first: usize) -> Devices {
    let mut d = devices(kind);
    d.renames(A, "order", "left", 100);
    d.renames(B, "order", "right", 100);
    d.sends(first);
    d.syncs();
    assert_eq!(d.open(), [1, 1, 1], "{kind:?}: everyone is asked");
    d
}

fn one_answer_settles(kind: Kind) {
    for first in [A, B] {
        for (answer, kept) in [(KeepCurrent, "left"), (ApplyIncoming, "right")] {
            let case = format!("{kind:?} {kept}, {} first", ORIGINS[first]);
            let mut d = renamed_apart(kind, first);
            d.answers(A, answer, "answer");
            d.syncs();
            let file = d.settled(&case);
            assert_eq!(file.0, kind.path(kept), "{case}");
            for (who, store) in d.stores.iter().enumerate() {
                let case = format!("{case}, {} records the decision", ORIGINS[who]);
                assert_eq!(decisions(store), std::slice::from_ref(&file), "{case}");
            }

            // The file still syncs both ways.
            d.edits(B, kept, "Print 30.", "b-edit", 3_000);
            d.syncs();
            d.settled_as(kept, &format!("{case}, B edits"));
            d.edits(A, kept, "Print 36.", "a-edit", 3_100);
            d.syncs();
            d.settled_as(kept, &format!("{case}, A edits"));
        }
    }
}

/// `meanwhile` leaves the names apart. Whoever of `answering` answers next
/// settles it, on the version they chose.
fn the_next_answer_settles(kind: Kind, answering: &[usize], meanwhile: impl Fn(&mut Devices)) {
    let mut asked = renamed_apart(kind, A);
    meanwhile(&mut asked);
    asked.syncs();
    assert_eq!(asked.open(), [1, 1, 1], "{kind:?}: everyone is asked");
    for &who in answering {
        let sides = asked.sides(who);
        assert_ne!(sides[0].0, sides[1].0, "{kind:?}: about two names");
        for (answer, kept) in [KeepCurrent, ApplyIncoming].into_iter().zip(sides) {
            let case = format!("{kind:?}, {} {answer:?}", ORIGINS[who]);
            let mut d = asked.copy();
            d.answers(who, answer, "next-answer");
            d.syncs();
            assert_eq!(d.settled(&case), kept, "{case}");
            for (who, store) in d.stores.iter().enumerate() {
                let last = decisions(store).pop();
                let case = format!("{case}, {} records the decision", ORIGINS[who]);
                assert_eq!(last.as_ref(), Some(&kept), "{case}");
            }
        }
    }
}

fn both_keep_their_own_name(kind: Kind) {
    the_next_answer_settles(kind, &[A, B, C], |d| {
        d.answers(A, KeepCurrent, "a-answer");
        d.answers(B, KeepCurrent, "b-answer");
    });
}

fn both_take_the_other_name(kind: Kind) {
    the_next_answer_settles(kind, &[A, B, C], |d| {
        d.answers(A, ApplyIncoming, "a-answer");
        d.answers(B, ApplyIncoming, "b-answer");
    });
}

/// B edits its file before A's answer reaches it.
fn an_edit_the_answer_missed(kind: Kind, texts: &[&str]) {
    the_next_answer_settles(kind, &[A, B, C], |d| {
        d.answers(A, KeepCurrent, "a-answer");
        // A's answer replaced the live note B was still editing.
        d.copies = usize::from(kind == Kind::Note);
        d.edits_each(B, "right", texts);
    });
}

/// The same, and the edit reaches the third device before A's answer.
fn an_earlier_edit_the_answer_missed(kind: Kind) {
    the_next_answer_settles(kind, &[A, B, C], |d| {
        d.edits_each(B, "right", &["Print 30."]);
        d.sends(B);
        d.answers(A, KeepCurrent, "a-answer");
        d.copies = usize::from(kind == Kind::Note);
    });
}

/// The third device edits its file, and A's answer for the other name misses
/// it.
fn a_third_edit_the_answer_missed(kind: Kind) {
    the_next_answer_settles(kind, &[A, B, C], |d| {
        let edits_left = d.sides(C)[0].0 == kind.path("left");
        let (name, answer) = if edits_left {
            ("left", ApplyIncoming)
        } else {
            ("right", KeepCurrent)
        };
        d.edits(C, name, "Print 30.", "c-edit", 2_000);
        d.sends(C);
        d.answers(A, answer, "a-answer");
        d.copies = usize::from(kind == Kind::Note);
    });
}

/// A and B both edit their own file before anyone answers.
fn two_edits_before_the_answer(kind: Kind) {
    the_next_answer_settles(kind, &[A, B, C], |d| {
        d.edits(A, "left", "Print 36.", "a-edit", 2_000);
        d.edits(B, "right", "Print 30.", "b-edit", 2_000);
        // The live note merged both edits, which no saved version holds.
        d.copies = usize::from(kind == Kind::Note);
    });
}

/// A's answer misses B's edit, so A asks again under an id of its own. A edits
/// its file before anyone answers that.
fn an_edit_while_asked_again(kind: Kind) {
    the_next_answer_settles(kind, &[B, C], |d| {
        d.edits(B, "right", "Print 30.", "b-edit", 2_000);
        d.sends(B);
        d.answers(A, KeepCurrent, "a-answer");
        d.syncs();
        d.edits(A, "left", "Print 36.", "a-edit", 2_500);
    });
}

/// B edits its file, and A's answer for that name misses the edit. The name is
/// settled, so whoever is still asked chooses between two texts.
fn an_edit_under_the_kept_name(kind: Kind) {
    for first in [A, B] {
        let mut d = renamed_apart(kind, first);
        d.edits(B, "right", "Print 30.", "b-edit", 2_000);
        d.sends(B);
        d.answers(A, ApplyIncoming, "a-answer");
        d.syncs();
        let case = format!("{kind:?}, {} first", ORIGINS[first]);
        for who in [A, B, C] {
            let kept = kind.path("right");
            assert_eq!(
                file(&d, who).expect("the file").0,
                kept,
                "{case}: {}",
                ORIGINS[who]
            );
            if d.open()[who] > 0 {
                let [current, incoming] = d.sides(who);
                assert_eq!((&current.0, &incoming.0), (&kept, &kept), "{case}");
                assert_ne!(current.1, incoming.1, "{case}");
            }
        }
        assert_ne!(d.open(), [0, 0, 0], "{case}: somebody is asked");
    }
}

/// B names its file again before A's answer reaches anyone. A question about
/// the new name stays open.
fn a_name_the_answer_missed(kind: Kind) {
    for first in [A, B] {
        let mut d = renamed_apart(kind, first);
        d.renames(B, "right", "final", 2_000);
        d.edits(B, "final", "Print 30.", "b-edit", 2_001);
        d.sends(B);
        d.answers(A, KeepCurrent, "a-answer");
        d.syncs();
        assert_eq!(d.open(), [1, 1, 1], "{kind:?}, {} first", ORIGINS[first]);
        for who in [A, B, C] {
            let [current, incoming] = d.sides(who).map(|side| side.0);
            let mut names = [current, incoming];
            names.sort();
            assert_eq!(names, [kind.path("final"), kind.path("left")]);
        }
    }
}

/// The third device has another file under the kept name. Neither replaces
/// the other, with or without an edit the answer missed.
fn the_kept_name_is_taken(kind: Kind) {
    for missed in [false, true] {
        let mut d = renamed_apart(kind, A);
        assert_eq!(d.sides(C)[0].0, kind.path("left"));
        if missed {
            d.edits(B, "right", "Print 30.", "b-edit", 2_000);
            d.sends(B);
            d.pulls(C, &NoLiveLeases);
        }
        let path = kind.path("right");
        d.other_file(C, "right", "Another file.", 2_100);
        let case = format!("{kind:?}, missed an edit: {missed}");
        d.answers(A, ApplyIncoming, "a-answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        let held = files(&d.stores[C]);
        for (path, object, _, named, _) in &held {
            assert_eq!(named, path, "{case}: {object}");
        }
        let names: Vec<_> = held.iter().map(|file| (&*file.0, &*file.1)).collect();
        assert_eq!(
            names,
            [(&*kind.path("left"), FILE), (&*path, "other-file")],
            "{case}"
        );
        assert_eq!(d.open()[C], 1, "{case}: C is asked");
    }
}

/// A names its file again while everyone is asked, and B answers about that
/// name. A note waits for the third device's own answer.
fn a_new_name_before_the_answer(kind: Kind) {
    b_answers_and_c_agrees(kind, "final");
}

/// A gives its file B's name while everyone is asked. A note waits for the
/// third device's own answer.
#[test]
fn the_other_name_before_the_answer() {
    for kind in [Kind::Text, Kind::Note, Kind::Pdf] {
        b_answers_and_c_agrees(kind, "right");
    }
}

/// A gives its file another name while everyone is asked, then B answers.
/// The third device picks the name B kept each time it is still asked.
fn b_answers_and_c_agrees(kind: Kind, name: &str) {
    let mut asked = renamed_apart(kind, A);
    asked.renames(A, "left", name, 2_000);
    asked.syncs();
    assert_eq!(asked.open(), [1, 1, 1], "{kind:?}: everyone is asked");
    for (answer, kept) in [KeepCurrent, ApplyIncoming].into_iter().zip(asked.sides(B)) {
        let case = format!("{kind:?}, {name}, {answer:?}");
        let mut d = asked.copy();
        d.answers(B, answer, "b-answer");
        d.syncs();
        assert_eq!(d.open()[C], i64::from(kind == Kind::Note), "{case}: C");
        for moment in ["c-agrees", "c-agrees-again"] {
            if d.open()[C] == 1 {
                let shown = d.sides(C)[0].0 == kept.0;
                let answer = if shown { KeepCurrent } else { ApplyIncoming };
                d.answers(C, answer, moment);
                d.syncs();
            }
        }
        assert_eq!(d.settled(&case), kept, "{case}");
        for (store, origin) in d.stores.iter().zip(ORIGINS) {
            let last = decisions(store).pop();
            assert_eq!(last.as_ref(), Some(&kept), "{case}: {origin} records it");
        }
    }
}

/// A gives its file B's name and then its own again before it answers. The
/// third device saw each name.
#[test]
fn the_first_name_again_before_the_answer() {
    for kind in [Kind::Text, Kind::Note, Kind::Pdf] {
        let mut d = devices(kind);
        d.renames(A, "order", "left", 100);
        d.renames(B, "order", "right", 100);
        d.sends(A);
        d.sends(B);
        d.pulls(C, &NoLiveLeases);
        for (from, to, now_ms) in [("left", "right", 2_000), ("right", "left", 2_100)] {
            d.renames(A, from, to, now_ms);
            d.sends(A);
            d.pulls(C, &NoLiveLeases);
        }
        d.pulls(A, &NoLiveLeases);
        let [kept, _] = d.sides(A);
        d.answers(A, KeepCurrent, "answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        if kind == Kind::Note {
            assert_eq!(d.open()[C], 1, "{kind:?}: C is still asked");
            d.answers(C, KeepCurrent, "again");
        }
        assert_eq!(d.open()[C], 0, "{kind:?}: A's answer settles it");
        let last = decisions(&d.stores[C]).pop();
        assert_eq!(last, Some(kept), "{kind:?}: C records it");
    }
}

/// A edits its file and gives it B's name before it answers. The third device
/// records the version A kept, not B's version of the same name.
#[test]
fn an_edit_and_the_other_name_before_the_answer() {
    for kind in [Kind::Text, Kind::Note, Kind::Pdf] {
        let mut d = devices(kind);
        d.renames(A, "order", "left", 100);
        d.edits(A, "left", "Print 30.", "a-edit", 110);
        d.renames(B, "order", "right", 100);
        d.sends(A);
        d.sends(B);
        d.pulls(C, &NoLiveLeases);
        d.renames(A, "left", "right", 2_000);
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        d.pulls(A, &NoLiveLeases);
        let [kept, other] = d.sides(A);
        assert_ne!(kept.1, other.1, "{kind:?}: about two versions");
        d.answers(A, KeepCurrent, "answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        if kind == Kind::Note {
            assert_eq!(d.open()[C], 1, "{kind:?}: C is still asked");
            continue;
        }
        assert_eq!(d.open()[C], 0, "{kind:?}: A's answer settles it");
        let last = decisions(&d.stores[C]).pop();
        assert_eq!(last, Some(kept), "{kind:?}: C records it");
    }
}

/// Two devices edit one file, then B renames it. A keeps B's version under the
/// first name, and the third device records that version.
#[test]
fn a_rename_before_the_answer_about_two_edits() {
    for kind in [Kind::Text, Kind::Pdf] {
        let mut d = devices(kind);
        d.edits(A, "order", "Print 30.", "a-edit", 100);
        d.edits(B, "order", "Print 36.", "b-edit", 100);
        d.sends(A);
        d.sends(B);
        d.pulls(A, &NoLiveLeases);
        d.pulls(C, &NoLiveLeases);
        let [other, kept] = d.sides(A);
        d.renames(B, "order", "right", 2_000);
        d.sends(B);
        d.pulls(C, &NoLiveLeases);
        d.answers(A, ApplyIncoming, "answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        assert_eq!(d.open()[C], 0, "{kind:?}: A's answer settles it");
        let last = decisions(&d.stores[C]).pop();
        assert_eq!(last, Some(kept), "{kind:?}: C records it");
        assert_eq!(d.answered(C)[0], other, "{kind:?}: with the other version");
    }
}

/// The third device is asked about B's edit and about a deletion from
/// elsewhere. A knows of one of them, and its answer leaves the other question,
/// also when only the third device knows that the file was once large.
#[test]
fn an_answer_leaves_the_question_about_something_else() {
    for (kind, once_large) in [(Kind::Text, false), (Kind::Pdf, false), (Kind::Pdf, true)] {
        for deletes in [false, true] {
            let case = format!("{kind:?}, once large {once_large}, deletes {deletes}");
            let mut d = devices(kind);
            let mut elsewhere = d.copy();
            elsewhere.deletes(B, "order", "gone", 100);
            elsewhere.sends(B);
            let mut deletion = elsewhere.relay.pop().expect("the deletion");
            deletion.origin_id = "device-d".into();
            deletion.origin_seq = 0;
            d.renames(A, "order", "left", 100);
            d.sends(A);
            d.edits(B, "order", "Print 36.", "b-edit", 100);
            d.pulls(C, &NoLiveLeases);
            if deletes {
                d.relay.push(deletion);
                d.pulls(A, &NoLiveLeases);
                d.sends(B);
            } else {
                d.sends(B);
                d.pulls(A, &NoLiveLeases);
                d.relay.push(deletion);
            }
            d.pulls(C, &NoLiveLeases);
            assert_eq!(d.open()[C], 2, "{case}: C is asked about both");
            if once_large {
                d.stores[C].enable_large_files(150).expect("large files");
                d.stores[C]
                    .write_with(&NoFaults, |tx| {
                        dohc_engine_storage::track_large_file(tx, "ws", FILE)
                    })
                    .expect("a file that was large here");
            }
            d.answers(A, ApplyIncoming, "answer");
            d.sends(A);
            d.pulls(C, &NoLiveLeases);
            let [there, here] = [A, C].map(|who| files(&d.stores[who]));
            assert_eq!(here.len(), usize::from(!deletes), "{case}");
            assert_eq!(here, there, "{case}");
            assert_eq!(d.open()[C], 1, "{case}: C is still asked the other");
            if once_large {
                let [shown, file] = [
                    "SELECT CASE current_exists WHEN 1 THEN current_path||' '||\
                       current_latest_moment_id END FROM conflicts WHERE status='open'",
                    "SELECT max(path||' '||latest_moment_id) FROM snapshots \
                       WHERE version_id='main'",
                ]
                .map(|side| {
                    d.stores[C]
                        .read_with(|conn| {
                            conn.query_row(side, [], |row| row.get::<_, Option<String>>(0))
                        })
                        .expect("the side here")
                });
                assert_eq!(file.is_some(), !deletes, "{case}");
                assert_eq!(shown, file, "{case}: it shows what the answer left");
            }
        }
    }
}

/// The third device turned down a later name for A's file, because it has
/// another file there. A's answer about B's change still reaches it.
#[test]
fn an_answer_after_a_later_name_was_turned_down() {
    let kind = Kind::Pdf;
    for once_large in [false, true] {
        for deletes in [false, true] {
            let case = format!("once large {once_large}, deletes {deletes}");
            let mut d = devices(kind);
            d.renames(A, "order", "left", 100);
            d.sends(A);
            let mut elsewhere = d.copy();
            elsewhere.pulls(B, &NoLiveLeases);
            elsewhere.renames(B, "left", "taken", 110);
            elsewhere.sends(B);
            let mut later = elsewhere.relay.pop().expect("the later name");
            later.origin_id = "device-d".into();
            later.origin_seq = 0;
            if deletes {
                d.deletes(B, "order", "gone", 100);
            } else {
                d.edits(B, "order", "Print 36.", "b-edit", 100);
            }
            d.sends(B);
            d.pulls(A, &NoLiveLeases);
            d.other_file(C, "taken", "Another file.", 105);
            d.relay.push(later);
            d.pulls(C, &NoLiveLeases);
            let about_the_name: Vec<String> = d.stores[C]
                .read_with(|conn| {
                    conn.prepare(
                        "SELECT conflict_id FROM conflicts \
                           WHERE status='open' AND incoming_path=?1",
                    )?
                    .query_map([kind.path("taken")], |row| row.get(0))?
                    .collect()
                })
                .expect("questions about the name");
            assert!(!about_the_name.is_empty(), "{case}: C is asked about it");
            for (nth, asked) in about_the_name.iter().enumerate() {
                let answer = format!("c-answer-{nth}");
                resolve_reviewed(&mut d.stores[C], asked, KeepCurrent, None, &answer, &answer)
                    .expect("C keeps its files");
            }
            if once_large {
                d.stores[C].enable_large_files(150).expect("large files");
                d.stores[C]
                    .write_with(&NoFaults, |tx| {
                        dohc_engine_storage::track_large_file(tx, "ws", FILE)
                    })
                    .expect("a file that was large here");
            }
            assert_eq!(d.open()[C], 1, "{case}: C kept its files");
            d.answers(A, ApplyIncoming, "answer");
            d.sends(A);
            d.pulls(C, &NoLiveLeases);
            let there = files(&d.stores[A]);
            let mut here = files(&d.stores[C]);
            here.retain(|file| file.1 == FILE);
            assert_eq!(here, there, "{case}");
            assert_eq!(here.len(), usize::from(!deletes), "{case}");
            assert_eq!(d.open()[C], 0, "{case}: A's answer settles it");
        }
    }
}

/// B and A edit the text while another device makes the file a PDF. The third
/// device knows that the file was large, and is asked about both.
fn asked_about_text_and_a_pdf() -> Devices {
    let mut d = devices(Kind::Note);
    let mut elsewhere = d.copy();
    elsewhere.replaces(B, "order", PDF, "a-pdf", 100);
    elsewhere.sends(B);
    let mut pdf = elsewhere.relay.pop().expect("the PDF");
    d.downloads_from(&elsewhere, C, &pdf);
    pdf.origin_id = "device-d".into();
    // The note's history came first.
    pdf.origin_seq = 1;
    d.edits(A, "order", "Print 30.", "a-edit", 100);
    d.edits(B, "order", "Print 36.", "b-edit", 100);
    d.sends(B);
    d.pulls(C, &NoLiveLeases);
    d.sends(A);
    d.pulls(A, &NoLiveLeases);
    d.relay.push(pdf);
    d.pulls(C, &NoLiveLeases);
    d.stores[C].enable_large_files(150).expect("large files");
    d.stores[C]
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::track_large_file(tx, "ws", FILE)
        })
        .expect("a file that was large here");
    assert_eq!(d.open()[C], 2, "C is asked about both");
    d
}

/// The one question that is left shows the file as it is here.
#[track_caller]
fn shows_the_file_here(d: &Devices, who: usize, case: &str) {
    assert_eq!(d.open()[who], 1, "{case}: still asked the other");
    let [shown, file] = [
        "SELECT current_blob_sha256||' '||current_latest_moment_id FROM conflicts \
           WHERE status='open'",
        "SELECT blob_sha256||' '||latest_moment_id FROM snapshots",
    ]
    .map(|side| {
        d.stores[who]
            .read_with(|conn| conn.query_row(side, [], |row| row.get::<_, String>(0)))
            .expect("the side here")
    });
    assert_eq!(shown, file, "{case}: it shows what the answer left");
}

/// The third device takes the text that A answers with, and its question about
/// the PDF then shows that text.
#[test]
fn an_answer_about_text_shows_in_a_question_about_a_large_file() {
    for answer in [KeepCurrent, ApplyIncoming] {
        let mut d = asked_about_text_and_a_pdf();
        d.answers(A, answer.clone(), "answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        let [there, here] = [A, C].map(|who| files(&d.stores[who]));
        assert_eq!(here, there, "{answer:?}");
        shows_the_file_here(&d, C, &format!("{answer:?}"));
    }
}

/// So does the device that answers. Its answer about text goes out before any
/// large file does, and somebody can then choose the PDF over that text.
#[test]
fn an_answer_about_text_shows_in_the_other_question_here() {
    let merged = ApplyMerged {
        text: "Print 33.".into(),
    };
    for answer in [KeepCurrent, ApplyIncoming, merged] {
        let mut d = asked_about_text_and_a_pdf();
        let about_text: String = d.stores[C]
            .read_with(|conn| {
                conn.query_row(
                    "SELECT conflict_id FROM conflicts WHERE status='open' \
                       AND incoming_latest_moment_id IS NOT 'a-pdf'",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("the question about the text");
        let case = format!("{answer:?}");
        resolve_reviewed(&mut d.stores[C], &about_text, answer, None, "answer", FILE)
            .expect("an answer");
        shows_the_file_here(&d, C, &case);
    }
}

/// B edits its file again before A keeps that version. B's question never
/// showed it, and still records the version A turned down.
#[test]
fn a_second_edit_before_the_answer_about_two_edits() {
    for kind in [Kind::Text, Kind::Pdf] {
        let mut d = devices(kind);
        d.edits(A, "order", "Print 30.", "a-edit", 100);
        d.edits(B, "order", "Print 36.", "b-edit", 100);
        d.syncs();
        let [_, rejected] = d.sides(B);
        d.edits(B, "order", "Print 42.", "b-again", 2_000);
        d.sends(B);
        d.pulls(A, &NoLiveLeases);
        let [_, kept] = d.sides(A);
        d.answers(A, ApplyIncoming, "answer");
        d.sends(A);
        d.pulls(B, &NoLiveLeases);
        assert_eq!(d.open()[B], 0, "{kind:?}: A's answer settles it");
        let last = decisions(&d.stores[B]).pop();
        assert_eq!(last, Some(kept.clone()), "{kind:?}: B records it");
        assert_eq!(d.answered(B), [kept, rejected], "{kind:?}: both versions");
    }
}

/// A turns its PDF into text with B's bytes and takes B's name. The third
/// device records the text A kept, not B's PDF.
#[test]
fn the_same_bytes_as_text_before_the_answer() {
    let mut d = devices(Kind::Pdf);
    d.renames(A, "order", "left", 100);
    d.writes(A, "left", TEXT, "a-text", 110);
    d.renames(B, "order", "right", 100);
    d.replaces(B, "right", TEXT.as_bytes(), "b-edit", 110);
    d.sends(A);
    d.sends(B);
    d.pulls(C, &NoLiveLeases);
    d.renames(A, "left", "right", 2_000);
    d.sends(A);
    d.pulls(C, &NoLiveLeases);
    d.pulls(A, &NoLiveLeases);
    d.answers(A, KeepCurrent, "answer");
    d.sends(A);
    d.pulls(C, &NoLiveLeases);
    assert_eq!(d.open()[C], 0, "A's answer settles it");
    let kept: String = d.stores[C]
        .read_with(|conn| {
            conn.query_row(
                "SELECT CASE chosen_from WHEN 'current' THEN current_content_kind \
                   ELSE incoming_content_kind END FROM conflicts WHERE status='resolved'",
                [],
                |row| row.get(0),
            )
        })
        .expect("the decision");
    assert_eq!(kept, "text", "C records it");
}

/// A edits its note and B only renames it, then B takes A's name too. The third
/// device keeps B's version, and A's entry still shows the edit A made.
#[test]
fn an_edit_turned_down_after_the_names_match() {
    let mut d = devices(Kind::Note);
    d.renames(A, "order", "left", 100);
    d.edits(A, "left", "Print 20.", "a-edit", 110);
    d.renames(B, "order", "right", 100);
    d.sends(A);
    d.sends(B);
    d.syncs();
    let edit = d.sides(A)[0].1.clone();
    d.renames(B, "right", "left", 2_410);
    d.sends(B);
    d.pulls(C, &NoLiveLeases);
    let kept = d.sides(C)[1].clone();
    assert_ne!(kept.1, edit, "C is asked about A's edit");
    d.answers(C, ApplyIncoming, "answer");
    d.syncs();
    assert_eq!(d.settled("after C answers"), kept);
    let shown = d.answered(A).map(|side| side.1);
    assert!(shown.contains(&edit), "A's entry shows its edit");
    assert_eq!(decisions(&d.stores[A]).pop(), Some(kept), "A records it");
}

/// A gives its note another name and then its own again. The question left on
/// the third device can still be answered.
#[test]
fn a_note_named_back_before_the_answer() {
    let mut d = renamed_apart(Kind::Note, A);
    d.renames(A, "left", "final", 2_000);
    d.renames(A, "final", "left", 2_100);
    d.syncs();
    let kept = d.sides(B)[1].clone();
    d.answers(B, ApplyIncoming, "b-answer");
    d.syncs();
    assert_eq!(d.open(), [0, 0, 1], "C is asked about the name in between");
    d.answers(C, KeepCurrent, "c-answer");
    d.syncs();
    assert_eq!(d.settled("after C answers"), kept);
}

/// The third device gives its file A's name before A's answer reaches it. There
/// is nothing left to ask, and the name it gave up is not recorded.
#[test]
fn the_kept_name_before_the_answer() {
    for kind in [Kind::Text, Kind::Note, Kind::Pdf] {
        let mut d = devices(kind);
        for (who, name) in [(A, "left"), (B, "right"), (C, "final")] {
            d.renames(who, "order", name, 100);
        }
        d.sends(B);
        d.pulls(C, &NoLiveLeases);
        d.answers(C, KeepCurrent, "c-answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        assert_eq!(d.sides(C)[1].0, kind.path("left"), "{kind:?}");
        d.renames(C, "final", "left", 2_600);
        d.pulls(A, &NoLiveLeases);
        let [kept, _] = d.sides(A);
        d.answers(A, KeepCurrent, "a-answer");
        d.sends(A);
        d.pulls(C, &NoLiveLeases);
        assert_eq!(d.open()[C], 0, "{kind:?}: C has the kept name");
        let last = decisions(&d.stores[C]).pop();
        assert_eq!(last, Some(kept), "{kind:?}: C records it");
    }
}

/// B edits its file and the edit travels before anyone answers. B's own
/// question still shows its file from before, so someone else answers.
fn an_edit_before_the_answer(kind: Kind) {
    the_next_answer_settles(kind, &[A, C], |d| {
        d.edits(B, "right", "Print 30.", "b-edit", 2_000)
    });
}

fn missed_edit(kind: Kind) {
    an_edit_the_answer_missed(kind, &["Print 30."]);
}

/// The first bytes again are still a version nobody reviewed.
fn missed_edit_and_back(kind: Kind) {
    let first = if kind == Kind::Pdf { "" } else { TEXT };
    an_edit_the_answer_missed(kind, &["Print 30.", first]);
}

macro_rules! for_each_kind {
    ($($case:ident => [$text:ident, $note:ident, $pdf:ident];)*) => {$(
        #[test]
        fn $text() { $case(Kind::Text); }
        #[test]
        fn $note() { $case(Kind::Note); }
        #[test]
        fn $pdf() { $case(Kind::Pdf); }
    )*};
}

for_each_kind! {
    one_answer_settles => [
        one_answer_settles_a_text_file,
        one_answer_settles_a_note,
        one_answer_settles_a_pdf
    ];
    both_keep_their_own_name => [
        both_keep_their_own_name_for_a_text_file,
        both_keep_their_own_name_for_a_note,
        both_keep_their_own_name_for_a_pdf
    ];
    both_take_the_other_name => [
        both_take_the_other_name_for_a_text_file,
        both_take_the_other_name_for_a_note,
        both_take_the_other_name_for_a_pdf
    ];
    an_earlier_edit_the_answer_missed => [
        an_earlier_edit_the_answer_missed_in_a_text_file,
        an_earlier_edit_the_answer_missed_in_a_note,
        an_earlier_edit_the_answer_missed_in_a_pdf
    ];
    missed_edit => [
        an_edit_the_answer_missed_in_a_text_file,
        an_edit_the_answer_missed_in_a_note,
        an_edit_the_answer_missed_in_a_pdf
    ];
    missed_edit_and_back => [
        an_edit_and_back_the_answer_missed_in_a_text_file,
        an_edit_and_back_the_answer_missed_in_a_note,
        an_edit_and_back_the_answer_missed_in_a_pdf
    ];
    a_third_edit_the_answer_missed => [
        a_third_edit_the_answer_missed_in_a_text_file,
        a_third_edit_the_answer_missed_in_a_note,
        a_third_edit_the_answer_missed_in_a_pdf
    ];
    two_edits_before_the_answer => [
        two_edits_before_the_answer_in_a_text_file,
        two_edits_before_the_answer_in_a_note,
        two_edits_before_the_answer_in_a_pdf
    ];
    an_edit_under_the_kept_name => [
        an_edit_under_the_kept_name_of_a_text_file,
        an_edit_under_the_kept_name_of_a_note,
        an_edit_under_the_kept_name_of_a_pdf
    ];
    a_name_the_answer_missed => [
        a_name_the_answer_missed_for_a_text_file,
        a_name_the_answer_missed_for_a_note,
        a_name_the_answer_missed_for_a_pdf
    ];
    the_kept_name_is_taken => [
        the_kept_name_is_taken_for_a_text_file,
        the_kept_name_is_taken_for_a_note,
        the_kept_name_is_taken_for_a_pdf
    ];
    a_new_name_before_the_answer => [
        a_new_name_before_the_answer_for_a_text_file,
        a_new_name_before_the_answer_for_a_note,
        a_new_name_before_the_answer_for_a_pdf
    ];
    an_edit_before_the_answer => [
        an_edit_before_the_answer_in_a_text_file,
        an_edit_before_the_answer_in_a_note,
        an_edit_before_the_answer_in_a_pdf
    ];
}

/// Text written from both sides keeps the name of the device that answers.
#[test]
fn a_merged_answer_settles() {
    for kind in [Kind::Text, Kind::Note] {
        let asked = renamed_apart(kind, A);
        for who in [A, B, C] {
            let mut d = asked.copy();
            let text = "Print both.".to_owned();
            d.answers(who, ResolveConflictKind::ApplyMerged { text }, "answer");
            d.syncs();
            let case = format!("{kind:?}, {} merges", ORIGINS[who]);
            let [(name, _), _] = asked.sides(who);
            let sha = dohc_engine_storage::hex_sha256(b"Print both.");
            assert_eq!(d.settled(&case), (name, sha), "{case}");
        }
    }
}

/// C edits its file, and B's side changes too, before A's merged text arrives.
/// C still gets to see that text.
#[test]
fn a_merged_answer_meets_other_edits() {
    let merged = dohc_engine_storage::hex_sha256(b"Print both.");
    for kind in [Kind::Text, Kind::Note] {
        for renamed in [false, true] {
            let case = format!("{kind:?}, B renames again: {renamed}");
            let mut d = renamed_apart(kind, A);
            d.edits(C, "left", "Print 36.", "c-edit", 2_000);
            if renamed {
                d.renames(B, "right", "final", 2_001);
            } else {
                d.edits(B, "right", "Print 30.", "b-edit", 2_001);
            }
            d.sends(B);
            d.pulls(C, &NoLiveLeases);
            let text = "Print both.".to_owned();
            d.answers(A, ResolveConflictKind::ApplyMerged { text }, "a-answer");
            d.sends(A);
            d.pulls(C, &NoLiveLeases);
            for when in ["at once", "after a sync"] {
                let shown: i64 = d.stores[C]
                    .read_with(|conn| {
                        conn.query_row(
                            "SELECT COUNT(*) FROM conflicts WHERE status='open' \
                               AND ?1 IN (current_blob_sha256,incoming_blob_sha256)",
                            [&merged],
                            |row| row.get(0),
                        )
                    })
                    .expect("open questions");
                assert_eq!(shown, 1, "{case}: C sees the merged text {when}");
                d.syncs();
            }
        }
    }
}

/// All three devices rename the file. B has answered about A's name and is
/// asked about C's when A's own answer arrives. It must not move B's file, and
/// B gets to see what A kept.
#[test]
fn an_answer_leaves_a_question_about_a_third_name_alone() {
    for kind in [Kind::Text, Kind::Note, Kind::Pdf] {
        for merges in [false, true] {
            if merges && kind == Kind::Pdf {
                continue;
            }
            let case = format!("{kind:?}, A merges: {merges}");
            let mut d = devices(kind);
            for (who, name) in [(A, "left"), (B, "right"), (C, "final")] {
                d.renames(who, "order", name, 100);
                if kind != Kind::Pdf {
                    d.edits(who, name, &format!("Print {who}."), name, 110);
                }
            }
            d.sends(A);
            d.pulls(B, &NoLiveLeases);
            d.sends(B);
            d.pulls(A, &NoLiveLeases);
            d.answers(B, KeepCurrent, "b-answer");
            d.sends(C);
            d.pulls(B, &NoLiveLeases);
            assert_eq!(
                d.sides(B).map(|side| side.0),
                ["right", "final"].map(|name| kind.path(name))
            );
            let answer = if merges {
                ResolveConflictKind::ApplyMerged {
                    text: "Print both.".into(),
                }
            } else {
                KeepCurrent
            };
            d.answers(A, answer, "a-answer");
            d.sends(A);
            d.pulls(B, &NoLiveLeases);

            let file = |who: usize| {
                let mut held = files(&d.stores[who])
                    .into_iter()
                    .filter(|file| file.1 == FILE);
                let (path, _, content, named, _) = held.next().expect("the file");
                assert_eq!(named, path, "{case}: one name");
                (path, content)
            };
            assert_eq!(file(B).0, kind.path("right"), "{case}: B keeps its choice");
            let asked = d.stores[B]
                .read_with(|conn| {
                    conn.prepare(
                        "SELECT incoming_path,COALESCE(incoming_blob_sha256,incoming_binary_sha256) \
                         FROM conflicts WHERE status='open' ORDER BY incoming_path",
                    )?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<Vec<(String, String)>, _>>()
                })
                .expect("open questions");
            assert!(
                asked.contains(&file(A)),
                "{case}: B sees A's file: {asked:?}"
            );
            assert_eq!(
                asked.len(),
                2,
                "{case}: B is still asked about C's: {asked:?}"
            );
        }
    }
}

/// A and B answer against each other, and then again. Whoever loses the second
/// time gives up its name for the file.
#[test]
fn answers_that_cross_twice_leave_one_name() {
    let mut asked = renamed_apart(Kind::Note, A);
    asked.edits(A, "left", "Print 36.", "a-edit", 2_000);
    asked.edits(B, "right", "Print 30.", "b-edit", 2_000);
    asked.syncs();
    for first in [KeepCurrent, ApplyIncoming] {
        let mut d = asked.copy();
        for (who, moment) in [(A, "a-first"), (B, "b-first")] {
            d.answers(who, first.clone(), moment);
        }
        d.syncs();
        let chosen = [A, B].map(|who| d.sides(who)[1].0.clone());
        for (who, moment) in [(A, "a-second"), (B, "b-second")] {
            d.answers(who, ApplyIncoming, moment);
        }
        d.syncs();
        assert_eq!(d.open(), [0, 0, 0], "{first:?}");
        let held = d.stores.each_ref().map(|store| {
            let (path, _, content, named, note) = files(store)
                .into_iter()
                .find(|file| file.1 == FILE)
                .expect("the file");
            assert_eq!(named, path, "{first:?}: one name");
            assert_eq!(note.as_ref(), Some(&path), "{first:?}: the live note");
            (path, content)
        });
        assert_eq!(held[0], held[1], "{first:?}");
        assert_eq!(held[0], held[2], "{first:?}");
        let kept = &held[0].0;
        let lost = [A, B].into_iter().find(|who| chosen[*who] != *kept);
        let lost = lost.expect("one answer lost");
        let expected = [("delete", &chosen[lost]), ("write", kept)]
            .map(|(operation, path)| (operation.to_owned(), path.clone()));
        assert_eq!(last_disk_changes(&d.stores[lost]), expected, "{first:?}");
    }
}

/// What the last change from another device does to this device's folder.
fn last_disk_changes(store: &EngineStore) -> Vec<(String, String)> {
    let changes: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT payload_hash FROM engine_requests WHERE kind='sync-materialization' \
                 ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
        })
        .expect("a change on disk");
    serde_json::from_str::<Vec<serde_json::Value>>(&changes)
        .expect("changes")
        .iter()
        .map(|change| {
            let field = |name: &str| change[name].as_str().expect("a change").to_owned();
            (field("operation"), field("path"))
        })
        .collect()
}

/// A answers twice, and B names its file a third time before the second answer.
/// The third device hears of the name first, so it still asks about it.
#[test]
fn a_second_answer_misses_a_name() {
    for answer in [KeepCurrent, ApplyIncoming] {
        let mut d = renamed_apart(Kind::Note, A);
        d.edits(B, "right", "Print 30.", "b-edit", 2_000);
        d.sends(B);
        d.answers(A, KeepCurrent, "a-answer");
        d.syncs();
        d.answers(A, answer.clone(), "a-again");
        d.renames(B, "right", "final", 2_500);
        d.sends(B);
        d.pulls(C, &NoLiveLeases);
        d.syncs();
        assert_eq!(d.open()[1..], [1, 1], "{answer:?}: B and C are asked once");
        let sides = d.sides(C);
        assert_eq!(sides[1].0, "final.md", "{answer:?}: about B's name");
        assert_eq!(
            file(&d, C).as_ref(),
            Some(&sides[0]),
            "{answer:?}: as C has it"
        );
        for (last, kept) in [KeepCurrent, ApplyIncoming].into_iter().zip(sides) {
            let case = format!("{answer:?}, then C {last:?}");
            let mut d = d.copy();
            d.answers(C, last, "c-answer");
            d.syncs();
            assert_eq!(d.open()[C], 0, "{case}");
            assert_eq!(file(&d, C), Some(kept), "{case}");
        }
    }
}

/// Three devices with a live note may be asked once more here.
#[test]
fn an_edit_while_asked_again_in_a_text_file() {
    an_edit_while_asked_again(Kind::Text);
}

#[test]
fn an_edit_while_asked_again_in_a_pdf() {
    an_edit_while_asked_again(Kind::Pdf);
}

/// Nobody's question shows typing that no file holds. Whoever answers, every
/// device keeps it as a recovered copy.
#[test]
fn an_answer_keeps_typing_nobody_saved() {
    let typed = dohc_engine_storage::hex_sha256(format!("Not saved. {TEXT}").as_bytes());
    let mut asked = renamed_apart(Kind::Note, A);
    asked.b_types("right", "Not saved. ");
    asked.syncs();
    asked.copies = 1;
    for who in [A, B, C] {
        for (answer, kept) in [KeepCurrent, ApplyIncoming]
            .into_iter()
            .zip(asked.sides(who))
        {
            let case = format!("{} {answer:?}", ORIGINS[who]);
            let mut d = asked.copy();
            d.answers(who, answer, "answer");
            d.syncs();
            assert_eq!(d.settled(&case), kept, "{case}");
            let held = files(&d.stores[A]).into_iter().any(|file| file.2 == typed);
            assert!(held, "{case}: the typing");
        }
    }
}

/// Open history starts on another device as someone answers. The text is the
/// same, so the answer still settles it.
#[test]
fn an_answer_crosses_new_history() {
    let asked = renamed_apart(Kind::Text, A);
    for who in [A, B, C] {
        for (answer, kept) in [KeepCurrent, ApplyIncoming]
            .into_iter()
            .zip(asked.sides(who))
        {
            let case = format!("{} {answer:?}", ORIGINS[who]);
            let mut d = asked.copy();
            d.answers(who, answer, "answer");
            d.starts_history(if who == B { "left" } else { "right" });
            d.syncs();
            assert_eq!(d.settled(&case), kept, "{case}");
        }
    }
}

/// The answer waits while B has the note open, then settles.
#[test]
fn an_answer_waits_for_an_open_note() {
    let mut d = renamed_apart(Kind::Note, A);
    let before = files(&d.stores[B]);
    d.answers(A, KeepCurrent, "answer");
    d.sends(A);
    d.pulls(B, &AlwaysLive);
    assert_eq!(d.open()[B], 1, "the answer waits");
    assert_eq!(files(&d.stores[B]), before);
    d.syncs();
    d.settled_as("left", "after B closes the note");
}
