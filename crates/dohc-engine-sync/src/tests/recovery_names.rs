use super::*;
use crate::ydoc_recovery::{
    RecoveryEnvelopeBinding, recover_lineage_in_tx, recover_unsettled_local_in_tx,
};
use dohc_engine_collab::DocKey;
use dohc_engine_storage::{FaultInjector, Preimage, hex_sha256};
use std::path::PathBuf;

const PATH: &str = "notes/plan.md";
const KEPT: &str = "# Plan\n\nKept draft.\n";
const PERSON: &str = "# My own file\n";
const AUTHOR: &str = r#"[{"kind":"human","humanId":"ana","humanName":"Ana"}]"#;

/// Which record finds the copy again: a relay decision row, or the copy's own
/// moment for text only this computer held.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Relay,
    Local,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Build {
    Old,
    /// The old build, after it moved the copy once. It dropped the author from
    /// the moved copy and kept it on the decision.
    OldMoved,
    Current,
}

/// What a build that wrote 64-hex names stored for a copy of `text`.
pub(super) struct OldCopy<'a> {
    pub object_id: &'a str,
    pub original_path: &'a str,
    pub claim: &'a str,
    pub text: &'a str,
    pub origin: &'a str,
    pub summary: &'a str,
    pub correlation: &'a str,
    pub author: Option<&'a str>,
    /// Whether the old build had moved the copy to its second name.
    pub moved: bool,
}

pub(super) fn old_name(original_path: &str, claim: &str, text: &str) -> String {
    let stem = original_path.strip_suffix(".md").expect("markdown note");
    let projection = hex_sha256(text.as_bytes());
    format!("{stem} (recovered {} {projection}).md", &claim[..8])
}

pub(super) fn short_name(original_path: &str, claim: &str, text: &str) -> String {
    let stem = original_path.strip_suffix(".md").expect("markdown note");
    let projection = hex_sha256(text.as_bytes());
    let tag = hex_sha256(format!("ydoc-recovery-tag:v1\0{claim}\0{projection}").as_bytes());
    format!("{stem} (recovered {}).md", &tag[..4])
}

/// Write the copy as the old build did, giving its object and moment ids.
pub(super) fn write_old_copy(
    tx: &rusqlite::Transaction<'_>,
    copy: &OldCopy<'_>,
) -> Result<(String, String), SyncError> {
    let mut path = old_name(copy.original_path, copy.claim, copy.text);
    let mut identity = format!(
        "ydoc-recovery:v2\0ws\0main\0{}\0{}\0{}\0{}",
        copy.object_id,
        copy.original_path,
        copy.claim,
        hex_sha256(copy.text.as_bytes())
    );
    if copy.moved {
        path = numbered(&path, 2);
        identity.push('\0');
        identity.push('1');
    }
    let digest = hex_sha256(identity.as_bytes());
    let object_id = format!("ydoc-recovery-object-{digest}");
    let moment_id = format!("ydoc-recovery-moment-{digest}");
    let domain = |error: dohc_engine_domain::DomainError| {
        SyncError::corrupt(std::io::Error::other(error.to_string()))
    };
    let result = dohc_engine_domain::write_text_in_tx(
        tx,
        &dohc_engine_domain::WriteText {
            workspace_id: "ws".to_owned(),
            version_id: "main".to_owned(),
            object_id: object_id.clone(),
            path,
            text: copy.text.to_owned(),
            moment_id: moment_id.clone(),
            metadata_origin: copy.origin.to_owned(),
            metadata_summary: Some(copy.summary.to_owned()),
            metadata_correlation_id: Some(copy.correlation.to_owned()),
            author_json: copy.author.map(str::to_owned),
            now_ms: 1_200,
            request_id: None,
        },
    )
    .map_err(domain)?;
    dohc_engine_domain::enqueue_write(tx, &result, Preimage::Absent, "sync").map_err(domain)?;
    if crate::journal::workspace_journals_file_moments_in_tx(tx, "ws")? {
        crate::outbound::journal_moment_append_in_tx(tx, "ws", &moment_id)?;
    }
    Ok((object_id, moment_id))
}

