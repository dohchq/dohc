import type { HistoryCursor } from "@dohc/workspace-engine-client";
import type { VersionedTextMomentSummary } from "@dohc/workspace-contracts/engine";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import { historyMomentPathsAdmitted } from "../workspaces/workspaceEnginePolicyFile";

const PAGE_ROWS = 50;
const MAX_PAGES_AFTER_A_CHANGE = 40;
// The CLI and MCP wait 30 seconds for an answer.
const MAX_SCAN_MS = 15_000;

/** The changes one list answer holds, newest first, and whether older ones follow. */
export type ChangeList = { changes: VersionedTextMomentSummary[]; more: boolean };

// This list never shows protected files or version markers, so past the first
// page their streams start at the end. Otherwise they would take rows from each page.
function changesOnly(cursor: HistoryCursor): HistoryCursor {
  return {
    ...cursor,
    protected: cursor.protectedFence < 0 ? null : { recordedAtMs: 0, momentOrder: 0 },
    marker: cursor.markerFence < 0 ? null : { createdAtMs: 0, versionId: cursor.versionId },
  };
}

/**
 * Lists up to `limit` changes the caller may see. With `before`, the list
 * starts after that change. A `before` it can't start from answers
 * "before-unavailable" whatever the reason, so it tells nothing about a hidden
 * change.
 */
export async function listChanges(
  history: Pick<WorkspaceEngineCapture, "listMoments" | "readMoment">,
  input: {
    workspaceId: string;
    limit: number;
    objectId?: string;
    pathPrefix?: string;
    sinceMs?: number;
    before?: string;
    admitted: (path: string) => boolean;
    now?: () => number;
  },
): Promise<ChangeList | { status: "before-unavailable" }> {
  const { workspaceId, limit, sinceMs, admitted, now = Date.now } = input;
  const startedAt = now();
  const scope = {
    ...(input.objectId ? { objectId: input.objectId } : {}),
    ...(input.pathPrefix ? { pathPrefix: input.pathPrefix } : {}),
  };
  let cursor: HistoryCursor | undefined;
  if (input.before !== undefined) {
    const { startCursor } = await history.listMoments({ ...scope, limit: 1 });
    const detail = await history.readMoment(input.before);
    const moment = detail && !detail.protected ? detail.moment : null;
    if (
      moment?.momentOrder === undefined ||
      moment.momentOrder > startCursor.textFence ||
      moment.versionId !== startCursor.versionId ||
      (input.objectId !== undefined && moment.objectId !== input.objectId) ||
      !historyMomentPathsAdmitted(admitted, moment)
    )
      return { status: "before-unavailable" };
    cursor = changesOnly({
      ...startCursor,
      text: { recordedAtMs: moment.recordedAtMs, momentOrder: moment.momentOrder },
    });
  }
  const changes: VersionedTextMomentSummary[] = [];
  for (let pages = 1; ; pages += 1) {
    const page = await history.listMoments({
      ...scope,
      limit: PAGE_ROWS,
      ...(cursor ? { cursor } : {}),
    });
    for (const moment of page.moments) {
      // Newest first, so every later row is older too.
      if (sinceMs !== undefined && moment.recordedAtMs <= sinceMs) return { changes, more: false };
      if (
        moment.protected ||
        !moment.objectId ||
        !admitted(moment.path) ||
        (moment.beforePath !== undefined && !admitted(moment.beforePath))
      )
        continue;
      if (changes.length === limit) return { changes, more: true };
      changes.push({
        id: moment.id,
        workspaceId,
        versionId: moment.versionId,
        objectId: moment.objectId,
        path: moment.path,
        ...(moment.beforePath !== undefined ? { beforePath: moment.beforePath } : {}),
        recordedAtMs: moment.recordedAtMs,
        operation: moment.operation,
        ...(moment.contentKind ? { contentKind: moment.contentKind } : {}),
        ...(moment.byteLength !== undefined ? { byteLength: moment.byteLength } : {}),
        metadata: moment.metadata,
        ...(moment.authors ? { authors: moment.authors } : {}),
        momentOrder: moment.momentOrder,
      });
    }
    if (page.nextCursor === null) return { changes, more: false };
    const late = now() - startedAt >= MAX_SCAN_MS;
    if (changes.length > 0 && (late || pages >= MAX_PAGES_AFTER_A_CHANGE))
      return { changes, more: true };
    // An empty answer has no change to continue from, so it would hide the older ones.
    if (late)
      throw new Error(
        "dohc looked through this workspace's newest changes for 15 seconds and found none it can list. Pass a file or a folder to look for its changes only.",
      );
    cursor = changesOnly(page.nextCursor);
  }
}
