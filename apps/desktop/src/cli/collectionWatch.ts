import {
  DATASET_WATCH_MAX_TIMEOUT_MS,
  type AnsweredDatasetRequest,
  type CliDatasetRequest,
  type DatasetChanges,
  type DatasetResult,
} from "@dohc/cli/dataset";
import { subscribeCollectionChanges } from "../workspaces/collectionChangeSignals";
import type { CliWaiters } from "./cliWaiters";
import { CliCommandError } from "./socketAdmission";

// The revisions one answer covers. The next request gets the rest at once.
const BATCH = 50;

/**
 * Wait until a Collection has changes after `afterRevision`, or after now. Each look reads History
 * the way `history` does, so the same people may ask and nothing stays open between looks.
 */
export async function watchCollection(
  request: Extract<CliDatasetRequest, { action: "watch" }>,
  answer: (request: AnsweredDatasetRequest) => Promise<DatasetResult>,
  waiters: CliWaiters,
  signal?: AbortSignal,
): Promise<DatasetChanges> {
  const { action: _, afterRevision, timeoutMs, ...collection } = request;
  let start = afterRevision ?? 0;
  const history = async (page: { beforeRevision?: number; limit: number }) => {
    const result = await answer({ ...collection, ...page, action: "history", tables: true });
    if (result.kind !== "history") throw new Error("Collection history is unavailable.");
    if (result.headRevision < start)
      throw new CliCommandError(
        `This Collection is at revision ${result.headRevision}, before revision ${start}. Watch again without afterRevision.`,
      );
    return result;
  };
  const { datasetId, headRevision } = await history({ limit: 1 });
  // Another Collection can take this one's path during the wait.
  collection.expectedDatasetId = datasetId;
  start = afterRevision ?? headRevision;

  const changesSinceStart = async (stopped?: AbortSignal): Promise<DatasetChanges> => {
    const head = (await history({ limit: 1 })).headRevision;
    // A revision can have no entry, as when its rules were checked and stayed the same.
    for (let from = start; from < head;) {
      const to = Math.min(from + BATCH, head);
      const changes: DatasetChanges["changes"] = [];
      let before: number | null = to + 1;
      while (before !== null && before > from + 1) {
        stopped?.throwIfAborted();
        const page = await history({ beforeRevision: before, limit: before - from - 1 });
        for (const entry of page.entries)
          if (entry.revision > from)
            changes.unshift({
              revision: entry.revision,
              operation: entry.operation,
              recordedAtMs: entry.recordedAtMs,
              ...(entry.tableIds && { tableIds: entry.tableIds }),
              ...(entry.automation && { automation: entry.automation }),
              ...(entry.actor && { actor: entry.actor }),
            });
        before = page.nextBeforeRevision;
      }
      if (changes.length > 0) return { kind: "changes", datasetId, changes, afterRevision: to };
      from = to;
    }
    return { kind: "changes", datasetId, changes: [], afterRevision: head };
  };

  const waited = await waiters.wait({
    subscribe: (listener) =>
      subscribeCollectionChanges(collection.workspaceId, datasetId, listener),
    query: changesSinceStart,
    ready: ({ changes }) => changes.length > 0,
    empty: { kind: "changes", datasetId, changes: [], afterRevision: start },
    timeoutMs: timeoutMs ?? DATASET_WATCH_MAX_TIMEOUT_MS,
    signal,
  });
  // Nothing signals some changes, such as rules approved with an app, or a save on the workspace's
  // server that has yet to reach this computer.
  return waited.changes.length > 0 || timeoutMs === 0 ? waited : changesSinceStart(signal);
}
