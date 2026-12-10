fn audit_is_corrupt(
    f: &mut Fixture,
    terminal: Option<LiveUpdateReceipt>,
    damage: impl FnOnce(&mut Fixture),
    case: &str,
) {
    damage(f);
    let before = rows(f, &[&SETTLEMENT_WRITES[..], &APPLICATION_WRITES[..]].concat());
    let audit = audited(f, false, terminal);
    assert!(matches!(audit, Err(ApplicationError::Corrupt)), "{case}: {audit:?}");
    assert_eq!(rows(f, &[&SETTLEMENT_WRITES[..], &APPLICATION_WRITES[..]].concat()), before, "{case}");
}

fn carried_delivery(f: &Fixture, receipt: &LiveUpdateReceipt) -> CarriedDelivery {
    let native_sequence = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT json_extract(native_source_json,'$.nativeSequence') FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [&receipt.delivery_id],
                |r| r.get(0),
            )
        })
        .unwrap();
    CarriedDelivery { receipt: receipt.clone(), native_sequence }
}

fn manifest(f: &Fixture, id: &str) -> Vec<CarriedDelivery> {
    f.store.read_with(|conn| retirement::released_tail(conn, "namespace", id)).unwrap().1
}

fn resolve(f: &Fixture, tail: &str) -> Result<usize, ApplicationError> {
    f.store.read_with(|conn| {
        retirement::inherited_entries(conn, "namespace", &f.key, &f.binding.lineage_claim_id, Some(tail))
            .map(|entries| entries.len())
    })
}

fn carried_twice() -> (Fixture, LiveUpdateReceipt, CarriedDelivery, CarriedDelivery) {
    carried_twice_at(6)
}

fn carried_twice_at(cursor: i64) -> (Fixture, LiveUpdateReceipt, CarriedDelivery, CarriedDelivery) {
    let (mut f, covered, c1, c2) = released_carrying_twice(cursor);
    successor(&mut f);
    f.adopt().unwrap();
    (f, covered, c1, c2)
}

fn released_carrying_twice(cursor: i64) -> (Fixture, LiveUpdateReceipt, CarriedDelivery, CarriedDelivery) {
    let (mut f, covered, c1, _) = covered_and_carried();
    let second = native_tail_edit(&mut f, "# Carried again\n", 13);
    let c2 = receipt_of(&second.delivery_id, &second.update_digest, cursor);
    acknowledge_entry(&mut f, &c2);
    host_document(&mut f, true, true);
    retirement_settle(&mut f, 10, Some(covered.clone())).unwrap();
    release_parked(&mut f);
    let (c1, c2) = (carried_delivery(&f, &c1), carried_delivery(&f, &c2));
    assert_eq!(manifest(&f, "adoption"), vec![c1.clone(), c2.clone()]);
    write(&mut f, "DELETE FROM ydoc_deferred_updates");
    importable(&mut f);
    returned(&mut f);
    file_matches_local(&mut f, "returned");
    (f, covered, c1, c2)
}

fn abandon_seed(f: &mut Fixture) {
    let absent = JournalEvidence { receipts: vec![], absent: vec![pending_seed_delivery(f)] };
    reconcile(f, 10, None, Some(&absent)).unwrap();
}

fn accept_seed(f: &mut Fixture, cursor: i64) -> LiveUpdateReceipt {
    let seed = pending_seed_delivery(f);
    let digest: String = f
        .store
        .read_with(|conn| {
            conn.query_row("SELECT update_digest FROM owner_ydoc_outbox_entries WHERE delivery_id=?1", [&seed], |r| r.get(0))
        })
        .unwrap();
    let accepted = receipt_of(&seed, &digest, cursor);
    acknowledge_entry(f, &accepted);
    accepted
}

fn carried_event(f: &Fixture, carried: &CarriedDelivery) -> AdmittedLiveUpdate {
    let delivery = carried.receipt.delivery_id.clone();
    native_tail_event(f, entry_update(f, &delivery), delivery, carried.receipt.journal_cursor)
}

fn apply_carried(f: &mut Fixture, carried: &CarriedDelivery) {
    let event = carried_event(f, carried);
    applies(f, event);
}

fn applies(f: &mut Fixture, event: AdmittedLiveUpdate) -> LiveUpdateHostApplicationAck {
    let ApplicationResult::Applied(ack, _) = apply_event(f, event).unwrap() else {
        panic!("applied");
    };
    assert!(!ack.application_replayed);
    ack
}

