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

/** Two-tier cold restore: eager listing views plus metadata for on-demand views, and optional feed watermark. */
export interface ScopeRestore {
  readonly views: readonly SavedView[];
  readonly lazy: readonly SavedViewMeta[];
  /** Persisted workspace feed watermark, or null when absent or invalid. */
  readonly watermark?: string | null;
  /** False when SQLite failed to read the scope transiently (disk rows may remain untracked). */
  readonly ok?: boolean;
}

/** One view read from cache.db, distinguishing absent/corrupt rows from transient SQLite read failures. */
export type ViewReadResult =
  | { readonly status: "found"; readonly view: SavedView }
  | { readonly status: "missing" }
  | { readonly status: "corrupt" }
  | { readonly status: "error" };

/** One incremental write batch: dirty views to upsert, unloaded view IDs to mark stale, and optional feed watermark. */
export interface DirtyWrite {
  readonly views: readonly SavedView[];
  readonly staleIds?: readonly string[];
  /** `undefined` leaves the watermark unchanged; a string upserts it atomically; `null` deletes it. */
  readonly watermark?: string | null;
  /** Runs when the write transaction fails or rolls back so the caller can restore drained dirty state. */
  readonly onRollback?: () => void;
}

export interface CacheRows {
  /** Eager listing views + lightweight metadata for non-listing views, with no write transaction. */
  readListings(scope: string): Promise<ScopeRestore>;
  /** One view's full row by primary key, with no write transaction. */
  readView(scope: string, viewId: string): Promise<SavedView | null>;
  /** One view's full row by primary key, distinguishing absent/corrupt rows from transient read errors. */
  readViewChecked?(scope: string, viewId: string): Promise<ViewReadResult>;
  /** Saves only changed views (and stale flags for unloaded views) soon. */
  write(scope: string, dirty: () => DirtyWrite): void;
  /** Fires after a committed write transaction updates `viewId` in cache.db. */
  onViewWritten?(viewId: string, listener: () => void): () => void;
  /** Saves now every scope that waits to be saved. */
  flush(): Promise<void>;
  /** Deletes the scope's views, and drops a write of them that hasn't landed. Resolves false when deletion failed. */
  remove(scope: string): Promise<boolean | void>;
  /** Deletes cache.db, and drops every write that hasn't landed. Resolves false when deletion failed. */
  removeAll(): Promise<boolean | void>;
  /** Deletes every scope's views but those of `scopes`, and drops the others' writes that haven't landed. */
  keep(scopes: readonly string[]): Promise<boolean | void>;
  /** The workspace list, or the chosen workspace, last saved for the account `scope`, unchecked, or null. */
  readList(scope: string): Promise<unknown>;
  /** Saves the account's workspace list, or its chosen workspace, now. Resolves false when the write failed. */
  writeList(scope: string, workspaces: unknown): Promise<boolean | void>;
}

export const WRITE_DELAY_MS = 1000;
export const WRITE_MAX_DELAY_MS = 5000;
export const WRITE_INTERVAL_MS = 30_000;
export const SCOPE_MAX_BYTES = 10 * 1024 * 1024;
export const TOTAL_MAX_BYTES = 25 * 1024 * 1024;

const WATERMARK_PREFIX = "watermark:";
const WATERMARK_END = "watermark;";
const watermarkKey = (scope: string) => `${WATERMARK_PREFIX}${scope}`;

const LISTING_VIEW_IDS: ReadonlySet<string> = new Set([
  "fileList",
  "chats",
  "apps",
  "collections",
  "documentCollections",
  "widgetNames",
  "widgetsSeen2",
]);