struct Device {
    kind: Kind,
    losing: String,
    winning: String,
    engine: EngineStore,
    database: PathBuf,
    _scratch: ScratchDir,
}

impl Device {
    fn new(kind: Kind) -> Self {
        let (scratch, database, mut engine) = open_store();
        VersionedTextStore::new(&mut engine)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .expect("main version");
        seed_text_head(&mut engine, "note", PATH, "# Plan\n");
        let losing = engine.put_binary_blob(b"losing lineage").expect("losing");
        let winning = engine.put_binary_blob(b"winning lineage").expect("winning");
        Self {
            kind,
            losing,
            winning,
            engine,
            database,
            _scratch: scratch,
        }
    }

    fn restart(self) -> Self {
        let Self {
            kind,
            losing,
            winning,
            engine,
            database,
            _scratch,
        } = self;
        drop(engine);
        let engine = EngineStore::open(&database, 1_300).expect("restart");
        Self {
            kind,
            losing,
            winning,
            engine,
            database,
            _scratch,
        }
    }

    /// Recover the kept text, or run the same recovery again.
    fn recover(&mut self, faults: &dyn FaultInjector) -> TxnOutcome<()> {
        let key = DocKey::new("ws", "main", "note").expect("key");
        let (kind, losing, winning) = (self.kind, self.losing.clone(), self.winning.clone());
        self.engine
            .write_with(faults, |tx| {
                match kind {
                    Kind::Relay => {
                        recover_lineage_in_tx(
                            tx,
                            &key,
                            PATH,
                            RecoveryEnvelopeBinding {
                                content_kind: "plaintext",
                                update_blob_sha256: &winning,
                                lineage_claim_id: &winning,
                                is_base_state: true,
                            },
                            &losing,
                            KEPT,
                            Some(AUTHOR),
                            "winner",
                            0,
                            1_200,
                            None,
                        )?;
                    }
                    Kind::Local => {
                        recover_unsettled_local_in_tx(
                            tx,
                            &key,
                            Some(&losing),
                            PATH,
                            KEPT,
                            Some(AUTHOR),
                            1_200,
                        )?;
                    }
                }
                Ok::<_, SyncError>(())
            })
            .expect("recover")
    }

