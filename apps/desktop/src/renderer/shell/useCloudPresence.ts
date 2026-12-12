import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CloudStatusResult } from "../../ipc/bridgeContract";
import { isStoppedWorkspaceRead, isWorkspaceUpdatingError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { buildChatCollaboration } from "../collab/chatCollaboration";

export function useCloudPresence(
  workspaceId: string,
  onStatusUnavailable: (retry: () => void) => void,
  workspaceIsReady: boolean,
) {
  // Presence: the signed-in relay session, if any. Drives whether Chats
  // gets a live presence transport (connected + relayUrl) or stays dormant.
  // Scope the first render after a workspace switch, before effects run.
  const [scopedStatus, setScopedStatus] = useState<{
    workspaceId: string;
    status: CloudStatusResult;
  } | null>(null);
  const cloudStatus =
    workspaceIsReady && scopedStatus?.workspaceId === workspaceId ? scopedStatus.status : null;
  // The workspace whose last status read failed, so "not read yet" and
  // "could not be read" stay apart. A read that answers clears it.
  const [unreadableFor, setUnreadableFor] = useState<string | null>(null);
  const cloudStatusUnreadable = cloudStatus === null && unreadableFor === workspaceId;
  // Stable per-session client id so this device's own presence entry is
  // identifiable and filtered out of "others". Lazily minted once — a fresh id
  // per render would churn the presence channel.
  const [presenceClientId] = useState(() => crypto.randomUUID());

  const cloudStatusToken = useRef(0);
  const pendingRefresh = useRef<{
    promise: Promise<CloudStatusResult | null>;
    resolve: (status: CloudStatusResult | null) => void;
  } | null>(null);
  const settlePendingRefresh = useCallback((status: CloudStatusResult | null) => {
    const pending = pendingRefresh.current;
    if (!pending) return;
    pendingRefresh.current = null;
    pending.resolve(status);
  }, []);
  // A workspace still taking in files is busy, not unreadable: its refusal
  // keeps the last status, and the next workspace activity reads again. An
  // activity that arrived while the refused read was out reads again at once.
  const readAgainOnActivity = useRef(false);
  const activityCount = useRef(0);
  const refreshCloudStatus = useCallback((): Promise<CloudStatusResult | null> => {
    const token = ++cloudStatusToken.current;
    if (!workspaceIsReady) {
      settlePendingRefresh(null);
      return Promise.resolve(null);
    }
    const activityAtRead = activityCount.current;
    if (!pendingRefresh.current) {
      let resolve!: (status: CloudStatusResult | null) => void;
      const promise = new Promise<CloudStatusResult | null>((done) => {
        resolve = done;
      });
      pendingRefresh.current = { promise, resolve };
    }
    const promise = pendingRefresh.current.promise;
    void bridge()
      .cloudStatus({ workspaceId })
      .then((status) => {
        if (token !== cloudStatusToken.current) return;
        setScopedStatus({ workspaceId, status });
        setUnreadableFor(null);
        settlePendingRefresh(status);
      })
      .catch((error: unknown) => {
        if (token !== cloudStatusToken.current) return;
        if (isWorkspaceUpdatingError(error)) {
          if (activityCount.current !== activityAtRead) {
            void refreshCloudStatus();
            return;
          }
          readAgainOnActivity.current = true;
          settlePendingRefresh(null);
          return;
        }
        setScopedStatus(null);
        if (isStoppedWorkspaceRead(error)) return settlePendingRefresh(null);
        setUnreadableFor(workspaceId);
        settlePendingRefresh(null);
        onStatusUnavailable(() => {
          if (token === cloudStatusToken.current) void refreshCloudStatus();
        });
      });
    return promise;
  }, [workspaceId, onStatusUnavailable, workspaceIsReady, settlePendingRefresh]);
  useEffect(() => {
    setScopedStatus(null);
    readAgainOnActivity.current = false;
    void refreshCloudStatus();
    return () => {
      // A pending response after unmount / switch must never repaint.
      cloudStatusToken.current += 1;
      settlePendingRefresh(null);
    };
  }, [refreshCloudStatus, settlePendingRefresh]);
  // The session signal reaches the SHELL too: cloudStatus derives the
  // presence collaboration, so a sign-out must tear the old account's
  // presence down now — dropping the status rebuilds the collaboration
  // dormant and aborts its long poll — not when some later refresh notices.
  // The token bump also stops a stale connected response from repainting;
  // the refresh then reports the new session's truth.
  useEffect(() => {
    return bridge().onCloudSessionChanged(() => {
      cloudStatusToken.current += 1;
      setScopedStatus(null);
      void refreshCloudStatus();
    });
  }, [refreshCloudStatus]);
  const readCloudStatusAgainIfBusy = useCallback(() => {
    activityCount.current += 1;
    if (!readAgainOnActivity.current) return;
    readAgainOnActivity.current = false;
    void refreshCloudStatus();
  }, [refreshCloudStatus]);

  // The presence collaboration for the active workspace, rebuilt per workspace
  // (keyed by workspaceId) so a switch tears the old transport down and aborts
  // its in-flight poll — dormant (null) when signed out / no relay.
  const chatCollaboration = useMemo(
    () =>
      buildChatCollaboration({
        connected: cloudStatus?.connected ?? false,
        relayUrl: cloudStatus?.relayUrl,
        email: cloudStatus?.email,
        workspaceId,
        clientId: presenceClientId,
      }),
    [
      cloudStatus?.connected,
      cloudStatus?.relayUrl,
      cloudStatus?.email,
      workspaceId,
      presenceClientId,
    ],
  );

  const workspaceSynced = cloudStatus?.workspaceSynced === true;

  return {
    chatCollaboration,
    refreshCloudStatus,
    readCloudStatusAgainIfBusy,
    workspaceSynced,
    cloudStatus,
    cloudStatusUnreadable,
  };
}
