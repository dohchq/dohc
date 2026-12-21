import { useCallback, useEffect, useRef, useState } from "react";
import { marker } from "../../canvasLayout";
import { readLayout } from "../canvas/canvasStore";
import { bridge } from "../bridge";
import type { RelayShareTarget } from "../RelayShareDialog";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { CloudStatusResult, ListWorkspaceFilesResult } from "../../ipc/bridgeContract";
import type { useShellDialogs } from "./useShellDialogs";
import type { useShellError } from "./useShellError";

/**
 * Share's Set up: once sync and server setup leave sharing ready, Share opens
 * again on the target it was opened for, if that target is still in the
 * workspace. Opening Share, a cancel, a stop, or a newer wait ends a wait, so
 * an older answer opens nothing. Share opens, and Cloud and Settings close,
 * through the shell's dialogs.
 */
export function useShareAfterSetup(input: {
  workspaceId: string;
  session: WorkspaceSession;
  stopped: { readonly current: boolean };
  // The shell's latest read for this workspace, including the signed-in account.
  status: CloudStatusResult | null;
  share: RelayShareTarget | undefined;
  // Cloud sign-in, or Settings on Sync and sharing, is open.
  setupOpen: boolean;
  // A shared view never resumes Share.
  shareView: boolean;
  setDialog: ReturnType<typeof useShellDialogs>["set"];
  refreshFiles: () => Promise<ListWorkspaceFilesResult>;
  reportShellError: ReturnType<typeof useShellError>["reportShellError"];
  showWarningNotice: ReturnType<typeof useShellError>["showWarningNotice"];
}) {
  const {
    workspaceId,
    session,
    stopped,
    status,
    share,
    setupOpen,
    shareView,
    setDialog,
    refreshFiles,
    reportShellError,
    showWarningNotice,
  } = input;
  const [waiting, setWaiting] = useState<{
    target: RelayShareTarget;
    session: WorkspaceSession;
    sessionKey?: string;
    token: number;
    signedIn?: boolean;
    inline?: boolean;
  } | null>(null);
  const tokenRef = useRef(0);
  const cancel = useCallback(() => {
    tokenRef.current++;
    setWaiting(null);
  }, []);
  const open = useCallback(
    (target: RelayShareTarget) => {
      cancel();
      setDialog("share", target);
    },
    [cancel, setDialog],
  );
  const startSetup = useCallback(
    (target: RelayShareTarget) => {
      setWaiting({ target, session, token: ++tokenRef.current, sessionKey: status?.sessionKey });
    },
    [session, status?.sessionKey],
  );

  // The shell can see the new session before the device panel finishes polling.
  // Check the canvas even when this home was already synced before sign-in.
  useEffect(() => {
    if (share?.kind !== "paths" || !share.canvas || !status?.settled || status.connected) return;
    setWaiting({ target: share, session, token: ++tokenRef.current, inline: true });
  }, [share, session, status?.settled, status?.connected]);
  const inline = waiting?.inline === true && waiting.target === share;

  // A successful sign-in from a file or version can still need the sync step.
  const signedIn = useCallback(() => {
    setWaiting((current) =>
      current && !current.sessionKey ? { ...current, signedIn: true } : current,
    );
  }, []);
  const changedAccount =
    !!waiting?.sessionKey && status?.settled && waiting.sessionKey !== status.sessionKey;
  const resume =
    waiting?.session === session &&
    !shareView &&
    !changedAccount &&
    status?.settled &&
    status.connected &&
    (inline ||
      waiting.signedIn ||
      (setupOpen && status.workspaceSynced && status.workspaceSyncConnected))
      ? waiting
      : null;
  const selection = useWorkspaceQuery(session, {
    key: resume
      ? `share-return:${workspaceId}:${resume.token}:${status?.sessionKey}`
      : "share-return:idle",
    manual: !resume,
    load: async (signal) => {
      if (!resume) return null;
      const { target } = resume;
      if (target.kind === "version") {
        const { versions } = await bridge().listWorkspaceVersions({ workspaceId });
        return versions.some((version) => version.id === target.versionId) ? target : null;
      }
      if (target.canvas) {
        const { id } = target.canvas;
        try {
          const { layout } = await readLayout(workspaceId, id);
          return layout.deleted ? null : { ...target, label: layout.title };
        } catch (error) {
          // A failed read alone doesn't tell us the folder was removed.
          if (signal.aborted) return null;
          const fresh = await refreshFiles();
          if (
            !fresh.cached &&
            fresh.visibility.status === "ready" &&
            !fresh.files.some((file) => file.path === marker(id))
          )
            return null;
          throw error;
        }
      }
      const fresh = await refreshFiles();
      return target.paths.every(
        (path) =>
          fresh.files.some((file) => file.path === path || file.path.startsWith(`${path}/`)) ||
          fresh.folders?.includes(path),
      )
        ? target
        : null;
    },
  });
  const reported = useRef<unknown>(null);
  useEffect(() => {
    if (!waiting || waiting.token !== tokenRef.current) return;
    if (
      stopped.current ||
      shareView ||
      waiting.session !== session ||
      (waiting.inline ? !inline : !setupOpen && !waiting.signedIn)
    ) {
      cancel();
      return;
    }
    if (changedAccount) {
      cancel();
      if (status?.connected)
        showWarningNotice("The account changed. Open Share again to continue.");
      return;
    }
    if (!resume || selection.pending) return;
    if (selection.error !== null) {
      if (reported.current === selection.error) return;
      reported.current = selection.error;
      reportShellError(
        "dohc could not check the selection to resume sharing.",
        selection.error,
        () => {
          if (waiting.token !== tokenRef.current) return;
          reported.current = null;
          void selection.retry();
        },
      );
      return;
    }
    if (selection.value === undefined) return;
    cancel();
    if (!inline) {
      setDialog("cloud", null);
      setDialog("settings", null);
    }
    setDialog("share", selection.value);
    if (!selection.value)
      showWarningNotice(
        waiting.target.kind === "version"
          ? "That version is no longer in this workspace."
          : waiting.target.paths.length === 1
            ? "The item you selected to share is no longer in this workspace."
            : "Some of the items you selected to share are no longer in this workspace.",
      );
  }, [
    waiting,
    session,
    setupOpen,
    changedAccount,
    status?.connected,
    inline,
    stopped,
    shareView,
    cancel,
    resume,
    selection,
    reportShellError,
    setDialog,
    showWarningNotice,
  ]);
  return {
    open,
    startSetup,
    cancel,
    signedIn,
    checkingCanvas: inline && status?.connected !== false,
  };
}