    fn recover_in_old_build(&mut self, moved: bool) {
        let (kind, losing, winning) = (self.kind, self.losing.clone(), self.winning.clone());
        let (origin, summary, correlation) = match kind {
            Kind::Relay => (
                "sync",
                "Recovered from notes/plan.md after this file was created on two machines.",
                format!("ydoc-recovery:v1:{losing}"),
            ),
            Kind::Local => (
                "ydoc",
                "Recovered unsaved edits from notes/plan.md after a later write changed the file.",
                format!("ydoc-local-recovery:v1:{losing}"),
            ),
        };
        self.engine
            .write_with(&NoFaults, |tx| {
                let (object_id, moment_id) = write_old_copy(
                    tx,
                    &OldCopy {
                        object_id: "note",
                        original_path: PATH,
                        claim: &losing,
                        text: KEPT,
                        origin,
                        summary,
                        correlation: &correlation,
                        author: (!moved).then_some(AUTHOR),
                        moved,
                    },
                )?;
                if kind == Kind::Relay {
                    let first = old_name(PATH, &losing, KEPT);
                    let path = if moved { numbered(&first, 2) } else { first };
                    tx.execute(
                        "INSERT INTO ydoc_recovery_decisions (
                             workspace_id,origin_id,origin_seq,version_id,object_id,original_path,
                             incoming_content_kind,incoming_update_blob_sha256,
                             incoming_lineage_claim_id,incoming_is_base_state,losing_claim_id,
                             recovered_path,recovery_collision_ordinal,recovery_object_id,
                             recovery_moment_id,recorded_at_ms,recovery_author_json
                         ) VALUES ('ws','winner',0,'main','note',?1,'plaintext',?2,?2,1,?3,?4,
                                   ?8,?5,?6,1200,?7)",
                        params![
                            PATH,
                            winning,
                            losing,
                            path,
                            object_id,
                            moment_id,
                            AUTHOR,
                            if moved { "1" } else { "0" }
                        ],
                    )
                    .map_err(SyncError::persist)?;
                }
                Ok::<_, SyncError>(())
            })
            .expect("old build's copy");
    }

    fn repair(&mut self) -> Vec<String> {
        repair_conflicted_ydoc_recoveries(&mut self.engine, "ws", &NoFaults)
            .expect("repair")
            .into_iter()
            .map(|copy| copy.path)
            .collect()
    }

    /// The write of the copy finds a file another program just made at its
    /// name, and capture records that file the first time it sees it.
    fn occupy(&mut self, path: &str) {
        self.engine
            .write_with(&NoFaults, |tx| {
                let changed = tx
                    .execute(
                        "UPDATE materialization_jobs SET status='conflict'
                          WHERE target_path=?1 AND status='pending'",
                        [path],
                    )
                    .map_err(SyncError::persist)?;
                assert_eq!(changed, 1, "one refused write at {path}");
                dohc_engine_domain::capture_ingest_in_tx(
                    tx,
                    &dohc_engine_domain::CaptureIngest {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        path: path.to_owned(),
                        text: PERSON.to_owned(),
                        metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2_100,
                        request_id: None,
                        claim_foreign_head: false,
                    },
                )
                .map_err(|error| SyncError::corrupt(std::io::Error::other(error.to_string())))?;
                Ok::<_, SyncError>(())
            })
            .expect("capture the person's file");
    }

    /// Every file but the note, as `path`, `text` and whether the recovery
    /// made it.
    fn files(&self) -> Vec<(String, String, bool)> {
        self.engine
            .read_with(|conn| {
                let mut statement = conn.prepare(
                    "SELECT s.path,b.text,s.latest_moment_id GLOB 'ydoc-recovery-moment-*'
                       FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256
                      WHERE s.workspace_id='ws' AND s.path<>?1 ORDER BY s.path",
                )?;
                statement
                    .query_map([PATH], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<Result<Vec<_>, rusqlite::Error>>()
            })
            .expect("files")
    }

    fn author_at(&self, path: &str) -> Option<String> {
        self.engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT m.author_json FROM snapshots s
                       JOIN moments m ON m.workspace_id=s.workspace_id
                        AND m.moment_id=s.latest_moment_id
                      WHERE s.workspace_id='ws' AND s.path=?1",
                    [path],
                    |row| row.get(0),
                )
            })
            .expect("author")
    }
}

fn kept(path: &str) -> (String, String, bool) {
    (path.to_owned(), KEPT.to_owned(), true)
}

fn persons(path: &str) -> (String, String, bool) {
    (path.to_owned(), PERSON.to_owned(), false)
}

pub(super) fn numbered(path: &str, number: u32) -> String {
    format!("{} {number}).md", path.strip_suffix(").md").expect("copy"))
}