/** One view's row as this run last committed it, for trimming its scope without reading the scope's rows. */
interface StoredView {
  readonly bytes: number;
  readonly listing: boolean;
  readonly order: number;
}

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
  const writeListeners = new Map<string, Set<() => void>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDue: number | null = null;
  const known = new WeakMap<object, Part>();
  /**
   * Each scope's views as cache.db holds them, once a save has read the scope this run. Transaction bodies change it in
   * commit order; a failed change or read forgets it all, and the next save reads it again.
   */
  const stored = new Map<string, Map<string, StoredView>>();
  /** The highest `updated_at` in cache.db, once a save has read it this run. */
  let top: number | null = null;
  const forget = () => {
    stored.clear();
    top = null;
  };

  /** The last change asked for, which settles after every one before it. */
  let last: Promise<void> = Promise.resolve();
  const runChange = (
    body: (sql: Sql) => Promise<unknown>,
    onFailure?: () => void,
  ): Promise<boolean> => {
    const ok = store
      .transaction(async (sql) => {
        try {
          await body(sql);
        } catch (error) {
          forget();
          throw error;
        }
      })
      .then(
        () => true,
        () => {
          forget();
          onFailure?.();
          return false;
        },
      );
    last = ok.then(() => undefined);
    return ok;
  };

  /** The scope's views, read from cache.db on the scope's first save this run. */
  async function storedViews(sql: Sql, scope: string): Promise<Map<string, StoredView>> {
    const found = stored.get(scope);
    if (found) return found;
    const views = new Map<string, StoredView>();
    for (const row of await sql.all(
      "SELECT view_id, bytes, listing, updated_at FROM view_rows WHERE scope = ?",
      [scope],
    ))
      views.set(String(row.view_id), {
        bytes: Number(row.bytes),
        listing: row.listing === 1,
        order: Number(row.updated_at),
      });
    stored.set(scope, views);
    return views;
  }

  async function flushTouched(sql: Sql) {
    if (touched.size === 0) return;
    const entries = [...touched.entries()];
    touched.clear();
    for (const [scope, at] of entries) {
      await sql.run("UPDATE scopes SET used_at = MAX(used_at, ?) WHERE scope = ?", [at, scope]);
    }
  }

  /**
   * Trims one scope's rows to `scopeMaxBytes`, keeping listings and newest views first, and updates `scopes`. A scope
   * under its cap deletes nothing.
   */
  async function trimScope(
    sql: Sql,
    scope: string,
    usedAt: number,
    views: Map<string, StoredView>,
  ) {
    let keptBytes = 0;
    for (const view of views.values()) keptBytes += view.bytes;
    if (keptBytes > scopeMaxBytes) {
      const ranked = [...views].sort(
        ([, a], [, b]) => Number(b.listing) - Number(a.listing) || b.order - a.order,
      );
      const dropped: string[] = [];
      keptBytes = 0;
      for (const [viewId, view] of ranked) {
        if (keptBytes + view.bytes > scopeMaxBytes) {
          dropped.push(viewId);
          views.delete(viewId);
        } else keptBytes += view.bytes;
      }
      await sql.run(
        "DELETE FROM view_rows WHERE scope = ? AND view_id IN (SELECT value FROM json_each(?))",
        [scope, JSON.stringify(dropped)],
      );
    }
    if (views.size === 0) {
      await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
      await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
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
        await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
        stored.delete(scope);
      }
    }
  }

  /** Sets the timer for the next scope that's due. */
  function arm() {
    if (pending.size === 0) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      timerDue = null;
      return;
    }
    const next = Math.min(...[...pending.values()].map((waiting) => waiting.due));
    if (timer !== null && timerDue === next) return;
    if (timer !== null) clearTimeout(timer);
    timerDue = next;
    timer = setTimeout(
      () => {
        timer = null;
        timerDue = null;
        void save(false);
      },
      Math.max(0, next - now()),
    );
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
    const committed = new Set<string>();
    const rollbacks: (() => void)[] = [];
    return runChange(
      async (sql) => {
        await flushTouched(sql);
        // Allocate each new order strictly above the persisted maximum only when at least one scope upserts views.
        let seq: number | null = top;
        const batchViews = new Set<string>();
        let hadViews = false;
        for (const { scope, job } of batch) {
          const usedAt = now();
          const { views, staleIds = [], watermark, onRollback } = job.dirty();
          if (onRollback) rollbacks.push(onRollback);
          const onDisk = views.length > 0 ? await storedViews(sql, scope) : null;
          if (views.length > 0) {
            hadViews = true;
            seq ??= await topOrder(sql);
          }
          for (const view of views) {
            batchViews.add(view.id);
            const part = jsonOf(view, scopeMaxBytes, known);
            if (!part || part.bytes > scopeMaxBytes) {
              await sql.run("DELETE FROM view_rows WHERE scope = ? AND view_id = ?", [
                scope,
                view.id,
              ]);
              onDisk?.delete(view.id);
              continue;
            }
            await upsertViewRow(sql, scope, view, part, ++seq!);
            onDisk?.set(view.id, {
              bytes: part.bytes,
              listing: LISTING_VIEW_IDS.has(view.id),
              order: seq!,
            });
          }
          if (staleIds.length === 1) {
            await sql.run(
              "UPDATE view_rows SET stale = 1 WHERE scope = ? AND view_id = ? AND stale = 0",
              [scope, staleIds[0]!],
            );
          } else if (staleIds.length > 1) {
            await sql.run(
              "UPDATE view_rows SET stale = 1 WHERE scope = ? AND stale = 0 AND view_id IN (SELECT value FROM json_each(?))",
              [scope, JSON.stringify(staleIds)],
            );
          }
          let scopeHasRows: boolean | null = null;
          if (onDisk) {
            await trimScope(sql, scope, usedAt, onDisk);
            scopeHasRows = onDisk.size > 0;
          }
          if (watermark === null) {
            await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
          } else if (watermark !== undefined) {
            const hasScope =
              scopeHasRows ??
              (await sql.all("SELECT 1 FROM scopes WHERE scope = ?", [scope])).length > 0;
            if (hasScope) {
              await sql.run(
                "INSERT INTO lists (scope, value) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET value = excluded.value",
                [watermarkKey(scope), watermark],
              );
            } else {
              await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
            }
          }
        }
        if (seq !== null) top = seq;
        if (hadViews) await trimTotal(sql);
        for (const id of batchViews) committed.add(id);
      },
      () => {
        for (const rollback of rollbacks) rollback();
      },
    ).then((ok) => {
      if (!ok) return;
      for (const viewId of committed) {
        const set = writeListeners.get(viewId);
        if (set) for (const listener of [...set]) listener();
      }
    });
  }

  async function deleteCorruptScope(scope: string): Promise<boolean> {
    touched.delete(scope);
    return await runChange(async (sql) => {
      await sql.run("DELETE FROM view_rows WHERE scope = ?", [scope]);
      await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
      await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
      stored.delete(scope);
    });
  }

  async function readViewChecked(scope: string, viewId: string): Promise<ViewReadResult> {
    try {
      const [row] = await store.read(
        "SELECT view_id, value, cursor, stale, prefetched FROM view_rows WHERE scope = ? AND view_id = ?",
        [scope, viewId],
      );
      if (!row) return { status: "missing" };
      const parsedRow = savedViewRow(row);
      if (!parsedRow) {
        const deleted = await runChange(async (sql) => {
          await sql.run("DELETE FROM view_rows WHERE scope = ? AND view_id = ?", [scope, viewId]);
          stored.get(scope)?.delete(viewId);
          const [summary] = await sql.all(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS bytes FROM view_rows WHERE scope = ?",
            [scope],
          );
          if (Number(summary?.cnt ?? 0) === 0) {
            await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
            await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
            stored.delete(scope);
          } else {
            await sql.run("UPDATE scopes SET bytes = ? WHERE scope = ?", [
              Number(summary?.bytes ?? 0),
              scope,
            ]);
          }
        });
        return deleted ? { status: "corrupt" } : { status: "error" };
      }
      touched.set(scope, now());
      return { status: "found", view: parsedRow };
    } catch {
      forget();
      return { status: "error" };
    }
  }

  return {
    async readListings(scope) {
      try {
        const rows = await store.read(
          `SELECT view_id, cursor, stale, prefetched, listing, updated_at,
             CASE WHEN listing = 1 THEN value ELSE NULL END AS value
           FROM view_rows WHERE scope = ?
           UNION ALL
           SELECT '' AS view_id, value AS cursor, 0 AS stale, 0 AS prefetched, 2 AS listing, 0 AS updated_at, NULL AS value
           FROM lists WHERE scope = ?
           ORDER BY listing DESC, updated_at DESC`,
          [scope, watermarkKey(scope)],
        );
        const views: SavedView[] = [];
        const lazy: SavedViewMeta[] = [];
        let watermark: string | null = null;
        for (const row of rows) {
          if (row.listing === 2) {
            watermark = typeof row.cursor === "string" ? row.cursor : null;
            continue;
          }
          const meta = savedMetaRow(row);
          if (!meta) {
            const cleaned = await deleteCorruptScope(scope);
            return { views: [], lazy: [], watermark: null, ok: cleaned };
          }
          if (row.listing === 1) {
            const value = parsed(row.value);
            if (value === null || value === undefined) {
              const cleaned = await deleteCorruptScope(scope);
              return { views: [], lazy: [], watermark: null, ok: cleaned };
            }
            views.push({ ...meta, value });
          } else {
            lazy.push(meta);
          }
        }
        if (views.length === 0 && lazy.length === 0)
          return { views: [], lazy: [], watermark: null, ok: true };
        touched.set(scope, now());
        return { views, lazy, watermark, ok: true };
      } catch {
        // A read that finds cache.db damaged deletes it; a transient error leaves disk rows intact.
        forget();
        return { views: [], lazy: [], watermark: null, ok: false };
      }
    },

    readView: (scope, viewId) =>
      readViewChecked(scope, viewId).then((res) => (res.status === "found" ? res.view : null)),

    readViewChecked,

    write(scope, dirty) {
      schedule(scope, (first, due) => ({ dirty, first, due }));
    },

    onViewWritten(viewId, listener) {
      let set = writeListeners.get(viewId);
      if (!set) {
        set = new Set();
        writeListeners.set(viewId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) writeListeners.delete(viewId);
      };
    },

    flush: () => save(true),

    remove(scope) {
      pending.delete(scope);
      written.delete(scope);
      touched.delete(scope);
      arm();
      return runChange(async (sql) => {
        await sql.run("DELETE FROM view_rows WHERE scope = ?", [scope]);
        await sql.run("DELETE FROM scopes WHERE scope = ?", [scope]);
        await sql.run("DELETE FROM lists WHERE scope = ?", [watermarkKey(scope)]);
        stored.delete(scope);
      });
    },

    removeAll() {
      pending.clear();
      written.clear();
      touched.clear();
      arm();
      forget();
      const removed = store.destroy().then(
        () => {
          forget();
          return true;
        },
        () => {
          forget();
          return false;
        },
      );
      last = removed.then(() => undefined);
      return removed;
    },

    keep(scopes) {
      for (const scope of [...pending.keys()]) if (!scopes.includes(scope)) pending.delete(scope);
      for (const scope of [...touched.keys()]) if (!scopes.includes(scope)) touched.delete(scope);
      arm();
      return runChange(async (sql) => {
        const list = JSON.stringify(scopes);
        await sql.run("DELETE FROM view_rows WHERE scope NOT IN (SELECT value FROM json_each(?))", [
          list,
        ]);
        await sql.run("DELETE FROM scopes WHERE scope NOT IN (SELECT value FROM json_each(?))", [
          list,
        ]);
        await sql.run(
          `DELETE FROM lists WHERE scope >= '${WATERMARK_PREFIX}' AND scope < '${WATERMARK_END}'
           AND substr(scope, ${WATERMARK_PREFIX.length + 1}) NOT IN (SELECT value FROM json_each(?))`,
          [list],
        );
        for (const scope of [...stored.keys()]) if (!scopes.includes(scope)) stored.delete(scope);
      });
    },

    readList: (scope) =>
      store.read("SELECT value FROM lists WHERE scope = ?", [scope]).then(
        ([row]) => parsed(row?.value),
        () => {
          forget();
          return null;
        },
      ),

    writeList: (scope, workspaces) =>
      runChange((sql) =>
        sql.run(
          "INSERT INTO lists (scope, value) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET value = excluded.value",
          [scope, JSON.stringify(workspaces)],
        ),
      ),
  };
}

