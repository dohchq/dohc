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
    CarriedDelivery {
        receipt: receipt.clone(),
        native_sequence,
    }
}

fn manifest(f: &Fixture, id: &str) -> Vec<CarriedDelivery> {
    f.store
        .read_with(|conn| retirement::released_tail(conn, "namespace", id))
        .unwrap()
        .1
}

fn resolve(f: &Fixture, tail: &str) -> Result<usize, ApplicationError> {
    f.store.read_with(|conn| {
        retirement::inherited_entries(
            conn,
            "namespace",
            &f.key,
            &f.binding.lineage_claim_id,
            Some(tail),
        )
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

fn released_carrying_twice(
    cursor: i64,
) -> (Fixture, LiveUpdateReceipt, CarriedDelivery, CarriedDelivery) {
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
    let absent = JournalEvidence {
        receipts: vec![],
        absent: vec![pending_seed_delivery(f)],
    };
    reconcile(f, 10, None, Some(&absent)).unwrap();
}

fn accept_seed(f: &mut Fixture, cursor: i64) -> LiveUpdateReceipt {
    let seed = pending_seed_delivery(f);
    let digest: String = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT update_digest FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [&seed],
                |r| r.get(0),
            )
        })
        .unwrap();
    let accepted = receipt_of(&seed, &digest, cursor);
    acknowledge_entry(f, &accepted);
    accepted
}

fn carried_event(f: &Fixture, carried: &CarriedDelivery) -> AdmittedLiveUpdate {
    let delivery = carried.receipt.delivery_id.clone();
    native_tail_event(
        f,
        entry_update(f, &delivery),
        delivery,
        carried.receipt.journal_cursor,
    )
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
    let expected: Vec<String> = deliveries
        .iter()
        .map(|delivery| (*delivery).to_owned())
        .collect();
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
            (
                vec![c2.clone(), seed.clone()],
                Disposition::Receipt {
                    receipt: seed.receipt,
                },
            )
        } else {
            abandon_seed(&mut f);
            (vec![c1.clone(), c2.clone()], Disposition::Abandoned)
        };
        let boundary = release_parked(&mut f);
        assert_eq!(
            boundary
                .as_ref()
                .and_then(|boundary| boundary.terminal_receipt.as_ref()),
            Some(if applied { &c1.receipt } else { &covered }),
            "{case}"
        );
        assert_eq!(
            manifest(&f, &first),
            expected,
            "{case}: the chain's deliveries under their original identities"
        );
        let reconciled = reconcile(&mut f, 10, None, None).unwrap();
        returned(&mut f);
        file_matches_local(&mut f, "first-released");
        if captured {
            let capture = capture_imported(&mut f, 1_000_000).unwrap();
            assert_eq!(
                capture.source.predecessor_activation_id.as_deref(),
                Some(first.as_str()),
                "{case}"
            );
            f.cut.adoption_id = capture.activation_id.clone();
            begin(&mut f, 10).unwrap();
            host_document(&mut f, true, false);
            assert!(
                matches!(
                    release_through(&mut f, 10).unwrap(),
                    Release::Released { .. }
                ),
                "{case}"
            );
            assert_eq!(
                manifest(&f, &capture.activation_id),
                expected,
                "{case}: a never-adopted release keeps them"
            );
            returned(&mut f);
        }
        let second = successor(&mut f);
        f.adopt().unwrap();
        let coverage = vec![
            (
                1,
                Disposition::Receipt {
                    receipt: covered.clone(),
                },
            ),
            (
                2,
                Disposition::Receipt {
                    receipt: c1.receipt.clone(),
                },
            ),
            (
                3,
                Disposition::Receipt {
                    receipt: c2.receipt.clone(),
                },
            ),
            (4, seed),
        ];
        assert_eq!(
            succession_row(&f, &second).4,
            coverage_digest(&f, &coverage),
            "{case}"
        );
        assert_eq!(seeds(&f).last(), Some(&(second, 5)), "{case}");
        // S2 applies the earliest it inherited, which a recomputed release of
        // S1 would count.
        accept_seed(&mut f, 8);
        apply_carried(&mut f, &expected[0]);
        f.cut.adoption_id = first;
        let before = rows(&f, &RELEASE_WRITES);
        assert_eq!(
            release_through(&mut f, 10).unwrap(),
            Release::Released {
                replayed: true,
                boundary
            },
            "{case}"
        );
        assert_eq!(
            reconcile(&mut f, 10, None, None).unwrap(),
            reconciled,
            "{case}"
        );
        assert_eq!(
            rows(&f, &RELEASE_WRITES),
            before,
            "{case}: a released replay writes nothing"
        );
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
    applied_in_order(
        &f,
        &[
            &covered.delivery_id,
            &c1.receipt.delivery_id,
            &c2.receipt.delivery_id,
        ],
    );
    assert_eq!(
        pending_seed_delivery(&f),
        seed,
        "the seed still waits for its receipt"
    );
    let past = remote_event(&mut f, 11);
    held(&mut f, past);
}

