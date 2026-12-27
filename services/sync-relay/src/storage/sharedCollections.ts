import {
  SHARED_COLLECTION_DEFINITION,
  sharedCollectionOf,
} from "@dohc/security-contract/share-selector";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { validateUserWritePath } from "@dohc/workspace-core";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import { badRequest } from "../errors";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import type { StorageContext } from "./context";
import { currentFileObjectId, notRefusedSql } from "./currentFiles";
import type { SqliteDb } from "./types";

// The Document Collections a canvas share includes (ADR 0023). Each row pins
// the list the owner chose: the object that was `<path>/collection.yaml` when
// they shared it, the log position they shared it at, and the position where
// another object first took its place, if one did. They live beside the
// share's selector, which keeps naming the canvas alone, so code that reads
// only the selector never reaches a list.

export const MAX_SHARED_COLLECTION_PATH_CHARS = 1024;

export function initializeSharedCollectionSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_relay_canvas_share_collections (
      share_id TEXT NOT NULL REFERENCES sync_relay_shares(share_id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      object_id TEXT NOT NULL,
      since INTEGER NOT NULL,
      replaced INTEGER,
      PRIMARY KEY (share_id, path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_sync_relay_canvas_share_collections_object
      ON sync_relay_canvas_share_collections(object_id);
  `);
}

/** What a canvas share reaches of its lists now. Holds no owner-side id, so it can be serialized. */
export interface SharedCollections {
  /** Every folder the owner included. */
  readonly paths: readonly string[];
  /** Those still holding the list the owner included. A list that left its folder never returns. */
  readonly active: readonly string[];
  /** The path where this object is a current file on main, or null. */
  currentPath(objectId: string): string | null;
  /**
   * Whether the share may name `path`, inside an included folder, for this
   * object's `momentId`: it was in that list then and still when the owner
   * shared it, or it was there later while the share still reached the list.
   */
  held(objectId: string, path: string, momentId: unknown): boolean;
  /** Whether this object's `momentId` ended a list by taking its definition's place at `path`. */
  replaced(objectId: string, path: string, momentId: unknown): boolean;
}

interface Included {
  path: string;
  objectId: string;
  since: number;
  /** The log position where the pinned list stopped being the one here, or null. */
  ended: number | null;
}

/** Null when the share includes no Document Collection. */
export function sharedCollections(
  storage: StorageContext,
  shareId: string,
): SharedCollections | null {
  const rows = storage.db
    .prepare(
      `SELECT s.workspace_id, c.path, c.object_id, c.since, c.replaced
         FROM sync_relay_canvas_share_collections c JOIN sync_relay_shares s ON s.share_id = c.share_id
        WHERE c.share_id = ? ORDER BY c.path`,
    )
    .all(shareId);
  if (!rows.length) return null;
  const workspaceId = String(rows[0]!.workspace_id);
  const included = new Map<string, Included>();
  for (const row of rows) {
    const list = {
      path: String(row.path),
      objectId: String(row.object_id),
      since: Number(row.since),
    };
    const replaced = row.replaced === null ? null : Number(row.replaced);
    included.set(list.path, { ...list, ended: endOf(storage, workspaceId, list, replaced) });
  }
  const paths = [...included.keys()];
  const currentPaths = new Map<string, string | null>();
  const placed = new Map<string, boolean>();
  const away = new Map<string, number>();
  const objectAt = (path: string) =>
    currentFileObjectId(storage, { workspaceId, versionId: "main", path }) ?? null;
  return {
    paths,
    active: paths.filter((path) => included.get(path)!.ended === null),
    currentPath(objectId) {
      let path = currentPaths.get(objectId);
      if (path === undefined) {
        const latest = storage.objectCurrentPath(workspaceId, objectId);
        path = latest && objectAt(latest) === objectId ? latest : null;
        currentPaths.set(objectId, path);
      }
      return path;
    },
    held(objectId, path, momentId) {
      const list = included.get(sharedCollectionOf(paths, path) ?? "");
      if (!list) return false;
      if (path === `${list.path}/${SHARED_COLLECTION_DEFINITION}`)
        return objectId === list.objectId;
      const at = momentSeq(storage, workspaceId, objectId, momentId);
      if (at === null) return false;
      const key = JSON.stringify([list.path, objectId]);
      if (at <= list.since) {
        // A file that left before the share and came back since is known from its return.
        let left = away.get(key);
        if (left === undefined) {
          left = lastAway(storage, workspaceId, objectId, list);
          away.set(key, left);
        }
        if (at <= left) return false;
      }
      let inList = placed.get(key);
      if (inList === undefined) {
        inList = wasInList(storage, workspaceId, objectId, list);
        placed.set(key, inList);
      }
      return (
        inList &&
        (list.ended === null || namedBefore(storage, workspaceId, objectId, path, list.ended))
      );
    },
    replaced(objectId, path, momentId) {
      const list = included.get(sharedCollectionOf(paths, path) ?? "");
      return (
        list !== undefined &&
        list.ended !== null &&
        path === `${list.path}/${SHARED_COLLECTION_DEFINITION}` &&
        objectId !== list.objectId &&
        momentSeq(storage, workspaceId, objectId, momentId) === list.ended
      );
    },
  };
}

function momentSeq(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
  momentId: unknown,
): number | null {
  if (typeof momentId !== "string") return null;
  const row = storage.db
    .prepare(
      `SELECT MIN(relay_seq) AS relay_seq
         FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_identity
        WHERE ${notRefusedSql("m")} AND workspace_id = ? AND object_id = ? AND moment_id = ? AND version_id = 'main'`,
    )
    .get(workspaceId, objectId, momentId);
  return row?.relay_seq == null ? null : Number(row.relay_seq);
}

// The last log position before the share where the object was outside the list, or 0.
function lastAway(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
  list: Included,
): number {
  return storage.db
    .prepare(
      `SELECT path, MAX(relay_seq) AS relay_seq
         FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_latest
        WHERE ${notRefusedSql("m")} AND workspace_id = ? AND version_id = 'main' AND object_id = ? AND relay_seq <= ?
        GROUP BY path`,
    )
    .all(workspaceId, objectId, list.since)
    .reduce(
      (last, { path, relay_seq }) =>
        typeof path === "string" && sharedCollectionOf([list.path], path) !== null
          ? last
          : Math.max(last, Number(relay_seq)),
      0,
    );
}

// The object's path at `relaySeq` on main: null when it was deleted or not there yet.
function latestPath(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
  relaySeq: number,
): string | null {
  const row = storage.db
    .prepare(
      `SELECT path FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_latest
        WHERE ${notRefusedSql("m")} AND workspace_id = ? AND version_id = 'main' AND object_id = ? AND relay_seq <= ?
        ORDER BY relay_seq DESC LIMIT 1`,
    )
    .get(workspaceId, objectId, relaySeq);
  return typeof row?.path === "string" ? row.path : null;
}

function endOf(
  storage: StorageContext,
  workspaceId: string,
  list: Omit<Included, "ended">,
  replaced: number | null,
): number | null {
  const definition = `${list.path}/${SHARED_COLLECTION_DEFINITION}`;
  const left = storage.db
    .prepare(
      `SELECT MIN(relay_seq) AS relay_seq
         FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_latest
        WHERE ${notRefusedSql("m")} AND workspace_id = ? AND version_id = 'main' AND object_id = ? AND relay_seq > ?
          AND path IS NOT ?`,
    )
    .get(workspaceId, list.objectId, list.since, definition);
  const ends = [left?.relay_seq, replaced].flatMap((seq) => (seq == null ? [] : [Number(seq)]));
  if (ends.length) return Math.min(...ends);
  const current = currentFileObjectId(storage, {
    workspaceId,
    versionId: "main",
    path: definition,
  });
  return current === list.objectId ? null : list.since;
}

/**
 * Ends the lists whose definition another object just became, for good, even if
 * the first one returns. Called once a file landed at `path` on main: a
 * conflicting file that the current one outlasts ends nothing.
 */
export function endReplacedCollections(
  storage: StorageContext,
  workspaceId: string,
  path: string,
  relaySeq: number,
): void {
  const suffix = `/${SHARED_COLLECTION_DEFINITION}`;
  if (!path.endsWith(suffix)) return;
  storage.db
    .prepare(
      `UPDATE sync_relay_canvas_share_collections SET replaced = ?
        WHERE path = ? AND replaced IS NULL AND object_id <> ?
          AND share_id IN (SELECT share_id FROM sync_relay_shares WHERE workspace_id = ?)`,
    )
    .run(
      relaySeq,
      path.slice(0, -suffix.length),
      currentFileObjectId(storage, { workspaceId, versionId: "main", path }) ?? "",
      workspaceId,
    );
}

function wasInList(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
  list: Included,
): boolean {
  const inList = (path: unknown) =>
    typeof path === "string" && sharedCollectionOf([list.path], path) !== null;
  if (inList(latestPath(storage, workspaceId, objectId, list.since))) return true;
  return storage.db
    .prepare(
      `SELECT DISTINCT path
         FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_latest
        WHERE ${notRefusedSql("m")} AND workspace_id = ? AND version_id = 'main' AND object_id = ?
          AND relay_seq > ? AND relay_seq < ?`,
    )
    .all(workspaceId, objectId, list.since, list.ended ?? Number.MAX_SAFE_INTEGER)
    .some((row) => inList(row.path));
}

function namedBefore(
  storage: StorageContext,
  workspaceId: string,
  objectId: string,
  path: string,
  relaySeq: number,
): boolean {
  return (
    storage.db
      .prepare(
        `SELECT 1 FROM sync_relay_object_moments AS m INDEXED BY idx_sync_relay_object_moments_path
          WHERE ${notRefusedSql("m")} AND workspace_id = ? AND version_id = 'main' AND path = ? AND relay_seq < ?
            AND object_id = ? LIMIT 1`,
      )
      .get(workspaceId, path, relaySeq, objectId) !== undefined
  );
}

/** The folders a request names, each one a share could include. Whether a list is there is checked at insert. */
export function parseSharedCollectionPaths(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest("collections must be an array of list folders.");
  const seen = new Set<string>();
  return value.map((path: unknown) => {
    if (
      typeof path !== "string" ||
      path.length > MAX_SHARED_COLLECTION_PATH_CHARS ||
      !isCollectionFolder(path)
    )
      throw badRequest(
        `Each of collections must be a list's folder in this home, at most ${MAX_SHARED_COLLECTION_PATH_CHARS} characters.`,
      );
    const key = pathCollisionKey(path);
    if (seen.has(key)) throw badRequest("Name each list once.");
    seen.add(key);
    return path;
  });
}

