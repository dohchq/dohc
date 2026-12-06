import type { CacheStore, Row, Sql } from "./keptStore";

// The read cache's rows in cache.db (keptStore.ts): one row per view in `view_rows` plus scope metadata in `scopes`,
// and one workspace list and one chosen workspace per account in `lists`. Each scope's views are kept under
// SCOPE_MAX_BYTES, and all scopes' under TOTAL_MAX_BYTES, by deleting the scopes used least recently. Cold launch
// reads only listing rows (`listing = 1`) and lightweight metadata for non-listing rows using read-only queries (no
// write lock), hydrating non-listing bodies on demand by primary key. Writes update only dirty views instead of
// rewriting the entire workspace blob. Nothing here rejects: a cache that can't be read or written answers as empty.

/** One view as cache.db keeps it. */
export interface SavedView {
  readonly id: string;
  readonly value: unknown;
  readonly cursor: string | null;
  readonly stale: boolean;
  readonly prefetched?: boolean;
}

/** Lightweight metadata for a non-listing view still resting on disk until opened or prefetched. */
export interface SavedViewMeta {
  readonly id: string;
  readonly cursor: string | null;
  readonly stale: boolean;
  readonly prefetched?: boolean;
}

/** Two-tier cold restore: eager listing views plus metadata for on-demand views. */
export interface ScopeRestore {
  readonly views: readonly SavedView[];
  readonly lazy: readonly SavedViewMeta[];
}

/** One incremental write batch: dirty views to upsert and unloaded view IDs to mark stale. */
export interface DirtyWrite {
  readonly views: readonly SavedView[];
  readonly staleIds?: readonly string[];
}

export interface CacheRows {
  /** Eager listing views + lightweight metadata for non-listing views, with no write transaction. */
  readListings(scope: string): Promise<ScopeRestore>;
  /** One view's full row by primary key, with no write transaction. */
  readView(scope: string, viewId: string): Promise<SavedView | null>;
  /** One view ID across several scopes in a single read-only query, without touching LRU. */
  readViews(scopes: readonly string[], viewId: string): Promise<ReadonlyMap<string, SavedView>>;
  /** Saves only changed views (and stale flags for unloaded views) soon. */
  write(scope: string, dirty: () => DirtyWrite): void;
  /** Saves now every scope that waits to be saved. */
  flush(): Promise<void>;
  /** Deletes the scope's views, and drops a write of them that hasn't landed. */
  remove(scope: string): Promise<void>;
  /** Deletes cache.db, and drops every write that hasn't landed. */
  removeAll(): Promise<void>;
  /** Deletes every scope's views but those of `scopes`, and drops the others' writes that haven't landed. */
  keep(scopes: readonly string[]): Promise<void>;
  /** The workspace list, or the chosen workspace, last saved for the account `scope`, unchecked, or null. */
  readList(scope: string): Promise<unknown>;
  /** Saves the account's workspace list, or its chosen workspace, now. */
  writeList(scope: string, workspaces: unknown): Promise<void>;
}

export const WRITE_DELAY_MS = 1000;
export const WRITE_MAX_DELAY_MS = 5000;
export const WRITE_INTERVAL_MS = 30_000;
export const SCOPE_MAX_BYTES = 10 * 1024 * 1024;
export const TOTAL_MAX_BYTES = 25 * 1024 * 1024;

const LISTING_VIEW_IDS: ReadonlySet<string> = new Set([
  "files",
  "chats",
  "apps",
  "collections",
  "documentCollections",
  "directConversations",
]);

interface PendingJob {
  readonly dirty: () => DirtyWrite;
  readonly first: number;
  readonly due: number;
}