const APPLICATION_WRITES: [&str; 14] = [
    "live_device_update_applications",
    "live_device_application_first_seen",
    "live_accepted_updates",
    "live_accepted_checkpoints",
    "ydoc_updates",
    "ydoc_native_authors",
    "ydoc_native_interval_authors",
    "ydoc_docs",
    "ydoc_snapshots",
    "binary_blobs",
    "owner_ydoc_outboxes",
    "owner_ydoc_outbox_entries",
    "remote_changes",
    "collection_field_history",
];

fn held(f: &mut Fixture, event: AdmittedLiveUpdate) {
    let before = rows(f, &APPLICATION_WRITES);
    let delivery = event.metadata.accepted.receipt.delivery_id.clone();
    assert_eq!(
        apply_event(f, event).unwrap(),
        ApplicationResult::Pending(ApplicationPending::DeliveryPending),
        "{delivery}"
    );
    assert_eq!(rows(f, &APPLICATION_WRITES), before, "{delivery}");
}

fn own_seed_event(f: &Fixture, cursor: i64) -> AdmittedLiveUpdate {
    let seed: String = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT delivery_id FROM owner_ydoc_outbox_entries
                 WHERE json_extract(native_source_json,'$.origin.kind')='adoptionSeed'
                   AND json_extract(native_source_json,'$.adoptionId')=?1",
                [&f.cut.adoption_id],
                |r| r.get(0),
            )
        })
        .unwrap();
    native_tail_event(f, entry_update(f, &seed), seed, cursor)
}