fn catch_up_row(f: &mut Fixture, index: i64) {
    let bytes = f
        .doc
        .richdoc_append_paragraph(&format!("Caught up {index}"));
    let remote = crate::RemoteUpdate {
        origin_id: "peer".into(),
        origin_seq: index,
        bytes,
    };
    let applied = crate::apply_remote_update(
        &mut f.store,
        &mut WriterDocCache::new(),
        &f.key,
        &remote,
        None,
        None,
        &NoFaults,
        40 + index,
    )
    .unwrap();
    assert!(matches!(
        applied.outcome,
        TxnOutcome::Committed(crate::ReplicationApplyOutcome::Applied { .. })
    ));
}

fn resumed_after_catch_up(
    carried: bool,
    catch_up: i64,
) -> (Fixture, LiveUpdateReceipt, Vec<CarriedDelivery>) {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let covered = native_tail_edit(&mut f, "# Covered\n", 11);
    native_tail_apply(
        &mut f,
        covered.update.clone(),
        covered.delivery_id.clone(),
        3,
    );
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
    let carried: Vec<CarriedDelivery> = accepted
        .iter()
        .map(|receipt| carried_delivery(&f, receipt))
        .collect();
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
        assert_eq!(
            (first.previous_cursor, first.terminal_cursor),
            (3, 5),
            "{case}"
        );
        let text = moment_text(&f, "first-settled");
        assert!(
            text.contains("Carried") && !text.contains("again") && !text.contains("Caught up"),
            "{case}: {text}"
        );
        apply_carried(&mut f, c2);
        settle_as(&mut f, Some(c2.receipt.clone()), "second-settled").unwrap();
        let text = moment_text(&f, "second-settled");
        assert!(
            text.contains("Carried again") && !text.contains("Caught up"),
            "{case}: {text}"
        );
        let own = own_seed_event(&f, 11);
        applies(&mut f, own);
        settle_as(&mut f, Some(seed), "resumed").unwrap();
        assert_eq!(
            moment_text(&f, "resumed").contains("Caught up"),
            catch_up > 0,
            "{case}"
        );
    }
}

#[test]
fn an_inherited_delivery_below_the_floor_stays_private() {
    let (mut f, covered, carried) = resumed_after_catch_up(true, 0);
    abandon_seed(&mut f);
    let floor = adopted_head(&f);
    assert!(carried
        .iter()
        .all(|delivery| delivery.native_sequence <= floor));
    let tail = {
        let held = f.handle.registration.lock().unwrap();
        f.store
            .read_with(|conn| settlement::private_tail(conn, &held, floor, floor, 0))
            .unwrap()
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
        NativeHistoryReconstruction {
            working_reserve_bytes: 8 * 1024 * 1024,
        },
        |_, audit| -> Result<_, ApplicationError> {
            Ok(audit.accepted_prefix().map(|doc| {
                doc.project(ContentKind::Richdoc)
                    .map(|projection| projection.content)
            }))
        },
    )
    .unwrap()
    .expect("an accepted prefix")
    .unwrap();
    assert_eq!(projected, moment_text(&f, "retired"));
    assert!(!projected.contains("Carried"), "{projected}");
}