fn one_copy_survives_every_interruption(kind: Kind, builds: &[Build]) {
    for &build in builds {
        for point in [
            FaultPoint::StorageAfterCommitBeforeAck,
            FaultPoint::StorageBeforePersist,
        ] {
            let context = format!("{kind:?} {build:?} {point:?}");
            let mut device = Device::new(kind);
            let short = short_name(PATH, &device.losing, KEPT);
            let first = match build {
                Build::Old => {
                    device.recover_in_old_build(false);
                    old_name(PATH, &device.losing, KEPT)
                }
                Build::OldMoved => {
                    device.recover_in_old_build(true);
                    numbered(&old_name(PATH, &device.losing, KEPT), 2)
                }
                Build::Current => {
                    let fault = ScriptedFaults::crash_at(point);
                    assert!(
                        matches!(device.recover(fault.as_ref()), TxnOutcome::Crashed { .. }),
                        "{context}"
                    );
                    short.clone()
                }
            };
            device = device.restart();
            // The recovery runs again after the restart.
            device.recover(&NoFaults);
            assert_eq!(device.files(), [kept(&first)], "{context}");
            assert_eq!(device.repair(), [first.as_str()], "{context}");

            device.occupy(&first);
            let fault = ScriptedFaults::crash_at(point);
            let crashed =
                repair_conflicted_ydoc_recoveries(&mut device.engine, "ws", fault.as_ref());
            assert!(matches!(crashed, Err(SyncError::FaultCrash)), "{context}");
            device = device.restart();
            let moved = match build {
                Build::Old | Build::OldMoved => short,
                Build::Current => numbered(&short, 2),
            };
            for _ in 0..2 {
                assert_eq!(device.repair(), [moved.as_str()], "{context}");
                device.recover(&NoFaults);
            }
            let mut expected = [persons(&first), kept(&moved)];
            expected.sort();
            assert_eq!(device.files(), expected, "{context}");
            assert_eq!(
                device.author_at(&moved).as_deref(),
                Some(AUTHOR),
                "{context}"
            );
        }
    }
}

#[test]
fn a_relay_recovery_interrupted_around_its_commits_keeps_one_copy() {
    one_copy_survives_every_interruption(
        Kind::Relay,
        &[Build::Old, Build::OldMoved, Build::Current],
    );
}

#[test]
fn a_local_recovery_interrupted_around_its_commits_keeps_one_copy() {
    one_copy_survives_every_interruption(Kind::Local, &[Build::Old, Build::Current]);
}

#[test]
fn a_persons_file_with_a_recovered_name_is_never_taken_for_the_copy() {
    for kind in [Kind::Relay, Kind::Local] {
        let mut device = Device::new(kind);
        let short = short_name(PATH, &device.losing, KEPT);
        // One holds the very name the copy would take, and the very text.
        seed_text_head(&mut device.engine, "mine", &short, KEPT);
        seed_text_head(
            &mut device.engine,
            "other",
            "notes/plan (recovered).md",
            PERSON,
        );
        let copy = numbered(&short, 2);
        let mut expected = [
            (short.clone(), KEPT.to_owned(), false),
            kept(&copy),
            persons("notes/plan (recovered).md"),
        ];
        expected.sort();
        for _ in 0..2 {
            device.recover(&NoFaults);
            assert_eq!(device.repair(), [copy.as_str()], "{kind:?}");
            assert_eq!(device.files(), expected, "{kind:?}");
        }
    }
}

#[test]
fn a_relay_copy_whose_name_and_ids_come_from_different_builds_is_refused() {
    for build in [Build::Old, Build::Current] {
        let mut device = Device::new(Kind::Relay);
        let long = old_name(PATH, &device.losing, KEPT);
        let short = short_name(PATH, &device.losing, KEPT);
        let other = if build == Build::Old {
            device.recover_in_old_build(false);
            short
        } else {
            device.recover(&NoFaults);
            long
        };
        device
            .engine
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_recovery_decisions SET recovered_path=?1",
                    [&other],
                )
                .map_err(SyncError::persist)
            })
            .expect("change the name alone");
        assert!(
            matches!(
                repair_conflicted_ydoc_recoveries(&mut device.engine, "ws", &NoFaults),
                Err(SyncError::CoordinateDiverged)
            ),
            "{build:?}"
        );
    }
}

