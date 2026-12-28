import type { WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import type { bridge } from "../bridge";
import { HOLD_MS, isFresh } from "./agentLights";

/** Joins the changes of one burst, and keeps reads apart while more keep coming. */
const SOON_MS = 250;
/** Waits before each further try at a read that failed. By the end, no change is fresh. */
const RETRY_MS = [1_000, 2_000, 4_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000];

type Api = Pick<ReturnType<typeof bridge>, "listEngineMoments" | "dataset">;

/**
 * Finds the changes an agent saved to files and lists, for the widgets that
 * show them. A change event says that something changed and not
 * who changed it, so each event leads to one read of History. Only a change
 * made since this began, and made just now, counts: anything older, such as a
 * late sync, is not an agent at work.
 */
export function createAgentChanges(deps: {
  api: Api;
  workspaceId: string;
  /** Where a list on a canvas is, or undefined for one that is on none. */
  listPath(datasetId: string): string | undefined;
  onFile(path: string, deleted: boolean): void;
  onList(datasetId: string, tableId: string): void;
}) {
  const { api, workspaceId } = deps;
  const startedAtMs = Date.now();
  const counts = (atMs: number) => atMs >= startedAtMs && isFresh(atMs, Date.now());
  const seen = new Map<string, number>();
  const revisions = new Map<string, number>();
  // When a list came onto a canvas. What an agent did to it long before that is not news.
  const listSince = new Map<string, number>();
  // A list's only table. Null for a list with more, where the change's table isn't known.
  const onlyTable = new Map<string, string | null>();
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  // One read at a time for each source. A change during a read leads to one more.
  function reader(read: () => Promise<boolean>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let again = false;
    let failures = 0;
    const plan = (ms: number) => {
      if (stopped) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(timer);
      }
      timer = setTimeout(() => {
        timers.delete(timer!);
        timer = undefined;
        void run();
      }, ms);
      timers.add(timer);
    };
    async function run() {
      reading = true;
      again = false;
      const done = await read().catch(() => false);
      reading = false;
      const wait = done ? undefined : RETRY_MS[failures];
      failures = wait === undefined ? 0 : failures + 1;
      if (again) plan(SOON_MS);
      else if (wait !== undefined) plan(wait);
    }
    return () => {
      if (reading) again = true;
      else if (timer === undefined || failures > 0) plan(SOON_MS);
    };
  }

  const files = reader(async () => {
    let cursor;
    do {
      const page = await api.listEngineMoments({ workspaceId, limit: 50, cursor });
      if (stopped) return true;
      if ("status" in page) return page.status !== "updating";
      for (const { id, path, operation, authors, recordedAtMs } of page.moments) {
        if (seen.has(id) || !counts(recordedAtMs)) continue;
        seen.set(id, recordedAtMs);
        if (authors?.some(({ kind }) => kind === "agent"))
          deps.onFile(path, operation === "delete");
      }
      const last = page.moments.at(-1);
      cursor =
        last && counts(last.recordedAtMs) && page.nextCursor !== null ? page.nextCursor : undefined;
    } while (cursor);
    for (const [id, atMs] of seen) if (!counts(atMs)) seen.delete(id);
    return true;
  });

  async function tableOf(datasetId: string, datasetPath: string): Promise<string | null> {
    const known = onlyTable.get(datasetId);
    if (known !== undefined) return known;
    const answer = await api.dataset({
      workspaceId,
      datasetPath,
      expectedDatasetId: datasetId,
      action: "describe",
    });
    if (answer.kind !== "description") throw new Error("dohc could not read this list.");
    const { tables } = answer.dataset;
    const only = tables.length === 1 ? tables[0]!.tableId : null;
    onlyTable.set(datasetId, only);
    return only;
  }

  async function readList(datasetId: string): Promise<boolean> {
    const datasetPath = deps.listPath(datasetId);
    if (datasetPath === undefined) {
      // It left its canvas first.
      if (!unplaced.has(datasetId)) unplaced.set(datasetId, changedAt.get(datasetId)!);
      return true;
    }
    const last = revisions.get(datasetId) ?? 0;
    const since = listSince.get(datasetId) ?? 0;
    let head: number | undefined;
    const tableIds = new Set<string>();
    // An agent's change that doesn't say its tables, such as one on a server.
    let untold = false;
    let beforeRevision: number | undefined;
    do {
      const page = await api.dataset({
        workspaceId,
        datasetPath,
        expectedDatasetId: datasetId,
        action: "history",
        limit: 50,
        tables: true,
        ...(beforeRevision === undefined ? {} : { beforeRevision }),
      });
      if (stopped) return true;
      if (page.kind !== "history") return false;
      // A change made between two pages is above this head, so the next read finds it.
      head ??= page.headRevision;
      for (const entry of page.entries)
        if (
          entry.revision > last &&
          entry.recordedAtMs !== null &&
          entry.recordedAtMs >= since &&
          counts(entry.recordedAtMs) &&
          !entry.automation &&
          (entry.by?.kind === "agent" || entry.approvalAgent)
        ) {
          if (entry.tableIds) for (const id of entry.tableIds) tableIds.add(id);
          else if (entry.changesetBytes > 0 || entry.approvalAgent) untold = true;
        }
      const oldest = page.entries.at(-1);
      // Revisions are in order and times are not, so a list read before goes back to where that read ended.
      const more =
        oldest && (last > 0 ? oldest.revision > last + 1 : counts(oldest.recordedAtMs ?? 0));
      beforeRevision = more ? (page.nextBeforeRevision ?? undefined) : undefined;
    } while (beforeRevision !== undefined);
    const only = untold ? await tableOf(datasetId, datasetPath) : null;
    if (only !== null) tableIds.add(only);
    revisions.set(datasetId, Math.max(last, head));
    if (!stopped) for (const id of tableIds) deps.onList(datasetId, id);
    return true;
  }
  const lists = new Map<string, () => void>();
  const changedAt = new Map<string, number>();
  // Changed lists that were on no canvas. An agent can fill a new list just before it places it.
  const unplaced = new Map<string, number>();

  function listChanged(datasetId: string, fields = false): void {
    if (fields) onlyTable.delete(datasetId);
    if (deps.listPath(datasetId) === undefined) {
      unplaced.set(datasetId, Date.now());
      return;
    }
    if (unplaced.delete(datasetId)) listSince.set(datasetId, Date.now() - HOLD_MS);
    changedAt.set(datasetId, Date.now());
    const read = lists.get(datasetId) ?? reader(() => readList(datasetId));
    lists.set(datasetId, read);
    read();
  }

  return {
    /** Something in the workspace changed. */
    changed(event: WorkspaceActivityEvent): void {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      // Chat says who wrote on its own.
      if (!activityAffectsFiles(event)) return;
      files();
    },
    /** A list's records changed, or its `fields` did. */
    listChanged,
    /** The canvases may show other lists now. */
    placed(): void {
      for (const [datasetId, atMs] of [...unplaced]) {
        if (deps.listPath(datasetId) === undefined) continue;
        // An older change is one the person missed, not one to light now.
        if (Date.now() - atMs <= HOLD_MS) listChanged(datasetId);
        else if (unplaced.delete(datasetId)) listSince.set(datasetId, Date.now() - HOLD_MS);
      }
    },
    stop(): void {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
    },
  };
}
