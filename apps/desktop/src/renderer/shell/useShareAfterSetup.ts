import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import type { RelayShareTarget } from "../RelayShareDialog";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { useShellDialogs } from "./useShellDialogs";
import type { useShellError } from "./useShellError";
import type { useWorkspaceListing } from "./useWorkspaceListing";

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
  // Signed in, and this workspace syncs with that account. Never in a shared view.
  ready: boolean;
  // Cloud sign-in, or Settings on Sync and sharing, is open.
  setupOpen: boolean;
  // A shared view never resumes Share.
  shareView: boolean;
  setDialog: ReturnType<typeof useShellDialogs>["set"];
  refreshFiles: ReturnType<typeof useWorkspaceListing>["refreshFiles"];
  reportShellError: ReturnType<typeof useShellError>["reportShellError"];
  showWarningNotice: ReturnType<typeof useShellError>["showWarningNotice"];
}) {
  const {
    workspaceId,
    stopped,
    ready,
    setupOpen,
    shareView,
    setDialog,
    refreshFiles,
    reportShellError,
    showWarningNotice,
  } = input;
  const [waiting, setWaiting] = useState<RelayShareTarget | null>(null);
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  const tokenRef = useRef(0);
  const [versionCheck, setVersionCheck] = useState<{
    token: number;
    target: Extract<RelayShareTarget, { kind: "version" }>;
  } | null>(null);
  const cancel = useCallback(() => {
    tokenRef.current += 1;
    waitingRef.current = null;
    setWaiting(null);
    setVersionCheck(null);
  }, []);
  const open = useCallback(
    (target: RelayShareTarget) => {
      cancel();
      setDialog("share", target);
    },
    [cancel, setDialog],
  );
  const startSetup = useCallback((target: RelayShareTarget) => {
    tokenRef.current += 1;
    setWaiting(target);
  }, []);

  const versionQuery = useWorkspaceQuery(input.session, {
    key: versionCheck
      ? `${workspaceId}:${versionCheck.token}:${versionCheck.target.versionId}`
      : `${workspaceId}:idle`,
    manual: versionCheck === null,
    load: () => bridge().listWorkspaceVersions({ workspaceId }),
  });
  const handledVersionCheckRef = useRef<string | null>(null);
  useEffect(() => {
    if (!versionCheck || versionQuery.pending) return;
    const { token, target } = versionCheck;
    if (tokenRef.current !== token || stopped.current) {
      setVersionCheck(null);
      return;
    }
    if (versionQuery.error !== null) {
      const errorKey = `${token}:${String(versionQuery.error)}`;
      if (handledVersionCheckRef.current === errorKey) return;
      handledVersionCheckRef.current = errorKey;
      reportShellError(
        "dohc could not check the version to resume sharing.",
        versionQuery.error,
        () => {
          if (tokenRef.current !== token) return;
          handledVersionCheckRef.current = null;
          void versionQuery.retry();
        },
      );
      return;
    }
    if (!versionQuery.value) return;
    setVersionCheck(null);
    if (!versionQuery.value.versions.some((version) => version.id === target.versionId)) {
      showWarningNotice("That version is no longer in this workspace.");
      return;
    }
    setDialog("share", target);
  }, [reportShellError, setDialog, showWarningNotice, stopped, versionCheck, versionQuery]);

  const resume = useCallback(
    async (target: RelayShareTarget, token: number) => {
      const stillCurrent = () => tokenRef.current === token && !stopped.current;
      if (!stillCurrent()) return;
      if (target.kind !== "paths") {
        handledVersionCheckRef.current = null;
        setVersionCheck({ token, target });
        return;
      }
      let fresh: Awaited<ReturnType<typeof refreshFiles>>;
      try {
        fresh = await refreshFiles();
      } catch (error) {
        if (!stillCurrent()) return;
        reportShellError(
          "dohc could not check the selection to resume sharing.",
          error,
          () => void resume(target, token),
        );
        return;
      }
      if (!stillCurrent()) return;
      const folders = fresh.folders ?? [];
      const allPresent = target.paths.every(
        (path) =>
          fresh.files.some((file) => file.path === path || file.path.startsWith(`${path}/`)) ||
          folders.includes(path),
      );
      if (!allPresent) {
        showWarningNotice(
          target.paths.length === 1
            ? "The item you selected to share is no longer in this workspace."
            : "Some of the items you selected to share are no longer in this workspace.",
        );
        return;
      }
      setDialog("share", target);
    },
    [refreshFiles, reportShellError, setDialog, showWarningNotice, stopped],
  );

  // Setup closed: once `status` reads again, Share opens on the target.
  const settle = useCallback(
    (status: Promise<unknown>) => {
      const target = waitingRef.current;
      if (!target) return;
      const token = ++tokenRef.current;
      waitingRef.current = null;
      setWaiting(null);
      if (stopped.current || shareView) return;
      void status.then(() => {
        if (tokenRef.current !== token || stopped.current) return;
        void resume(target, token);
      });
    },
    [resume, shareView, stopped],
  );

  // Setup is still open when sharing becomes ready: it closes, and Share opens.
  useEffect(() => {
    if (!waiting || !setupOpen || !ready || stopped.current) return;
    const token = ++tokenRef.current;
    waitingRef.current = null;
    setWaiting(null);
    setDialog("cloud", null);
    setDialog("settings", null);
    void resume(waiting, token);
  }, [ready, resume, setDialog, setupOpen, stopped, waiting]);

  return { open, startSetup, cancel, settle };
}
