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
// A wait ends well within the 90 s the CLI gives a request, also when each read of a server's History
// takes its longest, 15 s. The next request looks at once, so it has more time to answer.
const LAST_LOOK_MS = 30_000;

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

  const changesSinceStart = async (stopped: AbortSignal): Promise<DatasetChanges> => {
    const head = (await history({ limit: 1 })).headRevision;
    for (let from = start, to = Math.min(from + BATCH, head); from < head;) {
      stopped.throwIfAborted();
      const page = await history({ beforeRevision: to + 1, limit: to - from });
      const entries = page.entries.filter(({ revision }) => revision > from);
      // A page of large changes ends early, without the oldest. Answer fewer, so none is skipped,
      // and a lot fewer, so one look takes at most three pages.
      if (page.nextBeforeRevision !== null && page.nextBeforeRevision > from + 1) {
        to = from + Math.max(1, Math.min(entries.length, Math.floor((to - from) / 8)));
        continue;
      }
      if (entries.length > 0)
        return {
          kind: "changes",
          datasetId,
          changes: entries
            .map(({ revision, operation, recordedAtMs, tableIds, automation, actor }) => ({
              revision,
              operation,
              recordedAtMs,
              ...(tableIds && { tableIds }),
              ...(automation && { automation }),
              ...(actor && { actor }),
            }))
            .toReversed(),
          afterRevision: to,
        };
      // A revision can have no entry, as when its rules were checked and stayed the same.
      from = to;
      to = Math.min(from + BATCH, head);
    }
    return { kind: "changes", datasetId, changes: [], afterRevision: head };
  };

  return waiters.wait({
    subscribe: (listener) =>
      subscribeCollectionChanges(collection.workspaceId, datasetId, listener),
    query: changesSinceStart,
    ready: ({ changes }) => changes.length > 0,
    empty: { kind: "changes", datasetId, changes: [], afterRevision: start },
    timeoutMs: timeoutMs ?? DATASET_WATCH_MAX_TIMEOUT_MS,
    // Rules approved with an app, and a save on the workspace's server that has yet to reach this
    // computer, send no signal.
    lastLookMs: LAST_LOOK_MS,
    signal,
  });
}