fn accepted_deliveries(f: &Fixture) -> Vec<String> {
    f.store
        .read_with(|conn| {
            conn.prepare("SELECT delivery_id FROM live_accepted_updates ORDER BY event_count")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
}

fn applied_in_order(f: &Fixture, deliveries: &[&str]) {
    let expected: Vec<String> = deliveries.iter().map(|delivery| (*delivery).to_owned()).collect();
    assert_eq!(applied_deliveries(f), expected);
    assert_eq!(accepted_deliveries(f), expected);
}

#[test]
fn a_repeated_stop_keeps_the_chains_carried_deliveries() {
    for (applied, captured) in [(false, false), (false, true), (true, false), (true, true)] {
        let case = format!("applied={applied} captured={captured}");
        let (mut f, covered, c1, c2) = carried_twice();
        let first = f.cut.adoption_id.clone();
        let (expected, seed) = if applied {
            let accepted = accept_seed(&mut f, 7);
            apply_carried(&mut f, &c1);
            host_document(&mut f, true, true);
            retirement_settle_as(&mut f, 10, Some(c1.receipt.clone()), "first-retired").unwrap();
            let seed = carried_delivery(&f, &accepted);
            (vec![c2.clone(), seed.clone()], Disposition::Receipt { receipt: seed.receipt })
        } else {
            abandon_seed(&mut f);
            (vec![c1.clone(), c2.clone()], Disposition::Abandoned)
        };
        let boundary = release_parked(&mut f);
        assert_eq!(
            boundary.as_ref().and_then(|boundary| boundary.terminal_receipt.as_ref()),
            Some(if applied { &c1.receipt } else { &covered }),
            "{case}"
        );
        assert_eq!(manifest(&f, &first), expected, "{case}: the chain's deliveries under their original identities");
        let reconciled = reconcile(&mut f, 10, None, None).unwrap();
        returned(&mut f);
        file_matches_local(&mut f, "first-released");
        if captured {
            let capture = capture_imported(&mut f, 1_000_000).unwrap();
            assert_eq!(capture.source.predecessor_activation_id.as_deref(), Some(first.as_str()), "{case}");
            f.cut.adoption_id = capture.activation_id.clone();
            begin(&mut f, 10).unwrap();
            host_document(&mut f, true, false);
            assert!(matches!(release_through(&mut f, 10).unwrap(), Release::Released { .. }), "{case}");
            assert_eq!(manifest(&f, &capture.activation_id), expected, "{case}: a never-adopted release keeps them");
            returned(&mut f);
        }
        let second = successor(&mut f);
        f.adopt().unwrap();
        let coverage = vec![
            (1, Disposition::Receipt { receipt: covered.clone() }),
            (2, Disposition::Receipt { receipt: c1.receipt.clone() }),
            (3, Disposition::Receipt { receipt: c2.receipt.clone() }),
            (4, seed),
        ];
        assert_eq!(succession_row(&f, &second).4, coverage_digest(&f, &coverage), "{case}");
        assert_eq!(seeds(&f).last(), Some(&(second, 5)), "{case}");
        // S2 applies the earliest it inherited, which a recomputed release of
        // S1 would count.
        accept_seed(&mut f, 8);
        apply_carried(&mut f, &expected[0]);
        f.cut.adoption_id = first;
        let before = rows(&f, &RELEASE_WRITES);
        assert_eq!(
            release_through(&mut f, 10).unwrap(),
            Release::Released { replayed: true, boundary },
            "{case}"
        );
        assert_eq!(reconcile(&mut f, 10, None, None).unwrap(), reconciled, "{case}");
        assert_eq!(rows(&f, &RELEASE_WRITES), before, "{case}: a released replay writes nothing");
    }
}

type InheritedDamage = (&'static str, fn(&mut Fixture, &str, &CarriedDelivery));

fn move_entry(f: &mut Fixture, c2: &CarriedDelivery, change: &str) {
    write_unchecked(f, &format!(
        "CREATE TEMP TABLE moved AS SELECT * FROM owner_ydoc_outboxes;
         UPDATE moved SET outbox_id='moved',{change};
         INSERT INTO owner_ydoc_outboxes SELECT * FROM moved;
         DROP TABLE moved;
         UPDATE owner_ydoc_outbox_entries SET outbox_id='moved' WHERE delivery_id='{}'",
        c2.receipt.delivery_id
    ));
}

#[test]
fn inherited_carried_evidence_refuses_without_writes() {
    let damages: [InheritedDamage; 9] = [
        ("terminal beside a receipt", |f, _, c2| write_unchecked(f, &format!(
            "UPDATE owner_ydoc_outbox_entries SET terminal_reason='authority-refused' WHERE delivery_id='{}'",
            c2.receipt.delivery_id
        ))),
        ("receipt", |f, tail, _| write(f, &format!(
            "UPDATE live_owner_activations SET carried_manifest_json=json_set(carried_manifest_json,
               '$[1].receipt.acceptingHostEpoch',2) WHERE activation_id='{tail}'"
        ))),
        ("digest", |f, tail, c2| {
            // The saved receipt and the manifest agree on bytes the entry never held.
            let other = "a".repeat(64);
            write(f, &format!(
                "UPDATE owner_ydoc_outbox_entries SET accepted_receipt_json=json_set(accepted_receipt_json,
                   '$.updateDigest','{other}') WHERE delivery_id='{}';
                 UPDATE live_owner_activations SET carried_manifest_json=json_set(carried_manifest_json,
                   '$[1].receipt.updateDigest','{other}') WHERE activation_id='{tail}'",
                c2.receipt.delivery_id
            ))
        }),
        ("native sequence", |f, tail, _| write(f, &format!(
            "UPDATE live_owner_activations SET carried_manifest_json=json_set(carried_manifest_json,'$[1].nativeSequence',
               json_extract(carried_manifest_json,'$[1].nativeSequence')+1) WHERE activation_id='{tail}'"
        ))),
        ("native provenance", |f, _, c2| write(f, &format!(
            "UPDATE ydoc_updates SET recorded_at_ms=recorded_at_ms+1 WHERE object_id='object' AND seq={}",
            c2.native_sequence
        ))),
        ("document", |f, _, c2| move_entry(f, c2, "object_id='other'")),
        ("lineage", |f, _, c2| move_entry(f, c2, &format!("lineage_claim_id='{}'", "f".repeat(64)))),
        ("outside the chain", |f, _, c2| {
            // Released activations of the lineage that follow each other, so
            // the chain keeps its one tail.
            release_unadopted(f, "namespace", "object", "stray", None);
            release_unadopted(f, "namespace", "object", "stray-back", Some("stray"));
            write(f, "UPDATE live_owner_activations SET predecessor_activation_id='stray-back' WHERE activation_id='stray'");
            let (sequence, json): (i64, String) = f
                .store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT sequence,native_source_json FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                        [&c2.receipt.delivery_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                })
                .unwrap();
            let mut source: owner_outbox::OwnerOutboxNativeSource = serde_json::from_str(&json).unwrap();
            source.adoption_id = "stray".into();
            write_source(f, sequence, &source);
        }),
        ("listed twice", |f, tail, _| write(f, &format!(
            "UPDATE live_owner_activations SET carried_manifest_json=json_insert(carried_manifest_json,'$[#]',
               json_extract(carried_manifest_json,'$[1]')) WHERE activation_id='{tail}'"
        ))),
    ];
    for (case, damage) in damages {
        let (mut f, _, _, c2) = carried_twice();
        abandon_seed(&mut f);
        assert_eq!(resolve(&f, "adoption").unwrap(), 2, "{case}");
        damage(&mut f, "adoption", &c2);
        assert!(resolve(&f, "adoption").is_err(), "{case}");
        host_document(&mut f, true, true);
        let before = rows(&f, &RELEASE_WRITES);
        let released = release_through(&mut f, 10);
        assert!(matches!(released, Err(ApplicationError::Conflict | ApplicationError::Corrupt)), "{case}: {released:?}");
        assert_eq!(rows(&f, &RELEASE_WRITES), before, "{case}");
        let (mut f, _, _, c2) = carried_twice();
        let first = f.cut.adoption_id.clone();
        abandon_seed(&mut f);
        release_parked(&mut f);
        returned(&mut f);
        successor(&mut f);
        assert_eq!(resolve(&f, &first).unwrap(), 2, "{case}");
        damage(&mut f, &first, &c2);
        assert!(resolve(&f, &first).is_err(), "{case}");
        let before = rows(&f, &SUCCESSION_WRITES);
        let adopted = f.adopt();
        assert!(matches!(adopted, Err(ApplicationError::Conflict | ApplicationError::Corrupt)), "{case}: {adopted:?}");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
    }
}

