type OutboxState = (String, String, String, Option<String>, Option<LiveObjectBinding>);

type OutboxRow = (String, String, String, Option<String>, Option<String>);

fn outbox_states(f: &Fixture) -> Vec<OutboxState> {
    let rows: Vec<OutboxRow> = f
        .store
        .read_with(|conn| {
            conn.prepare(
                "SELECT current_path,selector_paths_json,state,quarantine_reason,observed_binding_json
                 FROM owner_ydoc_outboxes ORDER BY current_path,selector_paths_json",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap();
    rows.into_iter()
        .map(|(path, selectors, state, reason, observed)| {
            (path, selectors, state, reason, observed.map(|json| serde_json::from_str(&json).unwrap()))
        })
        .collect()
}

fn open_at(path: &str) -> OutboxState {
    (path.into(), format!("[\"{path}\"]"), "active".into(), None, None)
}

fn retired_at(path: &str, observed: LiveObjectBinding) -> OutboxState {
    (path.into(), format!("[\"{path}\"]"), "quarantined".into(), Some(SUCCESSION_RETIRED.into()), Some(observed))
}

/// P's own update, applied at 3, is covered when it releases, and nothing
/// is Carried; its outbox at owner.md holds that one entry. The document is
/// back with its file at the local text, which accepted history at 3 holds
/// whole, so a successor needs no seed.
fn released_covered() -> Fixture {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let covered = native_tail_edit(&mut f, "# Covered\n", 11);
    native_tail_apply(&mut f, covered.update.clone(), covered.delivery_id.clone(), 3);
    let covered = receipt_of(&covered.delivery_id, &covered.update_digest, 3);
    acknowledge_entry(&mut f, &covered);
    host_document(&mut f, true, true);
    retirement_settle(&mut f, 10, Some(covered)).unwrap();
    release_parked(&mut f);
    importable(&mut f);
    returned(&mut f);
    file_matches_local(&mut f, "returned");
    f
}

fn released(seeded: bool) -> Fixture {
    if seeded {
        released_carrying_twice(6).0
    } else {
        released_covered()
    }
}

fn extra_outbox(f: &mut Fixture, id: &str, path: &str, selectors: &[&str]) {
    write(
        f,
        &format!(
            "CREATE TEMP TABLE extra AS SELECT * FROM owner_ydoc_outboxes WHERE current_path='owner.md';
             UPDATE extra SET outbox_id='{id}',current_path='{path}',selector_paths_json='{}',state='active',
               next_sequence=1,pending_bytes=0,oldest_entry_at_ms=NULL,pending_entry_count=0,
               quarantine_reason=NULL,observed_binding_json=NULL;
             INSERT INTO owner_ydoc_outboxes SELECT * FROM extra;
             DROP TABLE extra",
            serde_json::to_string(selectors).unwrap()
        ),
    );
}

#[test]
fn an_unrelated_outbox_refuses_every_succession() {
    let unrelated: [(&str, &[&str]); 2] = [
        ("elsewhere.md", &["elsewhere.md"]),
        ("notes/renamed.md", &["notes/renamed.md", "other.md"]),
    ];
    for seeded in [true, false] {
        for current in [false, true] {
            for (path, selectors) in unrelated {
                let case = format!("seeded {seeded}, current {current}, {path} {selectors:?}");
                let mut f = released(seeded);
                rename(&mut f, "notes/renamed.md", "renamed");
                successor(&mut f);
                if current {
                    extra_outbox(&mut f, "current", "notes/renamed.md", &["notes/renamed.md"]);
                }
                extra_outbox(&mut f, "unrelated", path, selectors);
                let before = rows(&f, &SUCCESSION_WRITES);
                let adopted = f.adopt();
                assert!(matches!(adopted, Err(ApplicationError::Conflict)), "{case}: {adopted:?}");
                assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
            }
        }
        let mut f = released(seeded);
        rename(&mut f, "notes/renamed.md", "renamed");
        successor(&mut f);
        extra_outbox(&mut f, "current", "notes/renamed.md", &["notes/renamed.md"]);
        f.adopt().unwrap();
        assert_eq!(
            outbox_states(&f),
            vec![open_at("notes/renamed.md"), retired_at("owner.md", f.binding.clone())],
            "seeded: {seeded}"
        );
        let edit = native_tail_edit(&mut f, "# After adoption\n", 20);
        assert_eq!(entry_of(&f, &edit.delivery_id).0, "current", "seeded: {seeded}");
    }
}

/// A later succession accepts a retired outbox only with
/// nothing pending in it and an observed binding an adopted activation of the
/// chain held after the outbox's own. Each damage to P's outbox, which S1
/// retired, refuses S2 with no writes.
#[test]
fn only_a_chained_drained_retirement_is_covered() {
    let damages: [(&str, &str); 8] = [
        ("no observed binding", "UPDATE owner_ydoc_outboxes SET observed_binding_json=NULL WHERE current_path='owner.md'"),
        (
            "an unrelated observed binding",
            "UPDATE owner_ydoc_outboxes SET observed_binding_json=json_set(observed_binding_json,
               '$.currentPath','elsewhere.md','$.selectorPaths',json_array('elsewhere.md')) WHERE current_path='owner.md'",
        ),
        (
            "its own binding observed",
            "UPDATE owner_ydoc_outboxes SET observed_binding_json=json_set(observed_binding_json,
               '$.currentPath','owner.md','$.selectorPaths',json_array('owner.md')) WHERE current_path='owner.md'",
        ),
        ("another reason", "UPDATE owner_ydoc_outboxes SET quarantine_reason='binding-changed' WHERE current_path='owner.md'"),
        ("a restore's reason", "UPDATE owner_ydoc_outboxes SET quarantine_reason='restore-fenced' WHERE current_path='owner.md'"),
        (
            "pending totals",
            "UPDATE owner_ydoc_outboxes SET pending_bytes=5,oldest_entry_at_ms=1 WHERE current_path='owner.md'",
        ),
        (
            "a pending entry",
            "UPDATE owner_ydoc_outbox_entries SET pending=1 WHERE sequence=2
               AND outbox_id=(SELECT outbox_id FROM owner_ydoc_outboxes WHERE current_path='owner.md')",
        ),
        (
            "an outbox no activation of the chain held",
            "UPDATE owner_ydoc_outboxes SET current_path='elsewhere.md',selector_paths_json='[\"elsewhere.md\"]'
               WHERE current_path='owner.md'",
        ),
    ];
    for (case, damage) in damages {
        let (mut f, _) = carried_across_two_renames();
        write_unchecked(&mut f, damage);
        let before = rows(&f, &SUCCESSION_WRITES);
        let adopted = f.adopt();
        assert!(matches!(adopted, Err(ApplicationError::Conflict)), "{case}: {adopted:?}");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
    }
}

#[test]
fn a_renamed_succession_commits_whole_and_replays_after_restart() {
    use dohc_engine_storage::{FaultAction, FaultPoint};
    struct CrashAt(FaultPoint);
    impl FaultInjector for CrashAt {
        fn poll(&self, point: FaultPoint) -> FaultAction {
            if point == self.0 {
                FaultAction::Crash
            } else {
                FaultAction::Continue
            }
        }
    }
    let renamed = || {
        let mut f = released(true);
        rename(&mut f, "notes/renamed.md", "renamed");
        let id = successor(&mut f);
        (f, id)
    };
    let (mut f, _) = renamed();
    let before = rows(&f, &SUCCESSION_WRITES);
    let failed = adopt_owner_committed(&mut f.store, &f.handle, f.cut.clone(), 1_000_000, 100, 10, &NoFaults, None, |tx, _, _, _| {
        let mut query = tx
            .prepare("SELECT current_path,state FROM owner_ydoc_outboxes ORDER BY current_path")
            .map_err(read_sql)?;
        let states = query
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(read_sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(read_sql)?;
        let expected = [("notes/renamed.md", "active"), ("owner.md", "quarantined")]
            .map(|(path, state)| (path.to_owned(), state.to_owned()));
        assert_eq!(states, expected, "retired and opened before the commit");
        Err(ApplicationError::Conflict)
    });
    assert!(matches!(failed, Err(ApplicationError::Conflict)));
    assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "the whole transition rolls back");
    for point in [FaultPoint::StorageBeforePersist, FaultPoint::StorageAfterCommitBeforeAck] {
        let (mut f, id) = renamed();
        let before = rows(&f, &SUCCESSION_WRITES);
        let crashed = adopt_owner_committed(&mut f.store, &f.handle, f.cut.clone(), 1_000_000, 100, 10, &CrashAt(point), None, |_, _, _, _| Ok(()));
        assert!(crashed.is_err(), "{point:?}");
        let committed = point == FaultPoint::StorageAfterCommitBeforeAck;
        if !committed {
            assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{point:?}");
        }
        let path = f._scratch.join("engine.db");
        drop(f.store);
        f.store = EngineStore::open(&path, 10).unwrap();
        assert_eq!(f.adopt().unwrap().adoption_replayed, committed, "{point:?}");
        let written = rows(&f, &SUCCESSION_WRITES);
        assert!(f.adopt().unwrap().adoption_replayed, "{point:?}");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), written, "{point:?}: a replay writes nothing");
        assert_eq!(
            outbox_states(&f),
            vec![open_at("notes/renamed.md"), retired_at("owner.md", f.binding.clone())],
            "{point:?}"
        );
        let seeded_by: Vec<_> = seeds(&f).into_iter().filter(|(activation, _)| *activation == id).collect();
        assert_eq!(seeded_by, vec![(id, 1)], "{point:?}: one seed");
    }
}

