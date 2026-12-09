import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  effectiveSeenAt,
  markObjectSeen,
  markWorkspaceSeen,
  mergeLastSeenCursors,
  type WorkspaceLastSeenCursor,
} from "@dohc/workspace-contracts/last-seen";
import type {
  HistoryPolicyUnreadableResult,
  MarkLastSeenScope,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { HomeChangesSinceLastSeen } from "./EmptyEditorGroup";
import type { DataCollection } from "./explorerHomeModel";
import {
  deriveHomeChanges,
  readHomeHistoryEntries,
  tabPathToLastSeenKey,
  type HomeAppLookup,
  type HomeChangedItem,
} from "./homeChangesModel";
import { HOME_TAB_PATH } from "./workbenchState";

export type HomeHistoryFailure =
  | { kind: "error"; error: unknown; retry: () => void }
  | { kind: "policy-unreadable"; result: HistoryPolicyUnreadableResult; retry: () => void };

export function useHomeChanges(options: {
  session: WorkspaceSession;
  workspaceId: string;
  cloudSession: { epoch: number; changing: boolean; readyCount: number };
  reconnects: number;
  historyEnabled: boolean;
  historyRefreshCounter: number;
  versionEpoch: number;
  receivedShare: boolean;
  homeVisible: boolean;
  focusedTabPath: string | null;
  apps: readonly HomeAppLookup[];
  collectionFolders: ReadonlySet<string>;
  folderIcons: ReadonlyMap<string, string>;
  dataCollections: readonly DataCollection[];
  files:
    | readonly { path: string; kind?: WorkspaceFileEntry["kind"]; icon?: string | undefined }[]
    | null;
  onOpenTab: (tabPath: string) => void;
  onOpenMomentDiff: (momentId: string, path: string) => void;
  onOpenHistory: () => void;
  onHistoryError?: (failure: HomeHistoryFailure) => void;
  onHistoryErrorCleared?: () => void;
}): HomeChangesSinceLastSeen | undefined {
  const {
    session,
    workspaceId,
    cloudSession,
    reconnects,
    historyEnabled,
    historyRefreshCounter,
    versionEpoch,
    receivedShare,
    homeVisible,
    focusedTabPath,
    apps,
    collectionFolders,
    folderIcons,
    dataCollections,
    files,
    onOpenTab,
    onOpenMomentDiff,
    onOpenHistory,
    onHistoryError,
    onHistoryErrorCleared,
  } = options;

  const scopeKey = `${workspaceId}\0${cloudSession.epoch}\0${cloudSession.readyCount}`;
  const wantRelayRefreshRef = useRef(true);
  const [optimistic, setOptimistic] = useState<{
    scopeKey: string;
    cursor: WorkspaceLastSeenCursor;
  } | null>(null);

  const lastSeenQuery = useWorkspaceQuery(session, {
    key: JSON.stringify(["last-seen", workspaceId, cloudSession.epoch, cloudSession.readyCount]),
    manual: cloudSession.changing,
    load: () => {
      const refresh = wantRelayRefreshRef.current;
      wantRelayRefreshRef.current = true;
      return bridge().getLastSeen({ workspaceId, refresh });
    },
  });

  const retryLastSeen = lastSeenQuery.retry;
  const changing = cloudSession.changing;

  useEffect(
    () =>
      bridge().onLastSeenChanged((event) => {
        if (event.workspaceId !== workspaceId || changing) return;
        wantRelayRefreshRef.current = false;
        void retryLastSeen();
      }),
    [changing, retryLastSeen, workspaceId],
  );

  const prevReconnects = useRef(reconnects);
  useEffect(() => {
    if (prevReconnects.current === reconnects) return;
    prevReconnects.current = reconnects;
    if (changing) return;
    wantRelayRefreshRef.current = true;
    void retryLastSeen();
  }, [changing, reconnects, retryLastSeen]);

  useEffect(() => {
    const onFocus = () => {
      if (changing) return;
      wantRelayRefreshRef.current = true;
      void retryLastSeen();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [changing, retryLastSeen]);

  const prevFocusedTab = useRef<string | null>(focusedTabPath);
  useEffect(() => {
    const previous = prevFocusedTab.current;
    prevFocusedTab.current = focusedTabPath;
    if (focusedTabPath === HOME_TAB_PATH && previous !== HOME_TAB_PATH && !changing) {
      wantRelayRefreshRef.current = true;
      void retryLastSeen();
    }
  }, [changing, focusedTabPath, retryLastSeen]);

  const cursor = useMemo(() => {
    const loaded = lastSeenQuery.value?.cursor ?? null;
    const localOverride = optimistic?.scopeKey === scopeKey ? optimistic.cursor : null;
    return mergeLastSeenCursors(loaded, localOverride);
  }, [lastSeenQuery.value, optimistic, scopeKey]);

  const workspaceSeenAtMs = cursor?.workspaceSeenAtMs ?? null;
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;

  const historyQuery = useWorkspaceQuery(session, {
    key: JSON.stringify(["home-changes-history", workspaceId, receivedShare, versionEpoch]),
    load: (signal) =>
      readHomeHistoryEntries({
        workspaceId,
        workspaceSeenAtMs: cursorRef.current?.workspaceSeenAtMs ?? Date.now(),
        receivedShare,
        listHistory: (payload) => bridge().listHistory(payload),
        signal,
      }),
    manual: true,
  });

  const retryHistory = historyQuery.retry;
  useEffect(() => {
    if (!homeVisible || !historyEnabled || workspaceSeenAtMs === null) return;
    void retryHistory();
  }, [homeVisible, historyEnabled, workspaceSeenAtMs, historyRefreshCounter, retryHistory]);

  useEffect(() => {
    if (historyQuery.pending) return;
    if (historyQuery.error !== null) {
      onHistoryError?.({
        kind: "error",
        error: historyQuery.error,
        retry: () => {
          void retryHistory();
        },
      });
      return;
    }
    if (historyQuery.value?.policyError) {
      onHistoryError?.({
        kind: "policy-unreadable",
        result: historyQuery.value.policyError,
        retry: () => {
          void retryHistory();
        },
      });
      return;
    }
    if (historyQuery.value !== undefined) {
      onHistoryErrorCleared?.();
    }
  }, [
    historyQuery.error,
    historyQuery.pending,
    historyQuery.value,
    onHistoryError,
    onHistoryErrorCleared,
    retryHistory,
  ]);

  const feed = useMemo(
    () =>
      deriveHomeChanges({
        entries: historyQuery.value?.entries ?? [],
        cursor,
        apps,
        collectionFolders,
        folderIcons,
        dataCollections,
        files,
        currentUserId: lastSeenQuery.value?.actorUserId ?? null,
        receivedShare,
        truncatedByPageLimit: historyQuery.value?.truncatedByPageLimit,
      }),
    [
      historyQuery.value,
      cursor,
      apps,
      collectionFolders,
      folderIcons,
      dataCollections,
      files,
      lastSeenQuery.value?.actorUserId,
      receivedShare,
    ],
  );

  const applyMark = useCallback(
    (scope: MarkLastSeenScope) => {
      const current = cursorRef.current;
      const next = (base: WorkspaceLastSeenCursor | null) =>
        scope.kind === "workspace"
          ? markWorkspaceSeen(base, scope.atMs)
          : markObjectSeen(base, scope.key, scope.atMs);
      setOptimistic((prev) => ({
        scopeKey,
        cursor: next(prev?.scopeKey === scopeKey ? prev.cursor : current),
      }));
      void bridge()
        .markLastSeen({ workspaceId, scope })
        .then((result) => {
          setOptimistic((prev) => ({
            scopeKey,
            cursor: mergeLastSeenCursors(
              prev?.scopeKey === scopeKey ? prev.cursor : null,
              result.cursor,
            )!,
          }));
        })
        .catch(() => undefined);
    },
    [scopeKey, workspaceId],
  );

  const markObject = useCallback(
    (key: string, atMs: number) => {
      const safeAtMs = Math.max(0, Math.trunc(atMs));
      if (cursorRef.current && effectiveSeenAt(cursorRef.current, key) >= safeAtMs) return;
      applyMark({ kind: "object", key, atMs: safeAtMs });
    },
    [applyMark],
  );

  const markAllSeen = useCallback(() => {
    applyMark({ kind: "workspace", atMs: Math.max(Date.now(), feed.newestUnseenAtMs) });
  }, [applyMark, feed.newestUnseenAtMs]);

  // Focusing a file, App, or Collection tab clears it only when it has unseen changes.
  useEffect(() => {
    if (cursor === null) return;
    const key = tabPathToLastSeenKey(focusedTabPath, { dataCollections });
    if (!key) return;
    const unseenAt = feed.unseenAtByKey.get(key);
    if (unseenAt === undefined || unseenAt <= effectiveSeenAt(cursor, key)) return;
    markObject(key, Math.max(Date.now(), unseenAt));
  }, [cursor, dataCollections, feed.unseenAtByKey, focusedTabPath, markObject]);

  const handleOpenItem = useCallback(
    (item: HomeChangedItem) => {
      markObject(item.key, Math.max(Date.now(), item.recordedAtMs));
      if (item.openTarget.kind === "tab") onOpenTab(item.openTarget.tabPath);
      else if (item.openTarget.kind === "moment") {
        onOpenMomentDiff(item.openTarget.momentId, item.openTarget.path);
      } else {
        onOpenHistory();
      }
    },
    [markObject, onOpenHistory, onOpenMomentDiff, onOpenTab],
  );

  return useMemo(() => {
    if (feed.items.length === 0) return undefined;
    return {
      items: feed.items,
      moreCount: feed.moreCount,
      hasMoreUnknown: feed.hasMoreUnknown,
      onOpenItem: handleOpenItem,
      onMarkAllSeen: markAllSeen,
      onOpenHistory,
    };
  }, [feed.hasMoreUnknown, feed.items, feed.moreCount, handleOpenItem, markAllSeen, onOpenHistory]);
}