#[test]
fn the_retained_suffix_drains_in_journal_order_while_the_seed_waits() {
    let (mut f, covered, c1, c2) = carried_twice();
    let seed = pending_seed_delivery(&f);
    let early = carried_event(&f, &c2);
    held(&mut f, early);
    apply_carried(&mut f, &c1);
    apply_carried(&mut f, &c2);
    applied_in_order(&f, &[&covered.delivery_id, &c1.receipt.delivery_id, &c2.receipt.delivery_id]);
    assert_eq!(pending_seed_delivery(&f), seed, "the seed still waits for its receipt");
    let past = remote_event(&mut f, 11);
    held(&mut f, past);
}

#[test]
fn an_applied_carried_delivery_replays_exactly_or_conflicts() {
    let (mut f, _, c1, c2) = carried_twice();
    let event = carried_event(&f, &c1);
    let ack = applies(&mut f, event.clone());
    let saved = LiveUpdateHostApplicationAck { application_replayed: true, ..ack };
    for drained in [false, true] {
        if drained {
            apply_carried(&mut f, &c2);
            reopen(&mut f);
        }
        let before = rows(&f, &APPLICATION_WRITES);
        assert_eq!(apply_event(&mut f, event.clone()).unwrap(), ApplicationResult::Applied(saved.clone(), vec![]));
        assert_eq!(rows(&f, &APPLICATION_WRITES), before, "drained={drained}: a retry writes nothing");
    }
    let other = entry_update(&f, &c2.receipt.delivery_id);
    let mut changes: Vec<(&str, AdmittedLiveUpdate)> = Vec::new();
    let mut cursor = event.clone();
    cursor.metadata.accepted.receipt.journal_cursor = 9;
    changes.push(("cursor", cursor));
    let mut epoch = event.clone();
    epoch.metadata.accepted.receipt.accepting_host_epoch = 2;
    changes.push(("receipt", epoch));
    changes.push(("bytes and digest", native_tail_event(&f, other, c1.receipt.delivery_id.clone(), 5)));
    changes.push(("another delivery at its cursor", native_tail_event(&f, entry_update(&f, &c1.receipt.delivery_id), "other".into(), 5)));
    for (case, changed) in changes {
        let before = rows(&f, &APPLICATION_WRITES);
        assert!(matches!(apply_event(&mut f, changed), Err(ApplicationError::Conflict)), "{case}");
        assert_eq!(rows(&f, &APPLICATION_WRITES), before, "{case}");
    }
}

