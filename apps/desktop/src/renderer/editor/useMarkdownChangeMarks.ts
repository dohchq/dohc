import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { AboutNotices } from "../workbench/AccessStatus";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  computeBlockChangeMarks,
  selectLatestExternalMoment,
  type BlockChangeMark,
} from "./changeMarksModel";

export const EMPTY_BLOCK_CHANGE_MARKS: readonly BlockChangeMark[] = [];
const EMPTY_MARKS = EMPTY_BLOCK_CHANGE_MARKS;
const MAX_UPDATING_RETRIES = 5;
const UPDATING_RETRY_MS = 1_000;

// Session-scoped dismissal: remembers the newest dismissed moment id per
// (workspaceId, objectId). Replaced by synced lastSeen once that lands.
const dismissedMoments = new Map<string, string>();
// Cache of computed marks by (workspaceId, objectId, momentId) so unrelated
// workspace activity (refreshKey bumps) never re-reads or re-diffs the file.
const computedCache = new Map<string, readonly BlockChangeMark[]>();
const MAX_CACHE_ENTRIES = 64;

function cacheMarks(key: string, marks: readonly BlockChangeMark[]): void {
  if (computedCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = computedCache.keys().next().value;
    if (oldest !== undefined) computedCache.delete(oldest);
  }
  computedCache.set(key, marks);
}

export function resetMarkdownChangeMarksCacheForTests(): void {
  dismissedMoments.clear();
  computedCache.clear();
}

