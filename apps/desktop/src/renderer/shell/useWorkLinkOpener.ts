import { useEffect, useRef } from "react";
import type {
  WorkspaceActivatedMessage,
  WorkspaceSummary as Workspace,
} from "../../ipc/bridgeContract";
import { workLinkTarget, type NoticeTarget } from "../../notices/noticeTarget";
import { bridge } from "../bridge";
import { installWorkLinkOpener } from "../workLinkOpener";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

type PendingLookup = {
  id: number;
  url: string;
  resolve: (handled: boolean) => void;
};

/**
 * Installs the renderer's single work-link opener for the active workspace
 * using a session-owned query so late answers after a switch are dropped.
 */
export function useWorkLinkOpener(options: {
  workspaceId: string;
  workspaces: readonly Workspace[];
  enabled?: boolean;
  onOpenMessage: (message: WorkspaceActivatedMessage) => void;
  onSwitchWorkspace?: (workspace: Workspace, target?: NoticeTarget) => void;
}): void {
  const { workspaceId, workspaces, enabled = true, onOpenMessage, onSwitchWorkspace } = options;
  const session = useWorkspaceSession();
  const seqRef = useRef(0);
  const pendingRef = useRef<PendingLookup | null>(null);
  const latestRef = useRef({ workspaces, onOpenMessage, onSwitchWorkspace });
  latestRef.current = { workspaces, onOpenMessage, onSwitchWorkspace };

  const lookupQuery = useWorkspaceQuery(session, {
    key: `work-link:${workspaceId}`,
    manual: true,
    load: async (signal) => {
      const pending = pendingRef.current;
      if (!pending) return null;
      const place = await bridge()
        .resolveWorkLink({ workspaceId, url: pending.url })
        .catch(() => undefined);
      if (signal.aborted) return null;
      return { id: pending.id, place };
    },
  });
  const retryLookup = lookupQuery.retry;

  useEffect(() => {
    if (!enabled) return;
    return installWorkLinkOpener(
      (url) =>
        new Promise<boolean>((resolve) => {
          pendingRef.current?.resolve(true);
          pendingRef.current = { id: ++seqRef.current, url, resolve };
          void retryLookup();
        }),
    );
  }, [enabled, workspaceId, retryLookup]);

  useEffect(() => {
    const result = lookupQuery.value;
    const pending = pendingRef.current;
    if (!result || !pending || result.id !== pending.id) return;
    pendingRef.current = null;
    const { place } = result;
    if (!place) {
      pending.resolve(false);
      return;
    }
    const message: WorkspaceActivatedMessage = {
      channelId: place.channelId,
      threadId: place.threadId,
      messageId: place.messageId,
    };
    if (place.workspaceId === workspaceId) {
      latestRef.current.onOpenMessage(message);
      pending.resolve(true);
      return;
    }
    const next = latestRef.current.workspaces.find(
      (candidate) => candidate.workspaceId === place.workspaceId,
    );
    if (!next || !latestRef.current.onSwitchWorkspace) {
      pending.resolve(false);
      return;
    }
    latestRef.current.onSwitchWorkspace(next, workLinkTarget(message));
    pending.resolve(true);
  }, [lookupQuery.value, workspaceId]);

  useEffect(() => {
    return () => {
      pendingRef.current?.resolve(true);
      pendingRef.current = null;
    };
  }, [workspaceId]);
}
