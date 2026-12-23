use super::{resolver::Resolver, sql};
use dohc_engine_storage::StorageError;
use rusqlite::{Connection, params};
use std::sync::{Arc, Mutex};

type Key = (String, String, i64, i64);
/// What one open home's lookups may hold together, across its versions. A path
/// costs its own length and 32 bytes, so this fits about 200,000 files.
const MAX_BYTES: usize = 16 * 1024 * 1024;
#[derive(Default)]
pub(crate) struct Cache {
    entries: Vec<(Key, Arc<Resolver>)>,
    closed: bool,
}
impl Cache {
    pub(crate) fn close(&mut self) {
        self.closed = true;
        self.entries.clear();
    }
}
pub(crate) struct Prepared {
    cache: Arc<Mutex<Cache>>,
    key: Key,
    resolver: Option<Arc<Resolver>>,
    paths: Vec<String>,
}
impl Prepared {
    // Building and evicting lookups stay off the actor.
    pub(crate) fn build(self) -> Arc<Resolver> {
        if let Some(resolver) = self.resolver {
            return resolver;
        }
        let resolver = Arc::new(Resolver::new(self.paths));
        let bytes = resolver.bytes();
        let mut cache = self.cache.lock().unwrap();
        if !cache.closed && bytes <= MAX_BYTES {
            cache
                .entries
                .retain(|(key, _)| key.0 != self.key.0 || key.1 != self.key.1);
            while cache.entries.len() >= 4
                || cache.entries.iter().map(|e| e.1.bytes()).sum::<usize>() + bytes > MAX_BYTES
            {
                cache.entries.remove(0);
            }
            cache.entries.push((self.key, resolver.clone()));
        }
        resolver
    }
}
pub(crate) fn track_revisions(conn: &Connection) -> Result<(), StorageError> {
    // TEMP state is connection-local, transactional, and also works on read-only stores.
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS link_resolver_revision(workspace_id TEXT,version_id TEXT,revision INTEGER NOT NULL,PRIMARY KEY(workspace_id,version_id));
         CREATE TEMP TRIGGER IF NOT EXISTS resolver_alias_insert AFTER INSERT ON main.path_aliases BEGIN
           INSERT INTO link_resolver_revision VALUES(NEW.workspace_id,NEW.version_id,1) ON CONFLICT(workspace_id,version_id) DO UPDATE SET revision=revision+1; END;
         CREATE TEMP TRIGGER IF NOT EXISTS resolver_alias_delete AFTER DELETE ON main.path_aliases BEGIN
           INSERT INTO link_resolver_revision VALUES(OLD.workspace_id,OLD.version_id,1) ON CONFLICT(workspace_id,version_id) DO UPDATE SET revision=revision+1; END;
         CREATE TEMP TRIGGER IF NOT EXISTS resolver_alias_update AFTER UPDATE ON main.path_aliases WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.version_id IS NOT NEW.version_id OR OLD.path IS NOT NEW.path OR OLD.object_id IS NOT NEW.object_id BEGIN
           INSERT INTO link_resolver_revision VALUES(OLD.workspace_id,OLD.version_id,1) ON CONFLICT(workspace_id,version_id) DO UPDATE SET revision=revision+1;
           INSERT INTO link_resolver_revision VALUES(NEW.workspace_id,NEW.version_id,1) ON CONFLICT(workspace_id,version_id) DO UPDATE SET revision=revision+1; END;
         CREATE TEMP TRIGGER IF NOT EXISTS resolver_secret_insert AFTER INSERT ON main.secret_files BEGIN
           INSERT INTO link_resolver_revision VALUES(NEW.workspace_id,NEW.version_id,1) ON CONFLICT(workspace_id,version_id) DO UPDATE SET revision=revision+1; END;
         CREATE TEMP TRIGGER IF NOT EXISTS resolver_secret_delete AFTER DELETE ON main.secret_files BEGIN
           INSERT INTO link_resolver_revision VALUES(OLD.workspace_id,OLD.version_id,1) ON CONFLICT(workspace_id,version_id) DO UPDATE SET revision=revision+1; END;"
    ).map_err(sql)
}
/// Changes whenever a file of the version is added, renamed or removed,
/// protected files included.
pub(crate) fn revision(
    conn: &Connection,
    ws: &str,
    version: &str,
) -> Result<(i64, i64), StorageError> {
    track_revisions(conn)?;
    let revision = conn.query_row("SELECT coalesce((SELECT revision FROM link_resolver_revision WHERE workspace_id=?1 AND version_id=?2),0)", params![ws, version], |r| r.get(0)).map_err(sql)?;
    // Other connections cannot run our TEMP triggers (notably a read-only actor).
    let external = conn
        .pragma_query_value(None, "data_version", |r| r.get(0))
        .map_err(sql)?;
    Ok((revision, external))
}
// Never call inside write_with: rollback could reuse a revision with uncommitted aliases.
pub(crate) fn prepare(
    conn: &Connection,
    cache: &Arc<Mutex<Cache>>,
    ws: &str,
    version: &str,
) -> Result<Prepared, StorageError> {
    let (revision, external) = revision(conn, ws, version)?;
    let key = (ws.to_owned(), version.to_owned(), revision, external);
    let resolver = cache
        .lock()
        .unwrap()
        .entries
        .iter()
        .find(|e| e.0 == key)
        .map(|e| e.1.clone());
    let paths = if resolver.is_none() {
        Resolver::paths_for_version(conn, ws, version)?
    } else {
        Vec::new()
    };
    Ok(Prepared {
        cache: cache.clone(),
        key,
        resolver,
        paths,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn conn() -> Connection {
        filled(Connection::open_in_memory().unwrap())
    }
    fn filled(c: Connection) -> Connection {
        c.execute_batch("CREATE TABLE path_aliases(workspace_id TEXT,version_id TEXT,path TEXT,object_id TEXT); CREATE TABLE secret_files(workspace_id TEXT,version_id TEXT,path TEXT); INSERT INTO path_aliases VALUES('ws','main','a.md','a'),('ws','fork','b.md','b');").unwrap();
        c
    }
    fn get(c: &Connection, cache: &Arc<Mutex<Cache>>, version: &str) -> Arc<Resolver> {
        prepare(c, cache, "ws", version).unwrap().build()
    }
    #[test]
    fn aliases_invalidate_only_the_changed_version_and_roll_back() {
        let c = conn();
        let cache = Arc::default();
        let main = get(&c, &cache, "main");
        let fork = get(&c, &cache, "fork");
        c.execute_batch("UPDATE path_aliases SET path=path;")
            .unwrap();
        assert!(Arc::ptr_eq(&main, &get(&c, &cache, "main")));
        c.execute_batch("UPDATE path_aliases SET path='renamed.md' WHERE version_id='fork';")
            .unwrap();
        assert!(Arc::ptr_eq(&main, &get(&c, &cache, "main")));
        let renamed = get(&c, &cache, "fork");
        assert!(!Arc::ptr_eq(&fork, &renamed));
        assert_eq!(renamed.resolve("s.md", "renamed"), Some("renamed.md"));
        c.execute_batch("BEGIN; DELETE FROM path_aliases; ROLLBACK;")
            .unwrap();
        assert!(Arc::ptr_eq(&main, &get(&c, &cache, "main")));
        c.execute_batch("INSERT INTO path_aliases VALUES('ws','main','x.md','x');")
            .unwrap();
        let inserted = get(&c, &cache, "main");
        assert_eq!(inserted.resolve("s.md", "x"), Some("x.md"));
        c.execute_batch("DELETE FROM path_aliases WHERE path='x.md';")
            .unwrap();
        assert_eq!(get(&c, &cache, "main").resolve("s.md", "x"), None);
    }
    #[test]
    fn a_protected_file_moved_alone_changes_the_revision() {
        // A pull moves one by adding it at its new path and deleting the old.
        let c = conn();
        let at = |version| revision(&c, "ws", version).unwrap();
        let (main, fork) = (at("main"), at("fork"));
        c.execute_batch("INSERT INTO secret_files VALUES('ws','main','Docs/.env');")
            .unwrap();
        let added = at("main");
        assert_ne!(added, main);
        c.execute_batch("DELETE FROM secret_files;").unwrap();
        assert_ne!(at("main"), added);
        assert_eq!(at("fork"), fork);
    }
    #[test]
    fn a_large_home_keeps_its_lookup_until_a_path_changes() {
        let c = conn();
        c.execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<49999)
             INSERT INTO path_aliases SELECT 'ws','main',printf('Projects/folder-%d/reference/note-%d.md',i/24,i),'o'||i FROM n;",
        )
        .unwrap();
        let cache = Arc::default();
        let first = get(&c, &cache, "main");
        assert_eq!(
            first.resolve("s.md", "note-49999"),
            Some("Projects/folder-2083/reference/note-49999.md")
        );
        assert!(Arc::ptr_eq(&first, &get(&c, &cache, "main")));
        c.execute_batch("INSERT INTO path_aliases VALUES('ws','main','new.md','new');")
            .unwrap();
        assert_eq!(
            get(&c, &cache, "main").resolve("s.md", "new"),
            Some("new.md")
        );
    }
    #[test]
    fn a_write_from_another_connection_is_seen() {
        let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
        let db = scratch.join("links.db");
        let writer = filled(Connection::open(&db).unwrap());
        let reader = Connection::open(&db).unwrap();
        let cache = Arc::default();
        let first = get(&reader, &cache, "main");
        assert!(Arc::ptr_eq(&first, &get(&reader, &cache, "main")));
        writer
            .execute_batch("UPDATE path_aliases SET path='renamed.md' WHERE version_id='main';")
            .unwrap();
        let renamed = get(&reader, &cache, "main");
        assert_eq!(renamed.resolve("s.md", "renamed"), Some("renamed.md"));
        assert_eq!(renamed.resolve("s.md", "a"), None);
    }
}