export function createCacheRows(
  store: CacheStore,
  options: {
    readonly scopeMaxBytes?: number;
    readonly totalMaxBytes?: number;
    readonly now?: () => number;
  } = {},
): CacheRows {
  const scopeMaxBytes = options.scopeMaxBytes ?? SCOPE_MAX_BYTES;
  const totalMaxBytes = options.totalMaxBytes ?? TOTAL_MAX_BYTES;
  const now = options.now ?? Date.now;
  /** When each scope's last write began, this run. */
  const written = new Map<string, number>();
  /** Scopes read since the last write transaction, flushed lazily to keep cold reads lock-free. */
  const touched = new Map<string, number>();
  const pending = new Map<string, PendingJob>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const known = new WeakMap<object, Part>();

  /** The last change asked for, which settles after every one before it. */
  let last: Promise<void> = Promise.resolve();
  const change = (body: (sql: Sql) => Promise<unknown>) =>
    (last = store.transaction(body).then(
      () => undefined,
      () => undefined,
    ));

  async function flushTouched(sql: Sql) {
    if (touched.size === 0) return;
    const entries = [...touched.entries()];
    touched.clear();
    for (const [scope, at] of entries) {
      await sql.run("UPDATE scopes SET used_at = MAX(used_at, ?) WHERE scope = ?", [at, scope]);
    }
  }

  /** Trims one scope's rows to `scopeMaxBytes`, keeping listings and newest views first, and updates `scopes`. */
  async function trimScope(sql: Sql, scope: string, usedAt: number) {
    const rows = await sql.all(
      "SELECT view_id, bytes FROM view_rows WHERE scope = ? ORDER BY listing DESC, updated_at DESC",
      [scope],
    );
    let keptBytes = 0;
    let keptCount = 0;
    for (const row of rows) {
      const viewId = String(row.view_id);
      const rowBytes = Number(row.bytes);
      if (keptBytes + rowBytes > scopeMaxBytes) {
        await sql.run("DELETE FROM view_rows WHERE scope = ? AND view_id = ?", [scope, viewId]);
      } else {
        keptBytes += rowBytes;
        keptCount += 1;
      }
    }
    if (keptCount === 0) {
      await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
    } else {
      await sql.run(
        `INSERT INTO scopes (scope, used_at, bytes) VALUES (?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET used_at = MAX(used_at, excluded.used_at), bytes = excluded.bytes`,
        [scope, usedAt, keptBytes],
      );
    }
  }

  /** Keeps the scopes used most recently whose views fit under the total cap, and deletes the rest. */
  async function trimTotal(sql: Sql) {
    let total = 0;
    for (const row of await sql.all("SELECT scope, bytes FROM scopes ORDER BY used_at DESC", [])) {
      total += Number(row.bytes);
      if (total > totalMaxBytes) {
        const scope = String(row.scope);
        await sql.run("DELETE FROM view_rows WHERE scope = ?", [scope]);
        await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
      }
    }
  }

  /** Sets the timer for the next scope that's due. */
  function arm() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (pending.size === 0) return;
    const next = Math.min(...[...pending.values()].map((waiting) => waiting.due));
    timer = setTimeout(() => void save(false), Math.max(0, next - now()));
  }

  function schedule(scope: string, make: (first: number, due: number) => PendingJob) {
    const at = now();
    const first = pending.get(scope)?.first ?? at;
    const quiet = Math.min(at + WRITE_DELAY_MS, first + WRITE_MAX_DELAY_MS);
    const due = Math.max(quiet, (written.get(scope) ?? -Infinity) + WRITE_INTERVAL_MS);
    pending.set(scope, make(first, due));
    arm();
  }

  const upsertViewRow = (sql: Sql, scope: string, view: SavedView, part: Part, order: number) =>
    sql.run(
      `INSERT INTO view_rows (scope, view_id, value, cursor, stale, prefetched, bytes, listing, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, view_id) DO UPDATE SET
         value = excluded.value, cursor = excluded.cursor, stale = excluded.stale,
         prefetched = excluded.prefetched, bytes = excluded.bytes,
         listing = excluded.listing, updated_at = excluded.updated_at`,
      [
        scope,
        view.id,
        part.text,
        view.cursor,
        view.stale ? 1 : 0,
        view.prefetched ? 1 : 0,
        part.bytes,
        LISTING_VIEW_IDS.has(view.id) ? 1 : 0,
        order,
      ],
    );

  function save(everything: boolean): Promise<void> {
    const at = now();
    const batch: { scope: string; job: PendingJob }[] = [];
    for (const [scope, job] of pending) {
      if (!everything && job.due > at) continue;
      pending.delete(scope);
      written.set(scope, at);
      batch.push({ scope, job });
    }
    arm();
    // A batch of none waits behind the changes before it, without opening cache.db.
    if (batch.length === 0) return last;
    return change(async (sql) => {
      await flushTouched(sql);
      // Allocate each new order strictly above the persisted maximum so relaunches keep newer views over older ones.
      const [topRow] = await sql.all(
        "SELECT COALESCE(MAX(updated_at), 0) AS top FROM view_rows",
        [],
      );
      let seq = Number(topRow?.top ?? 0);
      for (const { scope, job } of batch) {
        const usedAt = now();
        const { views, staleIds = [] } = job.dirty();
        let touchedScope = false;
        for (const view of views) {
          const part = jsonOf(view, scopeMaxBytes, known);
          if (!part || part.bytes > scopeMaxBytes) {
            await sql.run("DELETE FROM view_rows WHERE scope = ? AND view_id = ?", [
              scope,
              view.id,
            ]);
            touchedScope = true;
            continue;
          }
          touchedScope = true;
          await upsertViewRow(sql, scope, view, part, ++seq);
        }
        for (const viewId of staleIds) {
          await sql.run("UPDATE view_rows SET stale = 1 WHERE scope = ? AND view_id = ?", [
            scope,
            viewId,
          ]);
        }
        if (touchedScope) await trimScope(sql, scope, usedAt);
      }
      await trimTotal(sql);
    });
  }

  async function deleteCorruptScope(scope: string) {
    touched.delete(scope);
    await change(async (sql) => {
      await sql.run("DELETE FROM view_rows WHERE scope = ?", [scope]);
      await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
    });
  }

  return {
    async readListings(scope) {
      try {
        const rows = await store.read(
          `SELECT view_id, cursor, stale, prefetched, listing,
             CASE WHEN listing = 1 THEN value ELSE NULL END AS value
           FROM view_rows WHERE scope = ?
           ORDER BY listing DESC, updated_at DESC`,
          [scope],
        );
        if (rows.length === 0) return { views: [], lazy: [] };
        const views: SavedView[] = [];
        const lazy: SavedViewMeta[] = [];
        for (const row of rows) {
          const meta = savedMetaRow(row);
          if (!meta) {
            await deleteCorruptScope(scope);
            return { views: [], lazy: [] };
          }
          if (row.listing === 1) {
            const value = parsed(row.value);
            if (value === null || value === undefined) {
              await deleteCorruptScope(scope);
              return { views: [], lazy: [] };
            }
            views.push({ ...meta, value });
          } else {
            lazy.push(meta);
          }
        }
        touched.set(scope, now());
        return { views, lazy };
      } catch {
        return { views: [], lazy: [] };
      }
    },

    async readView(scope, viewId) {
      try {
        const [row] = await store.read(
          "SELECT view_id, value, cursor, stale, prefetched FROM view_rows WHERE scope = ? AND view_id = ?",
          [scope, viewId],
        );
        if (!row) return null;
        const parsedRow = savedViewRow(row);
        if (!parsedRow) {
          await change((sql) =>
            sql.run("DELETE FROM view_rows WHERE scope = ? AND view_id = ?", [scope, viewId]),
          );
          return null;
        }
        touched.set(scope, now());
        return parsedRow;
      } catch {
        return null;
      }
    },

    async readViews(scopes, viewId) {
      const result = new Map<string, SavedView>();
      if (scopes.length === 0) return result;
      try {
        const rows = await store.read(
          `SELECT scope, view_id, value, cursor, stale, prefetched
           FROM view_rows
           WHERE view_id = ? AND scope IN (SELECT value FROM json_each(?))`,
          [viewId, JSON.stringify(scopes)],
        );
        for (const row of rows) {
          if (typeof row.scope !== "string") continue;
          const parsedRow = savedViewRow(row);
          if (parsedRow) result.set(row.scope, parsedRow);
        }
      } catch {
        // A cache that can't be read answers as empty.
      }
      return result;
    },

    write(scope, dirty) {
      schedule(scope, (first, due) => ({ dirty, first, due }));
    },

    flush: () => save(true),

    remove(scope) {
      pending.delete(scope);
      written.delete(scope);
      touched.delete(scope);
      arm();
      return change(async (sql) => {
        await sql.run("DELETE FROM view_rows WHERE scope = ?", [scope]);
        await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
      });
    },

    removeAll() {
      pending.clear();
      written.clear();
      touched.clear();
      arm();
      return (last = store.destroy().catch(() => undefined));
    },

    keep(scopes) {
      for (const scope of [...pending.keys()]) if (!scopes.includes(scope)) pending.delete(scope);
      for (const scope of [...touched.keys()]) if (!scopes.includes(scope)) touched.delete(scope);
      arm();
      return change(async (sql) => {
        const list = JSON.stringify(scopes);
        await sql.run("DELETE FROM view_rows WHERE scope NOT IN (SELECT value FROM json_each(?))", [
          list,
        ]);
        await sql.run("DELETE FROM scopes WHERE scope NOT IN (SELECT value FROM json_each(?))", [
          list,
        ]);
      });
    },

    readList: (scope) =>
      store.read("SELECT value FROM lists WHERE scope = ?", [scope]).then(
        ([row]) => parsed(row?.value),
        () => null,
      ),

    writeList: (scope, workspaces) =>
      change((sql) =>
        sql.run(
          "INSERT INTO lists (scope, value) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET value = excluded.value",
          [scope, JSON.stringify(workspaces)],
        ),
      ),
  };
}

