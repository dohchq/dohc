use super::*;
use dohc_engine_collab::{DocKey, LocalAppend, WriterDocCache, Ydoc};

const PATH: &str = "notes/projection.txt";

struct Fixture {
    store: EngineStore,
    cache: WriterDocCache,
    key: DocKey,
    doc: Ydoc,
    base_sha: String,
    _scratch: ScratchDir,
}

fn fixture() -> Fixture {
    fixture_joined(false)
}

fn fixture_joined(joined: bool) -> Fixture {
    let (scratch, _path, mut store) = open_store();
    seed_replication_version(&mut store, "main", "main");
    if joined {
        adopt_join_identity(
            &mut store, "ws", "local", "epoch-1", "stream-1", 1, &NoFaults,
        )
        .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO sync_relay_push_state VALUES ('ws','local',-1)",
                    [],
                )
                .map_err(SyncError::persist)
            })
            .unwrap();
    }
    let doc = Ydoc::wire();
    let base_sha = store.put_binary_blob(&doc.encode_full_state()).unwrap();
    let key = DocKey::new("ws", "main", "projection-object").unwrap();
    let base = envelope(
        "projection-peer",
        0,
        "ydoc.update",
        json!({
            "versionId":"main", "objectId":key.object_id, "path":PATH,
            "contentKind":"plaintext", "updateBlobSha256":base_sha,
            "lineageClaimId":base_sha, "isBaseState":true,
        }),
    );
    let mut cache = WriterDocCache::new();
    assert!(matches!(
        apply_ydoc_envelope(&mut store, &mut cache, &base, &NoFaults, &NoLiveLeases)
            .unwrap()
            .primary,
        ApplyDisposition::Applied(_)
    ));
    Fixture {
        store,
        cache,
        key,
        doc,
        base_sha,
        _scratch: scratch,
    }
}

fn remote(f: &mut Fixture, seq: i64, bytes: &[u8], live: bool, named: bool) {
    let sha = f.store.put_binary_blob(bytes).unwrap();
    let mut op = envelope(
        "projection-peer",
        seq,
        "ydoc.update",
        json!({
            "versionId":"main", "objectId":f.key.object_id, "path":PATH,
            "contentKind":"plaintext", "updateBlobSha256":sha,
            "lineageClaimId":f.base_sha, "isBaseState":false,
        }),
    );
    if named {
        op.payload["actorOriginId"] = json!("typist");
        op.payload["attribution"] = json!({"actorKind":"human", "depth":0});
    }
    let leases: &dyn LeaseProbe = if live { &AlwaysLive } else { &NoLiveLeases };
    assert!(matches!(
        apply_ydoc_envelope(&mut f.store, &mut f.cache, &op, &NoFaults, leases)
            .unwrap()
            .primary,
        ApplyDisposition::Applied(_)
    ));
}

#[test]
fn a_pulled_edit_over_the_owners_unsaved_edit_of_a_stopped_note_sends_the_owners_save() {
    for (stopped, deferred, owner) in [
        (false, false, true),
        (true, false, true),
        (false, true, true),
        (true, true, true),
        (true, false, false),
        (true, true, false),
    ] {
        let mut f = fixture_joined(true);
        if stopped {
            f.store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO owner_live_stops VALUES ('ws','main',?1,'','released','{}',1,1,NULL)",
                        [&f.key.object_id],
                    )
                    .map_err(SyncError::persist)
                })
                .unwrap();
        }
        if owner {
            let doc = dohc_engine_collab::load_persisted(&f.store, &f.key)
                .unwrap()
                .unwrap()
                .doc;
            dohc_engine_collab::record_local_update(
                &mut f.store,
                &mut f.cache,
                &f.key,
                &doc.plaintext_insert(0, "owner"),
                LocalAppend::default(),
                &NoFaults,
                2000,
                |_, _, _| Ok(()),
            )
            .unwrap();
        }
        let update = f.doc.plaintext_insert(0, "link");
        remote(&mut f, 1, &update, deferred, false);
        if deferred {
            assert_eq!(
                drain_deferred_ydoc_for_key(&mut f.store, &mut f.cache, &f.key, &NoFaults)
                    .unwrap()
                    .drained,
                1,
            );
        }
        let sent: i64 = f
            .store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log r JOIN snapshots s \
                     ON s.latest_moment_id=json_extract(r.payload_json,'$.momentId') \
                     WHERE r.imported=0 AND r.op_kind='moment.append' AND s.object_id=?1",
                    [&f.key.object_id],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(
            sent,
            i64::from(stopped && owner),
            "stopped: {stopped}, deferred: {deferred}, owner: {owner}"
        );
    }
}
