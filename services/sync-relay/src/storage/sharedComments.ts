import { sharedCollectionOf } from "@dohc/security-contract/share-selector";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { parseStoredAnyShareSelectorJson } from "../shareFilter";
import type { StorageContext } from "./context";
import { notRefusedSql } from "./currentFiles";
import { threadCreateRows } from "./objectIndex";
import { sharedCollections } from "./sharedCollections";
import type { SqliteDb } from "./types";

// Which of a file's comment threads its share's people read. Sharing something shares its
// comments. Moving a file into a place that is already shared leaves its earlier threads with the
// owner. A thread is read whole or not at all, and everyone named at a place reads the same ones,
// but a link's copy has none from before the owner named its person.

type Row = Record<string, unknown>;

const MIGRATION_ID = "shared-comments-v1";
const NAMED_SHARES = `SELECT DISTINCT s.* FROM sync_relay_shares s
  JOIN sync_relay_share_grants g USING (share_id)
  WHERE g.status = 'active' AND g.principal_kind <> 'link' AND g.parent_grant_id IS NULL`;

const LATEST_PLACE = `SELECT * FROM sync_relay_shared_places
  WHERE workspace_id = ? AND path = ? ORDER BY place_id DESC LIMIT 1`;
const PLACES =
  "SELECT * FROM sync_relay_shared_places WHERE place_id IN (SELECT value FROM json_each(?))";
const NAMED_AT = "SELECT relay_seq FROM sync_relay_named_link_copies WHERE grant_id = ?";

/**
 * Keeps where main had each object and since when, as `sync_relay_object_paths` answers for now
 * only, and each path the owner shared, since when, and with which shared paths over or under it.
 * A new stream after a restore sets the sequence to 0: main has no file from then on. That lies
 * between two log entries, so it is half a step after the last one, as a share made then is.
 */