fn catch_up_row(f: &mut Fixture, index: i64) {
    let bytes = f.doc.richdoc_append_paragraph(&format!("Caught up {index}"));
    let remote = crate::RemoteUpdate { origin_id: "peer".into(), origin_seq: index, bytes };
    let applied = crate::apply_remote_update(&mut f.store, &mut WriterDocCache::new(), &f.key, &remote, None, None, &NoFaults, 40 + index)
        .unwrap();
    assert!(matches!(applied.outcome, TxnOutcome::Committed(crate::ReplicationApplyOutcome::Applied { .. })));
}

fn resumed_after_catch_up(carried: bool, catch_up: i64) -> (Fixture, LiveUpdateReceipt, Vec<CarriedDelivery>) {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let covered = native_tail_edit(&mut f, "# Covered\n", 11);
    native_tail_apply(&mut f, covered.update.clone(), covered.delivery_id.clone(), 3);
    let covered = receipt_of(&covered.delivery_id, &covered.update_digest, 3);
    acknowledge_entry(&mut f, &covered);
    let mut accepted = Vec::new();
    if carried {
        for (text, cursor) in [("# Carried\n", 5), ("# Carried again\n", 6)] {
            let entry = native_tail_edit(&mut f, text, 10 + cursor);
            let receipt = receipt_of(&entry.delivery_id, &entry.update_digest, cursor);
            acknowledge_entry(&mut f, &receipt);
            accepted.push(receipt);
        }
    }
    host_document(&mut f, true, true);
    retirement_settle(&mut f, 10, Some(covered.clone())).unwrap();
    release_parked(&mut f);
    let carried: Vec<CarriedDelivery> = accepted.iter().map(|receipt| carried_delivery(&f, receipt)).collect();
    assert_eq!(manifest(&f, "adoption"), carried);
    importable(&mut f);
    returned(&mut f);
    for index in 1..=catch_up {
        catch_up_row(&mut f, index);
    }
    file_matches_local(&mut f, "returned");
    successor(&mut f);
    f.adopt().unwrap();
    (f, covered, carried)
}

fn moment_text(f: &Fixture, moment: &str) -> String {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.text FROM moments m JOIN blobs b ON b.sha256=m.after_blob_sha256 WHERE m.moment_id=?1",
                [moment],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn adopted_head(f: &Fixture) -> i64 {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT local_ydoc_sequence FROM live_owner_activations WHERE activation_id=?1",
                [&f.cut.adoption_id],
                |r| r.get(0),
            )
        })
        .unwrap()
}

const SETTLEMENT_WRITES: [&str; 4] = [
    "live_device_settlements",
    "live_settlement_attribution_unavailable",
    "live_settlement_publication_states",
    "moments",
];

#[test]
fn a_successor_settles_only_what_it_applied() {
    for (receipt_first, catch_up) in [(true, 0), (false, 0), (true, 2)] {
        let case = format!("receipt_first={receipt_first} catch_up={catch_up}");
        let (mut f, _, carried) = resumed_after_catch_up(true, catch_up);
        let (c1, c2) = (&carried[0], &carried[1]);
        let early = receipt_first.then(|| accept_seed(&mut f, 11));
        apply_carried(&mut f, c1);
        let seed = early.unwrap_or_else(|| accept_seed(&mut f, 11));
        let first = settle_as(&mut f, Some(c1.receipt.clone()), "first-settled").unwrap();
        assert_eq!((first.previous_cursor, first.terminal_cursor), (3, 5), "{case}");
        let text = moment_text(&f, "first-settled");
        assert!(text.contains("Carried") && !text.contains("again") && !text.contains("Caught up"), "{case}: {text}");
        apply_carried(&mut f, c2);
        settle_as(&mut f, Some(c2.receipt.clone()), "second-settled").unwrap();
        let text = moment_text(&f, "second-settled");
        assert!(text.contains("Carried again") && !text.contains("Caught up"), "{case}: {text}");
        let own = own_seed_event(&f, 11);
        applies(&mut f, own);
        settle_as(&mut f, Some(seed), "resumed").unwrap();
        assert_eq!(moment_text(&f, "resumed").contains("Caught up"), catch_up > 0, "{case}");
    }
}

