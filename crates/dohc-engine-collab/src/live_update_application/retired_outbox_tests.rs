type OutboxState = (
    String,
    String,
    String,
    Option<String>,
    Option<LiveObjectBinding>,
);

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
            (
                path,
                selectors,
                state,
                reason,
                observed.map(|json| serde_json::from_str(&json).unwrap()),
            )
        })
        .collect()
}

fn open_at(path: &str) -> OutboxState {
    (
        path.into(),
        format!("[\"{path}\"]"),
        "active".into(),
        None,
        None,
    )
}

fn retired_at(path: &str, observed: LiveObjectBinding) -> OutboxState {
    (
        path.into(),
        format!("[\"{path}\"]"),
        "quarantined".into(),
        Some(SUCCESSION_RETIRED.into()),
        Some(observed),
    )
}

/// A later succession accepts a retired outbox only with
/// nothing pending in it and an observed binding an adopted activation of the
/// chain held after the outbox's own. Each damage to P's outbox, which S1
/// retired, refuses S2 with no writes.
#[test]
fn only_a_chained_drained_retirement_is_covered() {
    let damages: [(&str, &str); 3] = [
        (
            "an unrelated observed binding",
            "UPDATE owner_ydoc_outboxes SET observed_binding_json=json_set(observed_binding_json,
               '$.currentPath','elsewhere.md','$.selectorPaths',json_array('elsewhere.md')) WHERE current_path='owner.md'",
        ),
        (
            "pending totals",
            "UPDATE owner_ydoc_outboxes SET pending_bytes=5,oldest_entry_at_ms=1 WHERE current_path='owner.md'",
        ),
        (
            "a pending entry",
            "UPDATE owner_ydoc_outbox_entries SET pending=1 WHERE sequence=2
               AND outbox_id=(SELECT outbox_id FROM owner_ydoc_outboxes WHERE current_path='owner.md')",
        ),
    ];
    for (case, damage) in damages {
        let mut f = carried_across_two_renames();
        write_unchecked(&mut f, damage);
        let before = rows(&f, &SUCCESSION_WRITES);
        let adopted = f.adopt();
        assert!(
            matches!(adopted, Err(ApplicationError::Conflict)),
            "{case}: {adopted:?}"
        );
        assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
    }
}

#[test]
fn a_renamed_succession_commits_whole_and_replays_after_restart() {
    use dohc_engine_storage::FaultPoint;
    let renamed = || {
        let mut f = released_carrying_twice(6).0;
        rename(&mut f, "notes/renamed.md", "renamed");
        let id = successor(&mut f);
        (f, id)
    };
    let (mut f, _) = renamed();
    let before = rows(&f, &SUCCESSION_WRITES);
    let failed = adopt_owner_committed(
        &mut f.store,
        &f.handle,
        f.cut.clone(),
        1_000_000,
        100,
        10,
        &NoFaults,
        None,
        |tx, _, _, _| {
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
        },
    );
    assert!(matches!(failed, Err(ApplicationError::Conflict)));
    assert_eq!(
        rows(&f, &SUCCESSION_WRITES),
        before,
        "the whole transition rolls back"
    );
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        let (mut f, id) = renamed();
        let before = rows(&f, &SUCCESSION_WRITES);
        let crashed = adopt_owner_committed(
            &mut f.store,
            &f.handle,
            f.cut.clone(),
            1_000_000,
            100,
            10,
            dohc_engine_testkit::ScriptedFaults::crash_at(point).as_ref(),
            None,
            |_, _, _, _| Ok(()),
        );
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
        assert_eq!(
            rows(&f, &SUCCESSION_WRITES),
            written,
            "{point:?}: a replay writes nothing"
        );
        assert_eq!(
            outbox_states(&f),
            vec![
                open_at("notes/renamed.md"),
                retired_at("owner.md", f.binding.clone())
            ],
            "{point:?}"
        );
        let seeded_by: Vec<_> = seeds(&f)
            .into_iter()
            .filter(|(activation, _)| *activation == id)
            .collect();
        assert_eq!(seeded_by, vec![(id, 1)], "{point:?}: one seed");
    }
}