function parsed(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

interface Part {
  readonly flags: string;
  readonly text: string;
  readonly bytes: number;
}

function jsonOf(view: SavedView, left: number, known: WeakMap<object, Part>): Part | null {
  const { id, value, cursor, stale } = view;
  const prefetched = view.prefetched || undefined;
  const flags = JSON.stringify([id, cursor, stale, prefetched === true]);
  const key = typeof value === "object" && value !== null ? value : null;
  const found = key && known.get(key);
  if (found?.flags === flags) return found;
  if (leastJsonBytes(value, left) > left) return null;
  const text = JSON.stringify(value);
  const bytes = utf8Bytes(text);
  const part = { flags, text, bytes };
  if (key) known.set(key, part);
  return part;
}

/**
 * At most the UTF-8 length of `value` as JSON, counted only until it passes `limit`. A string counts its UTF-16
 * length, which UTF-8 and escaping only add to, plus its quotes; every other mark counts one byte.
 */
export function leastJsonBytes(value: unknown, limit: number): number {
  let total = 0;
  const walk = (item: unknown): void => {
    if (total > limit) return;
    if (typeof item === "string") {
      total += item.length + 2;
    } else if (Array.isArray(item)) {
      total += item.length + 1;
      for (const entry of item) walk(entry);
    } else if (typeof item === "object" && item !== null) {
      const fields = Object.entries(item).filter(([, entry]) => entry !== undefined);
      total += fields.length + 1;
      for (const [key, entry] of fields) {
        total += key.length + 3;
        walk(entry);
      }
    } else {
      total += 1;
    }
  };
  walk(value);
  return total;
}

function savedMetaRow(row: Row): SavedViewMeta | null {
  const { view_id: id, cursor, stale, prefetched } = row;
  if (
    typeof id !== "string" ||
    (typeof cursor !== "string" && cursor !== null) ||
    (stale !== 0 && stale !== 1) ||
    (prefetched !== 0 && prefetched !== 1)
  )
    return null;
  return {
    id,
    cursor,
    stale: stale === 1,
    ...(prefetched === 1 ? { prefetched: true } : {}),
  };
}

function savedViewRow(row: Row): SavedView | null {
  const meta = savedMetaRow(row);
  if (!meta) return null;
  const value = parsed(row.value);
  if (value === null || value === undefined) return null;
  return { ...meta, value };
}

function utf8Bytes(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Two bytes for U+0080 to U+07FF, three to U+FFFF, and four for a surrogate pair, two for each half.
    if (code >= 0x80) bytes += code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 1 : 2;
  }
  return bytes;
}