function isCollectionFolder(path: string): boolean {
  const definition = validateUserWritePath(`${path}/${SHARED_COLLECTION_DEFINITION}`);
  return (
    path !== "" &&
    definition.ok &&
    definition.normalized === `${path}/${SHARED_COLLECTION_DEFINITION}` &&
    classifyEngineFilePath(definition.normalized).kind === "tracked" &&
    // A share of a canvas reaches the canvas itself already, never as a list.
    !CanvasFolder.safeParse(path).success &&
    pathCollisionKey(path.split("/", 1)[0]!) !== "shared-with-me"
  );
}

/** How many records each folder's list holds on main now, for the owner who shared them. */
export function sharedCollectionRecords(
  storage: StorageContext,
  workspaceId: string,
  paths: readonly string[],
): { path: string; records: number }[] {
  const files = storage.db.prepare(
    `SELECT path FROM sync_relay_current_files
      WHERE workspace_id = ? AND version_id = 'main' AND path > ? AND path < ?`,
  );
  return paths.map((path) => ({
    path,
    // "0" follows "/", so this range is everything beneath the folder.
    records: files
      .all(workspaceId, `${path}/`, `${path}0`)
      .map((row) => String(row.path))
      .filter(
        (file) =>
          file !== `${path}/${SHARED_COLLECTION_DEFINITION}` &&
          sharedCollectionOf([path], file) !== null,
      ).length,
  }));
}

/** Pins each list to the file that defines it now. The caller owns the relay transaction. */
export function insertSharedCollections(
  storage: StorageContext,
  share: { shareId: string; workspaceId: string },
  paths: readonly string[],
): void {
  if (!paths.length) return;
  const since = storage.shareLogHead(share.workspaceId);
  const insert = storage.db.prepare(
    "INSERT INTO sync_relay_canvas_share_collections (share_id, path, object_id, since) VALUES (?, ?, ?, ?)",
  );
  for (const path of paths) {
    const objectId = currentFileObjectId(storage, {
      workspaceId: share.workspaceId,
      versionId: "main",
      path: `${path}/${SHARED_COLLECTION_DEFINITION}`,
    });
    if (objectId === undefined)
      throw badRequest(`No list is at ${path}. Sync this home, then share again.`);
    insert.run(share.shareId, path, objectId, since);
  }
}