async function topOrder(sql: Sql): Promise<number> {
  const [row] = await sql.all("SELECT COALESCE(MAX(updated_at), 0) AS top FROM view_rows", []);
  return Number(row?.top ?? 0);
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
  readonly text: string;
  readonly bytes: number;
}

function jsonOf(view: SavedView, left: number, known: WeakMap<object, Part>): Part | null {
  const { value } = view;
  const key = typeof value === "object" && value !== null ? value : null;
  const found = key && known.get(key);
  if (found) return found.bytes <= left ? found : null;
  if (leastJsonBytes(value, left) > left) return null;
  const text = JSON.stringify(value);
  const bytes = utf8Bytes(text);
  const part = { text, bytes };
  if (key) known.set(key, part);
  return bytes <= left ? part : null;
}

/**
 * At most the UTF-8 length of `value` as JSON, counted only until it passes `limit`. A string counts its UTF-16
 * length, which UTF-8 and escaping only add to, plus its quotes; every other mark counts one byte.
 */
export function leastJsonBytes(value: unknown, limit: number): number {
  let total = 0;
  // It runs before each changed view's JSON.stringify: one key list per object, and no string's text is read.
  const walk = (item: unknown): void => {
    if (total > limit) return;
    if (typeof item === "string") {
      total += item.length + 2;
    } else if (Array.isArray(item)) {
      total += item.length + 1;
      for (let i = 0; i < item.length && total <= limit; i++) walk(item[i]);
    } else if (typeof item === "object" && item !== null) {
      total += 1;
      for (const key of Object.keys(item)) {
        const entry: unknown = Reflect.get(item, key);
        if (entry === undefined) continue;
        // Its key, quotes, colon and comma.
        total += key.length + 4;
        walk(entry);
        if (total > limit) return;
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
