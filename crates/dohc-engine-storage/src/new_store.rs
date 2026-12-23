//! Creates an empty store from its finished schema.
//!
//! Replaying every released migration on an empty database takes about half a
//! second, because SQLite reads the growing schema again for each change.
//! `new_store.sql` holds the schema those migrations end with, through
//! [`LAST_INCLUDED`]. It is frozen, like a released migration: a later
//! migration is appended as always and runs after it. To fold later ones in,
//! run the ignored test `write_the_schema_file` and move [`LAST_INCLUDED`].

use crate::error::StorageError;
use crate::faults::{FaultInjector, FaultPoint};
use crate::migration::{
    BASELINE_MIGRATIONS, Migration, MigrationContext, apply_migration, expected_migration_checksum,
    record_migration, should_crash, validate_migration_order,
};
use rusqlite::{Connection, TransactionBehavior};

const SCHEMA: &str = include_str!("new_store.sql");
const LAST_INCLUDED: &str = "v2-history-reference-indexes";

/// Make the empty database `conn` a store of the given role, in one
/// transaction. A crash leaves the database empty. The caller checks its
/// pages. False means another opener wrote to the database first.
pub(crate) fn create(
    conn: &mut Connection,
    ctx: &MigrationContext,
    passive: bool,
    faults: &dyn FaultInjector,
) -> Result<bool, StorageError> {
    create_with(conn, BASELINE_MIGRATIONS, ctx, passive, faults)
}

