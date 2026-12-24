import type { bridge } from "../bridge";

/** How long a save waits for a list to show it, such as one on a slow server. */
const WAIT_MS = 60_000;
/** Saves by one app to one list this close together are one spark. */
const BURST_MS = 500;
/** How many of a list's last changes are kept, for a save that is heard of after them. */
const MAX_CHANGES = 20;

type Api = Pick<ReturnType<typeof bridge>, "dataset">;
/** A list on the canvas. `id`: what its widget is kept under in `SeenCanvas`. */
export type SparkList = { id: string; path: string; datasetId: string; tableId: string };
type Save = {
  from: string;
  datasetId: string;
  revision: number;
  // The lists this save has been matched with.
  matched: Set<string>;
  tables?: Promise<string[]>;
};
/** What a list showed differently: anything saved after one revision, up to another. */
type Change = { after: number; upTo: number };

/**
 * Finds the lists on one canvas that an app beside them just changed. The app's widget says which
 * revision its own save made. The list's widget says between which revisions what it shows changed.
 * History says which table a save changed. A spark is due when all three agree, never because two
 * things happened close together.
 */
export function createSparks(deps: {
  api: Api;
  workspaceId: string;
  /** The lists on this canvas now. */
  lists(): readonly SparkList[];
  draw(from: string, to: string): void;
}) {
  const { api, workspaceId } = deps;
  const saves = new Set<Save>();
  // By list. One that is no longer on the canvas has none.
  const changes = new Map<string, Change[]>();
  const drawnAt = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  /** The tables that revision changed. None for one that changed nothing. */
  async function tablesOf({ revision }: Save, list: SparkList): Promise<string[]> {
    const ask = { workspaceId, datasetPath: list.path, expectedDatasetId: list.datasetId };
    const page = await api.dataset({
      ...ask,
      action: "history",
      limit: 1,
      beforeRevision: revision + 1,
      tables: true,
    });
    const entry = page.kind === "history" ? page.entries[0] : undefined;
    if (entry?.revision !== revision) return [];
    if (entry.tableIds) return entry.tableIds;
    if (entry.changesetBytes === 0) return [];
    // A server doesn't say which table, and needn't where there is only one.
    const answer = await api.dataset({ ...ask, action: "describe" });
    if (answer.kind !== "description") return [];
    const { tables } = answer.dataset;
    return tables.length === 1 ? [tables[0]!.tableId] : [];
  }

  async function match(save: Save, list: SparkList): Promise<void> {
    save.matched.add(list.id);
    save.tables ??= tablesOf(save, list);
    // Without an answer, the list's own light is all that is certain.
    const tables = await save.tables.catch((): string[] => []);
    if (!saves.has(save) || !changes.has(key(list)) || !tables.includes(list.tableId)) return;
    const pair = `${save.from} ${list.id}`;
    const now = performance.now();
    if (now - (drawnAt.get(pair) ?? -BURST_MS) < BURST_MS) return;
    drawnAt.set(pair, now);
    deps.draw(save.from, list.id);
  }

  function settle(save: Save): void {
    for (const list of deps.lists())
      if (
        list.datasetId === save.datasetId &&
        !save.matched.has(list.id) &&
        changes
          .get(key(list))
          ?.some(({ after, upTo }) => after < save.revision && save.revision <= upTo)
      )
        void match(save, list);
  }

  /** Saves above this revision were made before the Collection was restored. */
  function forget(datasetId: string, revision: number): void {
    for (const save of saves)
      if (save.datasetId === datasetId && save.revision > revision) saves.delete(save);
  }

  return {
    /** An app's widget made this save just now. It is not a repeat of an earlier one. */
    saved(from: string, datasetId: string, revision: number): void {
      if (!deps.lists().some((list) => list.datasetId === datasetId)) return;
      const save: Save = { from, datasetId, revision, matched: new Set() };
      saves.add(save);
      const timer = setTimeout(() => {
        timers.delete(timer);
        saves.delete(save);
      }, WAIT_MS);
      timers.add(timer);
      settle(save);
    },
    /** Something a list's widget last showed after one revision differs in another. */
    changed(id: string, after: number, upTo: number): void {
      const list = deps.lists().find((each) => each.id === id);
      if (!list) return;
      const kept = changes.get(key(list)) ?? [];
      changes.set(key(list), [...kept, { after, upTo }].slice(-MAX_CHANGES));
      for (const save of saves) settle(save);
    },
    /**
     * An app found this Collection restored: it is at this revision now, and the ones above are used
     * again. `write`: the app's own save made this one.
     */
    restored(datasetId: string, revision: number, write: boolean): void {
      forget(datasetId, write ? revision - 1 : revision);
      for (const list of deps.lists())
        if (list.datasetId === datasetId) {
          const kept = changes.get(key(list));
          if (kept)
            changes.set(
              key(list),
              kept.filter(({ upTo }) => upTo <= revision),
            );
        }
    },
    /** The same, found by a list. Nothing it showed before counts. */
    listRestored(id: string, revision: number): void {
      const list = deps.lists().find((each) => each.id === id);
      if (!list) return;
      forget(list.datasetId, revision);
      changes.delete(key(list));
    },
    /** Only these widgets are still on the canvas. One that comes back starts afresh. */
    keep(ids: ReadonlySet<string>): void {
      for (const save of saves) if (!ids.has(save.from)) saves.delete(save);
      const lists = new Set(deps.lists().map(key));
      for (const list of changes.keys()) if (!lists.has(list)) changes.delete(list);
    },
    /** The canvas left the screen. A save from before that is never shown later. */
    clear(): void {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      saves.clear();
    },
  };
}
export type Sparks = ReturnType<typeof createSparks>;

const key = ({ id, datasetId, tableId }: SparkList) => `${id} ${datasetId} ${tableId}`;
