/// The document renamed to `to` while no activation holds it, through the
/// domain's rename: its alias, snapshot and a rename moment move together,
/// and its lineage follows to the new path in the same transaction, keeping
/// its claim, as the engine's fold of an unchanged resulting head does. The
/// fixture's binding follows it.
fn rename(f: &mut Fixture, to: &str, moment: &str) {
    let input = dohc_engine_domain::RenameTextFile {
        workspace_id: "workspace".into(),
        version_id: "main".into(),
        from_path: f.binding.current_path.clone(),
        to_path: to.into(),
        moment_id: moment.into(),
        request_id: None,
        metadata_origin: "user".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 50,
    };
    VersionedTextStore::new(&mut f.store)
        .rename_text_file_with(&input, &NoFaults, |tx, _| {
            tx.execute("UPDATE ydoc_docs SET path=?1 WHERE workspace_id='workspace' AND version_id='main' AND object_id='object'", [to])
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
            Ok(())
        })
        .unwrap();
    f.binding.current_path = to.into();
    f.binding.selector_paths = vec![to.into()];
}

fn carried_across_two_renames() -> (Fixture, Vec<(String, i64, Disposition)>) {
    carried_across_renames_to("second.md")
}

fn carried_across_renames_to(second: &str) -> (Fixture, Vec<(String, i64, Disposition)>) {
    let (mut f, covered, c1, _) = covered_and_carried();
    host_document(&mut f, true, true);
    retirement_settle(&mut f, 10, Some(covered.clone())).unwrap();
    release_parked(&mut f);
    let c1 = carried_delivery(&f, &c1);
    write(&mut f, "DELETE FROM ydoc_deferred_updates");
    importable(&mut f);
    returned(&mut f);
    file_matches_local(&mut f, "returned");
    let original = outbox_at(&f, "owner.md");
    rename(&mut f, "first.md", "first-renamed");
    let first = successor(&mut f);
    f.adopt().unwrap();
    let seed = accept_seed(&mut f, 7);
    let seed = carried_delivery(&f, &seed);
    let edit = native_tail_edit(&mut f, "# Carried again\n", 13);
    let c2 = receipt_of(&edit.delivery_id, &edit.update_digest, 8);
    acknowledge_entry(&mut f, &c2);
    let c2 = carried_delivery(&f, &c2);
    release_parked(&mut f);
    assert_eq!(
        manifest(&f, &first),
        vec![c1.clone(), seed.clone(), c2.clone()]
    );
    returned(&mut f);
    file_matches_local(&mut f, "first-released");
    let earlier = outbox_at(&f, "first.md");
    rename(&mut f, second, "second-renamed");
    successor(&mut f);
    let mut coverage = vec![
        (
            original.clone(),
            1,
            Disposition::Receipt { receipt: covered },
        ),
        (
            original,
            2,
            Disposition::Receipt {
                receipt: c1.receipt,
            },
        ),
        (
            earlier.clone(),
            1,
            Disposition::Receipt {
                receipt: seed.receipt,
            },
        ),
        (
            earlier,
            2,
            Disposition::Receipt {
                receipt: c2.receipt,
            },
        ),
    ];
    coverage.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    (f, coverage)
}

fn entry_of(f: &Fixture, delivery: &str) -> (String, i64, Option<i64>) {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outbox_id,sequence,json_extract(accepted_receipt_json,'$.journalCursor')
                 FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [delivery],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
        })
        .unwrap()
}

#[test]
fn a_successor_covers_its_predecessors_outbox_across_a_rename() {
    let (mut f, covered, c1, c2) = released_carrying_twice(6);
    let original = outbox_at(&f, "owner.md");
    rename(&mut f, "notes/renamed.md", "renamed");
    let id = successor(&mut f);
    f.adopt().unwrap();
    let coverage = vec![
        (
            original.clone(),
            1,
            Disposition::Receipt { receipt: covered },
        ),
        (
            original.clone(),
            2,
            Disposition::Receipt {
                receipt: c1.receipt.clone(),
            },
        ),
        (
            original.clone(),
            3,
            Disposition::Receipt {
                receipt: c2.receipt.clone(),
            },
        ),
    ];
    assert_eq!(succession_row(&f, &id).4, outboxes_digest(&coverage));
    assert_eq!(covered_sequence(&f, &id), 0);
    let renamed = outbox_at(&f, "notes/renamed.md");
    assert_ne!(renamed, original);
    assert_eq!(seeds(&f), [(id, 1)]);
    assert_eq!(entry_of(&f, &pending_seed_delivery(&f)), (renamed, 1, None));
    for (sequence, carried) in [(2, &c1), (3, &c2)] {
        assert_eq!(
            entry_of(&f, &carried.receipt.delivery_id),
            (
                original.clone(),
                sequence,
                Some(carried.receipt.journal_cursor)
            )
        );
    }
    assert_eq!(resolve(&f, "adoption").unwrap(), 2);
}
