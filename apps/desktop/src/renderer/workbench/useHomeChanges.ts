import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  effectiveSeenAt,
  markObjectSeen,
  markWorkspaceSeen,
  mergeLastSeenCursors,
  type WorkspaceLastSeenCursor,
} from "@dohc/workspace-contracts/last-seen";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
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

export function useHomeChanges(options: {
  session: WorkspaceSession;
  workspaceId: string;
  cloudSessionEpoch: number;
  currentUserId: string | null;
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
  files: readonly { path: string; kind?: WorkspaceFileEntry["kind"]; icon?: string | undefined }[];
  onOpenTab: (tabPath: string) => void;
  onOpenMomentDiff: (momentId: string, path: string) => void;
  onOpenHistory: () => void;
}): HomeChangesSinceLastSeen | undefined {
  const {
    session,
    workspaceId,
    cloudSessionEpoch,
    currentUserId,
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
  } = options;

  const scopeKey = `${workspaceId}\0${cloudSessionEpoch}`;
  const wantRelayRefreshRef = useRef(true);
  const [optimistic, setOptimistic] = useState<{
    scopeKey: string;
    cursor: WorkspaceLastSeenCursor;
  } | null>(null);

  const lastSeenQuery = useWorkspaceQuery(session, {
    key: JSON.stringify(["last-seen", workspaceId, cloudSessionEpoch]),
    load: () => {
      const refresh = wantRelayRefreshRef.current;
      wantRelayRefreshRef.current = true;
      return bridge().getLastSeen({ workspaceId, refresh });
    },
  });

  const retryLastSeen = lastSeenQuery.retry;

  useEffect(
    () =>
      bridge().onLastSeenChanged((event) => {
        if (event.workspaceId !== workspaceId) return;
        wantRelayRefreshRef.current = false;
        void retryLastSeen();
      }),
    [retryLastSeen, workspaceId],
  );

  // Refresh from relay on reconnect, window focus, or switching back to Home.
  const prevReconnects = useRef(reconnects);
  useEffect(() => {
    if (prevReconnects.current === reconnects) return;
    prevReconnects.current = reconnects;
    wantRelayRefreshRef.current = true;
    void retryLastSeen();
  }, [reconnects, retryLastSeen]);

  useEffect(() => {
    const onFocus = () => {
      wantRelayRefreshRef.current = true;
      void retryLastSeen();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [retryLastSeen]);

  const prevFocusedTab = useRef<string | null>(focusedTabPath);
  useEffect(() => {
    const previous = prevFocusedTab.current;
    prevFocusedTab.current = focusedTabPath;
    if (focusedTabPath === HOME_TAB_PATH && previous !== HOME_TAB_PATH) {
      wantRelayRefreshRef.current = true;
      void retryLastSeen();
    }
  }, [focusedTabPath, retryLastSeen]);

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
        currentUserId,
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
      currentUserId,
      receivedShare,
    ],
  );

  const markObject = useCallback(
    (key: string, atMs: number) => {
      const current = cursorRef.current;
      const safeAtMs = Math.max(0, Math.trunc(atMs));
      if (current && effectiveSeenAt(current, key) >= safeAtMs) return;
      setOptimistic((prev) => ({
        scopeKey,
        cursor: markObjectSeen(prev?.scopeKey === scopeKey ? prev.cursor : current, key, safeAtMs),
      }));
      void bridge()
        .markLastSeen({ workspaceId, scope: { kind: "object", key, atMs: safeAtMs } })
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

  const markAllSeen = useCallback(() => {
    const atMs = Math.max(Date.now(), feed.newestUnseenAtMs);
    const current = cursorRef.current;
    setOptimistic((prev) => ({
      scopeKey,
      cursor: markWorkspaceSeen(prev?.scopeKey === scopeKey ? prev.cursor : current, atMs),
    }));
    void bridge()
      .markLastSeen({ workspaceId, scope: { kind: "workspace", atMs } })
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
  }, [feed.newestUnseenAtMs, scopeKey, workspaceId]);

  // Focusing any file, App, or Collection tab marks that object seen.
  const latestByKey = useMemo(
    () => new Map(feed.items.map((item) => [item.key, item.recordedAtMs] as const)),
    [feed.items],
  );
  const lastMarkedTabRef = useRef<string | null>(null);
  useEffect(() => {
    if (cursor === null) return;
    const key = tabPathToLastSeenKey(focusedTabPath, { dataCollections });
    const markToken = key ? `${scopeKey}\0${key}` : null;
    if (!key) {
      lastMarkedTabRef.current = null;
      return;
    }
    const latestTs = latestByKey.get(key) ?? 0;
    const hasUnseen = latestTs > effectiveSeenAt(cursor, key);
    if (!hasUnseen && lastMarkedTabRef.current === markToken) return;
    lastMarkedTabRef.current = markToken;
    markObject(key, Math.max(Date.now(), latestTs));
  }, [cursor, dataCollections, focusedTabPath, latestByKey, markObject, scopeKey]);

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