fn create_with(
    conn: &mut Connection,
    migrations: &[Migration],
    ctx: &MigrationContext,
    passive: bool,
    faults: &dyn FaultInjector,
) -> Result<bool, StorageError> {
    validate_migration_order(migrations)?;
    let included = migrations
        .iter()
        .position(|migration| migration.id == LAST_INCLUDED)
        .ok_or(StorageError::MigrationFailed { source: None })?;
    let ctx = MigrationContext {
        pages_checked_after_open: true,
        ..ctx.clone()
    };
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(StorageError::migration)?;
    let version: i64 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(StorageError::corrupt)?;
    if version != 0 || crate::schema::has_any_user_object(&tx)? {
        return Ok(false);
    }
    tx.execute_batch(SCHEMA).map_err(StorageError::migration)?;
    if should_crash(faults, FaultPoint::MigrateBetweenSteps) {
        return Err(StorageError::MigrationFailed { source: None });
    }
    // Migrations must not originate operations or queue work for a passive
    // store, so it stays an owner's until they have all run.
    for (index, migration) in migrations.iter().enumerate() {
        let checksum = expected_migration_checksum(migrations, index);
        if index <= included {
            record_migration(&tx, migration, &checksum, &ctx)?;
        } else {
            apply_migration(&tx, migration, &checksum, &ctx)?;
        }
    }
    if passive {
        tx.execute(
            "UPDATE engine_ownership SET store_role='passive' WHERE rowid_guard=1",
            [],
        )
        .map_err(StorageError::persist)?;
    }
    if should_crash(faults, FaultPoint::MigrateBeforeLedgerCommit) {
        return Err(StorageError::MigrationFailed { source: None });
    }
    tx.commit().map_err(StorageError::migration)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NoFaults;
    use crate::migration::{LedgerState, classify_ledger, run_migrations};
    use dohc_test_scratch::ScratchDir;

    fn strings(conn: &Connection, sql: &str) -> Vec<String> {
        conn.prepare(sql)
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    /// Every table, index, view and trigger in the order SQLite keeps them,
    /// which is the order triggers fire in, then every row of every table.
    fn contents(conn: &Connection) -> Vec<String> {
        let mut found = strings(
            conn,
            "SELECT type || ' ' || name || ' ' || tbl_name || ' ' || sql FROM sqlite_schema \
             WHERE sql IS NOT NULL ORDER BY rowid",
        );
        found.extend(strings(
            conn,
            "SELECT type || ' ' || name || ' ' || tbl_name FROM sqlite_schema \
             WHERE sql IS NULL ORDER BY name",
        ));
        for table in strings(
            conn,
            "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
        ) {
            let mut statement = conn.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
            let names: Vec<String> = statement.column_names().map(str::to_owned).collect();
            let mut rows = statement.query([]).unwrap();
            while let Some(row) = rows.next().unwrap() {
                let mut line = table.clone();
                for (index, name) in names.iter().enumerate() {
                    // The store's random name, and who checked its pages.
                    if !matches!(name.as_str(), "engine_uuid" | "integrity_ok") {
                        line += &format!(" {name}={:?}", row.get_ref(index).unwrap());
                    }
                }
                found.push(line);
            }
        }
        found.push(format!(
            "version {}",
            conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap()
        ));
        found
    }

    fn context() -> MigrationContext {
        MigrationContext {
            initial_root_token: Some("root".to_owned()),
            ..MigrationContext::current(1_000)
        }
    }

    fn replayed(migrations: &[Migration]) -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        run_migrations(&mut conn, migrations, &context(), &NoFaults).unwrap();
        conn
    }

    #[test]
    fn a_new_store_equals_one_that_ran_every_migration() {
        let mut created = Connection::open_in_memory().unwrap();
        assert!(create(&mut created, &context(), false, &NoFaults).unwrap());
        assert_eq!(contents(&created), contents(&replayed(BASELINE_MIGRATIONS)));
        assert_eq!(
            classify_ledger(&created, BASELINE_MIGRATIONS).unwrap(),
            LedgerState::Current
        );
        assert_eq!(
            strings(&created, "SELECT \"table\" FROM pragma_foreign_key_check"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn a_migration_added_after_the_schema_file_runs_on_a_new_store() {
        let mut migrations = BASELINE_MIGRATIONS.to_vec();
        migrations.push(Migration {
            ordinal: migrations.last().unwrap().ordinal + 1,
            id: "test-added-later",
            sql: "CREATE TABLE added_later (role TEXT); \
                  INSERT INTO added_later SELECT store_role FROM engine_ownership;",
            sets_user_version: None,
        });
        let mut created = Connection::open_in_memory().unwrap();
        assert!(create_with(&mut created, &migrations, &context(), false, &NoFaults).unwrap());
        assert_eq!(contents(&created), contents(&replayed(&migrations)));

        // It runs before the store becomes passive.
        let mut passive = Connection::open_in_memory().unwrap();
        assert!(create_with(&mut passive, &migrations, &context(), true, &NoFaults).unwrap());
        assert_eq!(strings(&passive, "SELECT role FROM added_later"), ["owner"]);
        assert!(crate::schema::store_is_passive(&passive).unwrap());
    }

    #[test]
    fn a_file_stamped_by_another_program_is_left_alone() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", 7).unwrap();
        assert!(!create(&mut conn, &context(), false, &NoFaults).unwrap());
        assert!(!crate::schema::has_any_user_object(&conn).unwrap());
    }

    #[test]
    fn a_store_another_opener_made_first_is_left_alone() {
        let mut conn = Connection::open_in_memory().unwrap();
        assert!(create(&mut conn, &context(), false, &NoFaults).unwrap());
        let before = contents(&conn);
        assert!(!create(&mut conn, &context(), true, &NoFaults).unwrap());
        assert_eq!(contents(&conn), before);
    }

    #[test]
    fn openers_of_one_new_path_agree_on_its_role() {
        for round in 0..8 {
            // The engine opens with a checkpointer and checks pages later.
            let engine = round % 2 == 1;
            let scratch = ScratchDir::new().unwrap();
            let path = scratch.join("engine.db");
            // Openers can also collide while turning WAL on, before any of
            // them creates the store.
            Connection::open(&path)
                .unwrap()
                .pragma_update(None, "journal_mode", "WAL")
                .unwrap();
            let start = std::sync::Barrier::new(4);
            let opened: Vec<_> = std::thread::scope(|scope| {
                let openers: Vec<_> = [false, true, false, true]
                    .into_iter()
                    .map(|passive| {
                        let (path, start) = (&path, &start);
                        scope.spawn(move || {
                            start.wait();
                            let opened = crate::schema::open_engine_db_configured(
                                path,
                                1_000,
                                Some("root"),
                                None,
                                engine,
                                passive,
                                None,
                                engine,
                            );
                            (passive, opened.map(|opened| opened.freshly_created))
                        })
                    })
                    .collect();
                openers
                    .into_iter()
                    .map(|opener| opener.join().unwrap())
                    .collect()
            });
            let conn = Connection::open(&path).unwrap();
            let role = crate::schema::store_is_passive(&conn).unwrap();
            let mut created = 0;
            for (passive, result) in opened {
                match result {
                    Ok(fresh) if passive == role => created += u32::from(fresh),
                    Err(StorageError::InvalidInput { .. }) if passive != role => {}
                    result => panic!("passive {passive}, store {role}: {result:?}"),
                }
            }
            assert_eq!(created, 1);
        }
    }

    #[cfg(feature = "fault-injection")]
    #[test]
    fn a_crash_leaves_the_database_empty_for_either_role() {
        struct CrashAt(FaultPoint);
        impl FaultInjector for CrashAt {
            fn poll(&self, point: FaultPoint) -> crate::faults::FaultAction {
                if point == self.0 {
                    crate::faults::FaultAction::Crash
                } else {
                    crate::faults::FaultAction::Continue
                }
            }
        }
        for point in [
            FaultPoint::MigrateBetweenSteps,
            FaultPoint::MigrateBeforeLedgerCommit,
        ] {
            for passive in [false, true] {
                let scratch = ScratchDir::new().unwrap();
                let path = scratch.join("engine.db");
                let mut conn = Connection::open(&path).unwrap();
                create(&mut conn, &context(), passive, &CrashAt(point)).unwrap_err();
                assert!(!crate::schema::has_any_user_object(&conn).unwrap());
                drop(conn);
                let opened = crate::schema::open_engine_db_with_store_role(
                    &path, 2_000, None, None, passive,
                )
                .unwrap();
                assert!(opened.freshly_created);
            }
        }
    }

    /// Writes `new_store.sql` from the migrations through [`LAST_INCLUDED`].
    #[test]
    #[ignore = "writes a source file"]
    fn write_the_schema_file() {
        let last = BASELINE_MIGRATIONS
            .iter()
            .position(|migration| migration.id == LAST_INCLUDED)
            .unwrap();
        let conn = replayed(&BASELINE_MIGRATIONS[..=last]);
        // SQLite makes a virtual table's own tables and `sqlite_sequence`.
        let mut file = strings(
            &conn,
            "SELECT sql || ';' FROM sqlite_schema WHERE sql IS NOT NULL \
             AND name NOT LIKE 'sqlite_%' \
             AND name NOT IN (SELECT name FROM pragma_table_list WHERE type='shadow') \
             ORDER BY rowid",
        );
        file.extend(strings(
            &conn,
            "SELECT 'INSERT INTO sqlite_sequence (name, seq) VALUES (' || quote(name) || ', ' \
             || seq || ');' FROM sqlite_sequence ORDER BY rowid",
        ));
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/new_store.sql");
        std::fs::write(path, file.join("\n") + "\n").unwrap();
    }
}
