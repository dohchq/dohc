use super::*;

const PATH: &str = "notes/late.md";
const CLAIM: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const FIRST: &str = "# Late\n\nTyped before.\n";
const SECOND: &str = "# Late\n\nTyped before.\n\nTyped after.\n";

fn replica(origin: &str) -> (ScratchDir, EngineStore) {
    let (scratch, _path, mut store) = open_store();
    seed_replication_version(&mut store, "main", "main");
    adopt_join_identity(
        &mut store, "ws", origin, "epoch-1", "stream-1", 1_000, &NoFaults,
    )
    .expect("identity");
    journal_local_replication_op(
        &mut store,
        "ws",
        origin,
        "epoch-1",
        "stream-1",
        "probe.local",
        &json!({}),
        1_000,
        &NoFaults,
    )
    .expect("probe");
    seed_text_head(&mut store, "late", PATH, "# Late\n");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                 VALUES ('ws',?1,-1)",
                [origin],
            )
            .map_err(SyncError::persist)
        })
        .expect("push lane");
    (scratch, store)
}

fn author(name: &str) -> String {
    json!([{"kind": "human", "humanId": name, "humanName": name}]).to_string()
}

fn recover(store: &mut EngineStore, content: &str, previous: &str, state: &str, by: &str) {
    let key = dohc_engine_collab::DocKey::new("ws", "main", "late").expect("key");
    store
        .write_with(&NoFaults, |tx| {
            crate::ydoc_recovery::recover_inactive_projection_in_tx(
                tx,
                &key,
                PATH,
                CLAIM,
                content,
                Some(&dohc_engine_storage::hex_sha256(previous.as_bytes())),
                state,
                Some(&author(by)),
                2_000,
                None,
            )
        })
        .expect("recover");
}

fn recovered_twice(origin: &str, by: &str) -> (ScratchDir, EngineStore) {
    let (scratch, mut store) = replica(origin);
    recover(&mut store, FIRST, "", "state-1", by);
    recover(&mut store, SECOND, FIRST, "state-2", by);
    (scratch, store)
}

fn moments(store: &EngineStore) -> Vec<String> {
    store
        .read_with(|conn| {
            let mut statement = conn
                .prepare(
                    "SELECT moment_id||'|'||object_id||'|'||path||'|'||COALESCE(author_json,'') \
                     FROM moments WHERE moment_id GLOB 'ydoc-*recovery-*' ORDER BY moment_order",
                )
                .map_err(SyncError::corrupt)?;
            statement
                .query_map([], |row| row.get(0))
                .map_err(SyncError::corrupt)?
                .collect::<Result<Vec<String>, _>>()
                .map_err(SyncError::corrupt)
        })
        .expect("moments")
}

fn served(from: &EngineStore, origin: &str, to: &mut EngineStore) -> Vec<ReplicationEnvelope> {
    let mut ops = list_replication_ops(from, "ws", origin, -1, 10).expect("served ops");
    assert_eq!(
        ops.iter().map(|op| op.op_kind.as_str()).collect::<Vec<_>>(),
        ["probe.local", "moment.append", "moment.append"]
    );
    let probe = ops.remove(0);
    apply_envelope_with(to, &probe, &NoFaults, insert_probe).expect("probe");
    ops
}

fn receive(
    store: &mut EngineStore,
    op: &ReplicationEnvelope,
) -> Result<ApplyOutcome<i64>, SyncError> {
    apply_moment_envelope(
        store,
        op,
        &NoFaults,
        &NoLiveLeases,
        &dohc_engine_collab::live_update_application::ReleasedTails::default(),
    )
}

#[test]
fn two_replicas_that_recover_the_same_edits_take_each_others_copies() {
    let (_a_scratch, device_a) = recovered_twice("device-a", "owner");
    let (_b_scratch, mut server_copy) = recovered_twice("server-copy", "service");
    let ids = |store: &EngineStore| {
        moments(store)
            .iter()
            .map(|row| row.split('|').take(3).collect::<Vec<_>>().join("|"))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&device_a),
        ids(&server_copy),
        "both replicas recover alike"
    );
    assert!(ids(&device_a)[0].starts_with("ydoc-recovery-moment-"));
    assert!(ids(&device_a)[1].starts_with("ydoc-inactive-recovery-"));
    let before = moments(&server_copy);

    for op in served(&device_a, "device-a", &mut server_copy) {
        let applied = receive(&mut server_copy, &op).expect("the same recovery is no collision");
        assert!(
            matches!(applied.primary, ApplyDisposition::Applied(_)),
            "{op:?}"
        );
    }
    assert_eq!(
        moments(&server_copy),
        before,
        "the stored copies keep their own authors and add no history"
    );
}

#[test]
fn a_copy_from_an_older_build_stays_its_own_file_beside_a_short_named_one() {
    use super::recovery_names::{OldCopy, old_name, short_name, write_old_copy};
    let (_old_scratch, mut old_build) = replica("device-a");
    let lineage = dohc_engine_storage::hex_sha256(format!("ws\0main\0late\0{CLAIM}").as_bytes());
    old_build
        .write_with(&NoFaults, |tx| {
            write_old_copy(
                tx,
                &OldCopy {
                    object_id: "late",
                    original_path: PATH,
                    claim: CLAIM,
                    text: FIRST,
                    origin: "sync",
                    summary: "Recovered from notes/late.md after this file was created on two machines.",
                    correlation: &format!("ydoc-inactive-recovery:{lineage}"),
                    author: Some(&author("owner")),
                    moved: false,
                },
            )
        })
        .expect("the older build's copy");
    // Later typing continues the long-named copy where it is.
    recover(&mut old_build, SECOND, FIRST, "state-2", "owner");
    let (_new_scratch, mut new_build) = recovered_twice("server-copy", "service");

    for op in served(&old_build, "device-a", &mut new_build) {
        let applied = receive(&mut new_build, &op).expect("the older build's copy");
        assert!(
            matches!(applied.primary, ApplyDisposition::Applied(_)),
            "{op:?}"
        );
    }
    let (files, aliases, conflicts): (Vec<(String, String)>, i64, i64) = new_build
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT s.path,b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                 WHERE s.path<>?1 ORDER BY s.path",
            )?;
            let files = statement
                .query_map([PATH], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, rusqlite::Error>>()?;
            Ok::<_, rusqlite::Error>((
                files,
                conn.query_row(
                    "SELECT COUNT(*) FROM path_aliases WHERE path<>?1",
                    [PATH],
                    |row| row.get(0),
                )?,
                conn.query_row("SELECT COUNT(*) FROM conflicts", [], |row| row.get(0))?,
            ))
        })
        .expect("files");
    let mut expected = [
        (old_name(PATH, CLAIM, FIRST), SECOND.to_owned()),
        (short_name(PATH, CLAIM, FIRST), SECOND.to_owned()),
    ];
    expected.sort();
    assert_eq!(files, expected);
    assert_eq!((aliases, conflicts), (2, 0));
}