export function initializeSharedComments(db: SqliteDb): void {
  const keep = `BEGIN INSERT INTO sync_relay_object_places VALUES
    (NEW.workspace_id, NEW.object_id,
      (SELECT COALESCE(MAX(relay_seq), 0) FROM sync_relay_log) + 0.5 * (NEW.relay_seq = 0), NEW.path)
    ON CONFLICT DO UPDATE SET path = excluded.path; END;`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_object_places (
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      object_id TEXT NOT NULL, relay_seq REAL NOT NULL, path TEXT,
      PRIMARY KEY (workspace_id, object_id, relay_seq)
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS sync_relay_object_placed AFTER INSERT
      ON sync_relay_object_paths WHEN NEW.path IS NOT NULL ${keep}
    CREATE TRIGGER IF NOT EXISTS sync_relay_object_moved AFTER UPDATE OF path
      ON sync_relay_object_paths WHEN NEW.path IS NOT OLD.path ${keep}
    CREATE TABLE IF NOT EXISTS sync_relay_shared_places (
      place_id INTEGER PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
      path TEXT NOT NULL, since REAL NOT NULL, around TEXT NOT NULL,
      UNIQUE (workspace_id, path, place_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sync_relay_named_link_copies (
      grant_id TEXT PRIMARY KEY REFERENCES sync_relay_share_grants(grant_id) ON DELETE CASCADE,
      relay_seq INTEGER NOT NULL
    ) STRICT;`);
  if (db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(MIGRATION_ID))
    return;
  // Shares from before this start now, so they keep the comments they showed, also one Undo restores.
  db.exec(`INSERT INTO sync_relay_object_places
    SELECT workspace_id, object_id, relay_seq, path FROM sync_relay_object_paths WHERE path IS NOT NULL`);
  const storage = { db } as StorageContext;
  const undoable = `s.share_id IN
    (SELECT share_id FROM sync_relay_share_removals WHERE undone = 0 AND voided = 0)`;
  for (const share of db.prepare(`${NAMED_SHARES} OR ${undoable}`).all())
    for (const path of sharedPaths(storage, share)) startPlace(db, share, path, []);
  db.exec(`INSERT INTO sync_relay_migrations (migration_id, completed_at_ms)
    VALUES ('${MIGRATION_ID}', unixepoch() * 1000)`);
}

// What a share shares of main's files. A path inside another adds nothing. A canvas share's list
// ends in "/", as only its records do, and counts until another list takes its place.
function sharedPaths(storage: StorageContext, share: Row): string[] {
  const selector = parseStoredAnyShareSelectorJson(String(share.selector_json));
  if (!selector || "kind" in selector || selector.versionId !== null) return [];
  const { paths } = selector;
  const lists = sharedCollections(storage, String(share.share_id))?.active ?? [];
  return [
    ...paths.filter((path) => !paths.some((other) => path.startsWith(`${other}/`))),
    ...lists.map((list) => `${list}/`),
  ];
}

function startPlace(db: SqliteDb, share: Row, path: string, around: string[]): void {
  db.prepare(
    `INSERT INTO sync_relay_shared_places (workspace_id, path, since, around)
      SELECT ?1, ?2, COALESCE(MAX(seq), 0), (SELECT json_group_array(place_id) FROM
        (SELECT MAX(place_id) AS place_id FROM sync_relay_shared_places
          WHERE workspace_id = ?1 AND path IN (SELECT value FROM json_each(?3)) GROUP BY path))
        FROM (SELECT MAX(relay_seq) AS seq FROM sync_relay_log UNION ALL
          SELECT MAX(relay_seq) FROM sync_relay_object_places WHERE workspace_id = ?1)`,
  ).run(String(share.workspace_id), path, JSON.stringify(around));
}

/**
 * The owner just named someone with this grant. Each path nobody else is named at is shared from
 * here on. Undo of a removal names nobody new, so the path goes on from where it was.
 */
export function startSharing(storage: StorageContext, grantId: string): void {
  const { db } = storage;
  const share = db.prepare(`${NAMED_SHARES} AND g.grant_id = ?`).get(grantId)!;
  const shared = db
    .prepare(`${NAMED_SHARES} AND s.workspace_id = ? AND g.grant_id <> ?`)
    .all(String(share.workspace_id), grantId)
    .flatMap((other) => sharedPaths(storage, other));
  const folder = (path: string) => (path.endsWith("/") ? path : `${path}/`);
  for (const path of sharedPaths(storage, share))
    if (!shared.includes(path)) {
      const nested = (other: string) =>
        folder(other).startsWith(folder(path)) || folder(path).startsWith(folder(other));
      startPlace(db, share, path, shared.filter(nested));
    }
}

/**
 * The owner just named the person a link's copy belongs to. That copy read the log up to here
 * without comments, so it reads the threads that start from here on. Someone already named on the
 * share goes on as they were.
 */
export function nameLinkCopy(storage: StorageContext, grantId: string): void {
  storage.db
    .prepare(
      `INSERT INTO sync_relay_named_link_copies SELECT grant_id, COALESCE(
        (SELECT MIN(COALESCE(n.relay_seq, 0)) FROM sync_relay_share_grants o
          LEFT JOIN sync_relay_named_link_copies n USING (grant_id)
          WHERE o.share_id = g.share_id AND o.principal_user_id = g.principal_user_id
            AND o.grant_id <> g.grant_id AND o.status = 'active' AND o.parent_grant_id IS NULL),
        (SELECT MAX(relay_seq) FROM sync_relay_log), 0)
        FROM sync_relay_share_grants g WHERE grant_id = ?`,
    )
    .run(grantId);
  startSharing(storage, grantId);
}

export type ThreadShown = ReturnType<typeof threadShown>;

/**
 * Whether the person the owner named with this grant reads a thread on an object, now at `path`.
 * Reads nothing until asked, and each thread once, so one serves a single request.
 */
export function threadShown(storage: StorageContext, shareId: string, grantId: string) {
  const read = (sql: string, ...values: (string | number)[]) =>
    storage.db.prepare(sql).all(...values);
  let known: { workspaceId: string; paths: string[]; lists: string[] } | undefined;
  const share = () => {
    if (known) return known;
    const row = read("SELECT * FROM sync_relay_shares WHERE share_id = ?", shareId)[0]!;
    const workspaceId = String(row.workspace_id);
    const lists = storage.canvasListFolders(workspaceId).map((it) => `${pathCollisionKey(it)}/`);
    return (known = { workspaceId, paths: sharedPaths(storage, row), lists });
  };
  const covers = (shared: string, path: unknown): boolean => {
    if (typeof path !== "string") return false;
    if (shared.endsWith("/")) return sharedCollectionOf([shared.slice(0, -1)], path) !== null;
    // A canvas's own path leaves out the lists in it, as its share does.
    const inList = () => share().lists.some((list) => pathCollisionKey(path).startsWith(list));
    return (path === shared || path.startsWith(`${shared}/`)) && !inList();
  };
  // Where main had the object at `seq`. A computer can send a thread before its file: it counts
  // where the file then arrived, and where the thread says it was. A file the server had only in
  // another version wasn't on main.
  const placesAt = (objectId: string, seq: number, hint: unknown): unknown[] => {
    const at = [share().workspaceId, objectId, seq];
    // The last place by then, or else the first one after it.
    const [place] = read(
      `SELECT path, relay_seq FROM sync_relay_object_places WHERE workspace_id = ?1 AND object_id = ?2
        ORDER BY relay_seq > ?3, abs(relay_seq - ?3) LIMIT 1`,
      ...at,
    );
    if (!place || Number(place.relay_seq) <= seq) return [place?.path];
    // Main may have refused the file first, where that computer had it.
    const sent = read(
      `SELECT path, version_id <> 'main' OR ${notRefusedSql("m")} AS elsewhere
        FROM sync_relay_object_moments m
        WHERE workspace_id = ? AND object_id = ? AND relay_seq <= ?`,
      ...at,
    );
    if (sent.some((moment) => moment.elsewhere)) return [null];
    return [place.path, hint ?? place.path, ...sent.map((moment) => moment.path)];
  };
  const ask = (objectId: string, threadId: string, path: string): boolean => {
    const { workspaceId, paths } = share();
    const root = paths.find((each) => covers(each, path)) ?? "";
    const [place] = read(LATEST_PLACE, workspaceId, root);
    const [thread] = threadCreateRows(storage, workspaceId, threadId);
    // The op in hand starts a thread the log doesn't have, now, where the file is.
    if (!place || !thread) return place !== undefined;
    const started = Number(thread.relay_seq);
    const [named] = read(NAMED_AT, grantId);
    if (started <= Number(named?.relay_seq ?? 0)) return false;
    const hint: unknown = JSON.parse(String(thread.payload_json)).linkedPathHint;
    // Each place is asked once: shares inside each other name the same ones many times.
    const asked = new Map<unknown, boolean>();
    const reads = (place: Row): boolean => {
      const since = Number(place.since);
      const then = placesAt(objectId, Math.max(started, since), hint);
      const at = (shared: Row) => then.every((each) => covers(String(shared.path), each));
      if (!at(place)) return false;
      if (started >= since) return true;
      // Older than the share. Whoever had the file through a path around it must read it too.
      const around = read(PLACES, String(place.around)).filter(at);
      return around.every((other) => {
        if (!asked.has(other.place_id)) asked.set(other.place_id, reads(other));
        return asked.get(other.place_id);
      });
    };
    return reads(place);
  };
  const answers = new Map<string, boolean>();
  return (objectId: string, threadId: string, path: string): boolean => {
    const key = JSON.stringify([objectId, threadId, path]);
    if (!answers.has(key)) answers.set(key, ask(objectId, threadId, path));
    return answers.get(key)!;
  };
}