#[test]
fn an_inherited_delivery_below_the_floor_stays_private() {
    let (mut f, covered, carried) = resumed_after_catch_up(true, 0);
    abandon_seed(&mut f);
    let floor = adopted_head(&f);
    assert!(carried.iter().all(|delivery| delivery.native_sequence <= floor));
    let tail = {
        let held = f.handle.registration.lock().unwrap();
        f.store.read_with(|conn| settlement::private_tail(conn, &held, floor, floor, 0)).unwrap()
    };
    assert!(tail.any && tail.sequences.is_empty());
    let key = retirement_key(&f, 10);
    let projected = with_retirement_settlement(
        &mut f.store,
        &retirement_scope(),
        &key,
        &retirement_host(),
        Some(covered),
        128,
        NativeHistoryReconstruction { working_reserve_bytes: 8 * 1024 * 1024 },
        |_, audit| -> Result<_, ApplicationError> {
            Ok(audit.accepted_prefix().map(|doc| doc.project(ContentKind::Richdoc).map(|projection| projection.content)))
        },
    )
    .unwrap()
    .expect("an accepted prefix")
    .unwrap();
    assert_eq!(projected, moment_text(&f, "retired"));
    assert!(!projected.contains("Carried"), "{projected}");
}

fn audited(f: &mut Fixture, retiring: bool, terminal: Option<LiveUpdateReceipt>) -> Result<Option<String>, ApplicationError> {
    fn project(_: &mut EngineStore, audit: &LiveSettlementAudit) -> Result<Option<String>, ApplicationError> {
        Ok(match audit.accepted_prefix() {
            Some(doc) => Some(doc.project(ContentKind::Richdoc)?.content),
            None => None,
        })
    }
    let reconstruction = NativeHistoryReconstruction { working_reserve_bytes: 8 * 1024 * 1024 };
    if retiring {
        let key = retirement_key(f, 10);
        with_retirement_settlement(&mut f.store, &retirement_scope(), &key, &retirement_host(), terminal, 128, reconstruction, project)
    } else {
        with_settlement(&mut f.store, &f.handle, terminal, 128, reconstruction, project)
    }
}

fn audits_as_stored(f: &mut Fixture, retiring: bool, terminal: LiveUpdateReceipt, moment: &str, case: &str) {
    let stored = moment_text(f, moment);
    for restart in [false, true] {
        if restart {
            reopen(f);
        }
        let before = rows(f, &SETTLEMENT_WRITES);
        let projected = audited(f, retiring, Some(terminal.clone()));
        assert_eq!(projected.as_ref().ok().and_then(Option::as_deref), Some(stored.as_str()), "{case} restart={restart}: {projected:?}");
        assert_eq!(rows(f, &SETTLEMENT_WRITES), before, "{case} restart={restart}: an audit writes nothing");
    }
}

fn native_sequence_of(f: &Fixture, delivery: &str) -> i64 {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT json_extract(native_source_json,'$.nativeSequence') FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [delivery],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn refused_then_resumed() -> (Fixture, LiveUpdateReceipt) {
    let (mut f, covered) = refused_root_with_accepted_prefix();
    host_document(&mut f, true, true);
    retirement_settle(&mut f, 10, Some(covered.clone())).unwrap();
    release_and_return(&mut f);
    successor(&mut f);
    f.adopt().unwrap();
    let refused: String = f
        .store
        .read_with(|conn| conn.query_row("SELECT delivery_id FROM owner_ydoc_outbox_entries WHERE sequence=1", [], |r| r.get(0)))
        .unwrap();
    assert_eq!(native_sequence_of(&f, &pending_seed_delivery(&f)), native_sequence_of(&f, &refused));
    (f, covered)
}

#[test]
fn a_predecessors_refusal_stays_private_on_replay() {
    for abandoned in [false, true] {
        let case = format!("abandoned={abandoned}");
        let (mut f, covered) = refused_then_resumed();
        if abandoned {
            abandon_seed(&mut f);
            let head = adopted_head(&f);
            let tail = {
                let held = f.handle.registration.lock().unwrap();
                f.store.read_with(|conn| settlement::private_tail(conn, &held, head, head, 0)).unwrap()
            };
            assert!(tail.any && tail.sequences.is_empty(), "{case}");
        } else {
            accept_seed(&mut f, 11);
        }
        audits_as_stored(&mut f, abandoned, covered, "retired", &case);
        assert!(!moment_text(&f, "retired").contains("Refused"), "{case}");
    }
}