#[test]
fn a_name_that_already_holds_the_marker_is_read_back_at_the_right_place() {
    let losing = hex_sha256(b"losing lineage");
    let tagged = short_name("v1.md", &losing, KEPT);
    let marker = &tagged["v1".len()..tagged.len() - ".md".len()];
    let with = |number: u32| marker.replace(')', &format!(" {number})"));
    // Everything after a name's last dot is its extension.
    let kept_extension = format!("notes/v1.0{}", with(7));
    let long_extension = format!("notes/v1{}.0.{}", with(7), "\u{754c}".repeat(80));
    for (original, taken, copy) in [
        (
            &kept_extension,
            format!("notes/v1{marker}.0{}", with(7)),
            format!("notes/v1{}.0{}", with(2), with(7)),
        ),
        // This extension leaves no room for the marker, so the copy drops it.
        (
            &long_extension,
            format!("notes/v1{}.0{marker}", with(7)),
            format!("notes/v1{}.0{}", with(7), with(2)),
        ),
    ] {
        let mut device = Device::new(Kind::Relay);
        assert_eq!(device.losing, losing);
        seed_text_head(&mut device.engine, "mine", &taken, PERSON);
        let key = DocKey::new("ws", "main", "note").expect("key");
        let winning = device.winning.clone();
        let made = device
            .engine
            .write_with(&NoFaults, |tx| {
                recover_lineage_in_tx(
                    tx,
                    &key,
                    original,
                    RecoveryEnvelopeBinding {
                        content_kind: "plaintext",
                        update_blob_sha256: &winning,
                        lineage_claim_id: &winning,
                        is_base_state: true,
                    },
                    &losing,
                    KEPT,
                    Some(AUTHOR),
                    "winner",
                    0,
                    1_200,
                    None,
                )
            })
            .expect("recover");
        assert!(matches!(made, TxnOutcome::Committed(made) if made.path == copy));
        assert_eq!(device.repair(), [copy.as_str()]);
    }
}

#[test]
fn a_copy_returns_after_the_file_in_its_place_is_deleted_before_repair() {
    for kind in [Kind::Relay, Kind::Local] {
        let mut device = Device::new(kind);
        let short = short_name(PATH, &device.losing, KEPT);
        device.recover(&NoFaults);
        device.occupy(&short);
        // dohc stops before repair, and the other file is deleted meanwhile.
        device = device.restart();
        device
            .engine
            .write_with(&NoFaults, |tx| {
                dohc_engine_domain::capture_retire_in_tx(
                    tx,
                    &dohc_engine_domain::CaptureRetire {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        path: short.clone(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        now_ms: 2_200,
                        request_id: None,
                        only_if_text_head: false,
                        only_if_capture_origin: true,
                        allow_ydoc_origin: true,
                    },
                )
                .map_err(|error| SyncError::corrupt(std::io::Error::other(error.to_string())))
            })
            .expect("capture the deletion");
        assert_eq!(device.files(), [], "{kind:?}");
        for _ in 0..2 {
            assert_eq!(device.repair(), [short.as_str()], "{kind:?}");
            device.recover(&NoFaults);
            assert_eq!(device.files(), [kept(&short)], "{kind:?}");
        }
    }
}

#[test]
fn a_copy_the_person_deleted_stays_deleted() {
    for kind in [Kind::Relay, Kind::Local] {
        let mut device = Device::new(kind);
        let short = short_name(PATH, &device.losing, KEPT);
        device.recover(&NoFaults);
        device
            .engine
            .write_with(&NoFaults, |tx| {
                // The copy's write was refused, and nobody recorded why.
                tx.execute(
                    "UPDATE materialization_jobs SET status='conflict'
                      WHERE target_path=?1 AND status='pending'",
                    [&short],
                )
                .map_err(SyncError::persist)?;
                dohc_engine_domain::delete_text_in_tx(
                    tx,
                    &dohc_engine_domain::DeleteTextFile {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        path: short.clone(),
                        moment_id: "person-delete".to_owned(),
                        request_id: None,
                        metadata_origin: "api".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2_200,
                    },
                )
                .map_err(|error| SyncError::corrupt(std::io::Error::other(error.to_string())))?;
                Ok::<_, SyncError>(())
            })
            .expect("delete the copy");
        device.recover(&NoFaults);
        assert_eq!(device.repair(), [""; 0], "{kind:?}");
        assert_eq!(device.files(), [], "{kind:?}");
    }
}