#[test]
fn every_pending_total_must_show_a_quarantined_outbox_drained() {
    let fixtures: [QuarantineFixture; 4] = [
        ("succession-retired at the successor's binding", || carried_across_renames_to("owner.md").0),
        ("succession-retired at an earlier binding", || carried_across_two_renames().0),
        ("provenance-refused at the successor's binding", || {
            let mut f = quarantined_seed_released().0;
            successor(&mut f);
            f
        }),
        ("provenance-refused at an earlier binding", || {
            let mut f = quarantined_seed_released().0;
            rename(&mut f, "notes/renamed.md", "renamed");
            successor(&mut f);
            f
        }),
    ];
    let totals = [
        ("pending bytes", "pending_bytes=5"),
        ("an oldest entry", "oldest_entry_at_ms=1"),
        ("a pending count", "pending_entry_count=1"),
    ];
    for (case, fixture) in fixtures {
        fixture().adopt().unwrap();
        for (total, damage) in totals {
            let mut f = fixture();
            write_unchecked(&mut f, &format!("UPDATE owner_ydoc_outboxes SET {damage} WHERE state='quarantined'"));
            let before = rows(&f, &SUCCESSION_WRITES);
            let adopted = f.adopt();
            assert!(matches!(adopted, Err(ApplicationError::Conflict)), "{case}, {total}: {adopted:?}");
            assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}, {total}");
        }
    }
}

type QuarantineFixture = (&'static str, fn() -> Fixture);