export function useMarkdownChangeMarks(options: {
  workspaceId: string;
  path: string;
  engineObjectId: string | null;
  enabled: boolean;
  receivedShare?: boolean;
  refreshKey?: number;
  notices?: AboutNotices | undefined;
  /** Optional seam for synced last-seen cursors. */
  seenUpToMs?: number | null;
}): {
  marks: readonly BlockChangeMark[];
  dismiss: () => void;
} {
  const {
    workspaceId,
    path,
    engineObjectId,
    enabled,
    receivedShare,
    refreshKey,
    notices,
    seenUpToMs,
  } = options;
  const session = useWorkspaceSession();
  const [dismissEpoch, setDismissEpoch] = useState(0);
  const [updatingRetries, setUpdatingRetries] = useState(0);
  // Keep active marks visible while the user types in the page until dismissed
  // or replaced by a newer external moment.
  const activeRef = useRef<{
    scope: string;
    momentId: string;
    marks: readonly BlockChangeMark[];
  } | null>(null);

  const scopeKey = `${workspaceId}\0${engineObjectId ?? ""}`;
  if (activeRef.current && activeRef.current.scope !== scopeKey) {
    activeRef.current = null;
  }

  const query = useWorkspaceQuery<
    | { status: "updating" }
    | { status: "ready"; momentId: string | null; marks: readonly BlockChangeMark[] }
  >(session, {
    key: JSON.stringify([
      "markdown-change-marks",
      workspaceId,
      engineObjectId,
      receivedShare === true,
      seenUpToMs ?? null,
    ]),
    manual: true,
    load: async (signal) => {
      if (!enabled || engineObjectId === null) {
        return { status: "ready", momentId: null, marks: EMPTY_MARKS };
      }
      const listed = await bridge().listEngineMoments({
        workspaceId,
        objectId: engineObjectId,
        limit: 5,
      });
      if (signal.aborted) return { status: "ready", momentId: null, marks: EMPTY_MARKS };
      if ("status" in listed) {
        return listed.status === "updating"
          ? { status: "updating" }
          : { status: "ready", momentId: null, marks: EMPTY_MARKS };
      }

      const candidate = selectLatestExternalMoment(listed.moments, {
        receivedShare,
        seenUpToMs,
      });
      if (!candidate) {
        // Keep currently shown marks during local editing until dismissed.
        if (activeRef.current && activeRef.current.scope === scopeKey) {
          if (dismissedMoments.get(scopeKey) === activeRef.current.momentId) {
            activeRef.current = null;
            return { status: "ready", momentId: null, marks: EMPTY_MARKS };
          }
          return {
            status: "ready",
            momentId: activeRef.current.momentId,
            marks: activeRef.current.marks,
          };
        }
        return { status: "ready", momentId: null, marks: EMPTY_MARKS };
      }

      if (dismissedMoments.get(scopeKey) === candidate.id) {
        activeRef.current = null;
        return { status: "ready", momentId: candidate.id, marks: EMPTY_MARKS };
      }

      const cacheKey = `${scopeKey}\0${candidate.id}\0${receivedShare === true ? "1" : "0"}`;
      const cached = computedCache.get(cacheKey);
      if (cached !== undefined) {
        activeRef.current =
          cached.length > 0 ? { scope: scopeKey, momentId: candidate.id, marks: cached } : null;
        return { status: "ready", momentId: candidate.id, marks: cached };
      }

      const detail = await bridge().readEngineMoment({ workspaceId, momentId: candidate.id });
      if (signal.aborted) return { status: "ready", momentId: null, marks: EMPTY_MARKS };
      if ("status" in detail || !detail.moment) {
        return { status: "ready", momentId: candidate.id, marks: EMPTY_MARKS };
      }

      const computed = computeBlockChangeMarks(
        path,
        detail.moment.beforeText,
        detail.moment.afterText,
        candidate,
        { receivedShare },
      );
      cacheMarks(cacheKey, computed);
      activeRef.current =
        computed.length > 0 ? { scope: scopeKey, momentId: candidate.id, marks: computed } : null;
      return { status: "ready", momentId: candidate.id, marks: computed };
    },
  });

  const retry = query.retry;
  useEffect(() => {
    setUpdatingRetries(0);
  }, [workspaceId, engineObjectId, enabled]);

  useEffect(() => {
    if (!enabled || engineObjectId === null) return;
    void retry();
  }, [enabled, engineObjectId, refreshKey, retry]);

  const isUpdating = enabled && engineObjectId !== null && query.value?.status === "updating";
  useEffect(() => {
    if (!isUpdating || updatingRetries >= MAX_UPDATING_RETRIES) return;
    const timer = setTimeout(() => {
      setUpdatingRetries((count) => count + 1);
      void retry();
    }, UPDATING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [isUpdating, updatingRetries, retry]);

  const noticeIdentity = `markdown-change-marks:${path}`;
  useEffect(() => {
    if (!notices) return;
    if (enabled && engineObjectId !== null && query.error) {
      notices.report({
        identity: noticeIdentity,
        message: "dohc could not check recent changes on this page.",
        cause: query.error,
        retry: () => void retry(),
      });
    } else {
      notices.clear(noticeIdentity);
    }
    return () => notices.clear(noticeIdentity);
  }, [enabled, engineObjectId, noticeIdentity, notices, query.error, retry]);

  const currentMomentId =
    query.value?.status === "ready" ? query.value.momentId : (activeRef.current?.momentId ?? null);
  const isDismissed =
    currentMomentId !== null && dismissedMoments.get(scopeKey) === currentMomentId;
  const marks =
    !enabled || isDismissed
      ? EMPTY_MARKS
      : query.value?.status === "ready"
        ? query.value.marks
        : (activeRef.current?.marks ?? EMPTY_MARKS);

  const dismiss = useCallback(() => {
    const id = currentMomentId ?? activeRef.current?.momentId ?? null;
    if (id !== null) dismissedMoments.set(scopeKey, id);
    activeRef.current = null;
    setDismissEpoch((epoch) => epoch + 1);
  }, [currentMomentId, scopeKey]);

  // Keep dismissEpoch read so React re-renders immediately on dismiss.
  void dismissEpoch;

  return { marks, dismiss };
}

/**
 * Headless reader that mounts `useMarkdownChangeMarks` only when a
 * WorkspaceSessionProvider is present and change marks are enabled.
 */
export function MarkdownChangeMarksReader(props: {
  workspaceId: string;
  path: string;
  engineObjectId: string;
  receivedShare?: boolean;
  refreshKey?: number;
  notices?: AboutNotices | undefined;
  seenUpToMs?: number | null;
  onUpdate: (next: { marks: readonly BlockChangeMark[]; dismiss: () => void }) => void;
}): null {
  const { onUpdate, ...options } = props;
  const { marks, dismiss } = useMarkdownChangeMarks({ ...options, enabled: true });
  useEffect(() => {
    onUpdate({ marks, dismiss });
  }, [marks, dismiss, onUpdate]);
  return null;
}
