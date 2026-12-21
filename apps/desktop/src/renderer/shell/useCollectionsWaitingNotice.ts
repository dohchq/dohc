import { useCallback, useEffect, useRef } from "react";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import type { ShellError, useShellError } from "./useShellError";

type Waiting = NonNullable<SyncStatusResult["collectionsWaitingForSync"]>;

// `failed` when the reopen after a pause failed, rather than a wait.
type CollectionsWaitingNotice = { title: string; message: string; toast: boolean; failed: boolean };

export const COLLECTIONS_WAITING_TITLE = "Collection updates are waiting";
export const SYNC_PAUSED = "Paused sync for this workspace.";
const RETRY = "collections-waiting-retry";
const PAUSE = "collections-waiting-pause";

export function collectionsWaitingMessage(waiting: Waiting): string {
  return waiting === "sync"
    ? "Collection updates will continue once sync finishes. To work offline now, pause sync."
    : "dohc paused sync but could not reopen this workspace. Updates will continue once it reopens.";
}

// What one wait has shown, per workspace. Module state, because the shell
// remounts on every workspace switch and a dismissed row must not come back
// when the person returns.
const shownWaits = new Map<string, { waiting: Waiting; dismissed: boolean }>();

export function forgetCollectionsWaitingNoticesForTests(): void {
  shownWaits.clear();
}

// Collection updates wait for a pull that has not finished. A wait toasts
// once, and a later report replaces its row. Each change of state toasts
// again, such as the reopen after a pause failing. The wait ending, when sync
// finishes or a pause abandons the pull, clears the row. Dismissing it hides
// the row until the next change and leaves the engine waiting. Try again
// asks main for the sync retry; after a pause main repeats the reopen.
export function useCollectionsWaitingNotice(input: {
  workspaceId: string;
  openRequest: number;
  // `undefined` while the status is still loading: unknown, not ended.
  waiting: Waiting | null | undefined;
  paused: boolean;
  retryCloudSync: (workspaceId: string, reason: "person") => Promise<SyncStatusResult>;
  openSyncSettings: () => void;
  report: (
    notice: CollectionsWaitingNotice,
    retry: () => void | false,
    action: NonNullable<ShellError["action"]>,
  ) => void;
  reportFailure: ReturnType<typeof useShellError>["reportShellError"];
  reportPaused: ReturnType<typeof useShellError>["showSuccessNotice"];
  onPaused: () => void;
  clear: (paused: boolean) => void;
}): { noteDismissed: () => void } {
  const {
    workspaceId,
    waiting,
    paused,
    retryCloudSync,
    openSyncSettings,
    report,
    reportFailure,
    reportPaused,
    onPaused,
    clear,
  } = input;
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;
  // A retry can answer after this shell unmounted on a workspace switch.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // The workspace and state this mount shows, so a repeated status does not
  // file it twice.
  const filedRef = useRef<string | null>(null);
  const retryRef = useRef<() => void | false>(() => undefined);
  const pauseRef = useRef<() => void>(() => undefined);
  const pausingRef = useRef(false);

  const file = useCallback(
    (forWorkspace: string, state: Waiting, toast: boolean, pausing = false) => {
      filedRef.current = `${forWorkspace}\0${state}`;
      report(
        {
          title: COLLECTIONS_WAITING_TITLE,
          message: collectionsWaitingMessage(state),
          toast,
          failed: state === "reopen",
        },
        () => retryRef.current(),
        state === "sync"
          ? pausing
            ? { label: "Pausing…", run: () => undefined, busy: 0, stays: true }
            : { label: "Pause sync", run: () => pauseRef.current(), stays: true }
          : { label: "Sync settings", run: openSyncSettings },
      );
    },
    [openSyncSettings, report],
  );

  const settle = useCallback(
    (askedFor: string, next: Waiting | undefined, paused: boolean) => {
      if (!next) {
        shownWaits.delete(askedFor);
        filedRef.current = null;
        clear(paused);
        return;
      }
      // The person asked and the updates still wait: say so again.
      shownWaits.set(askedFor, { waiting: next, dismissed: false });
      file(askedFor, next, true);
    },
    [clear, file],
  );

  const pause = useCallback(() => {
    if (pausingRef.current) return;
    pausingRef.current = true;
    const askedFor = workspaceRef.current;
    const unbusy = () => filedRef.current === `${askedFor}\0sync` && file(askedFor, "sync", false);
    if (filedRef.current === `${askedFor}\0sync`) file(askedFor, "sync", false, true);
    void bridge()
      .cloudStopSync()
      .then(
        (result) => {
          pausingRef.current = false;
          if (!mountedRef.current || workspaceRef.current !== askedFor) return;
          if (result.workspaceId !== askedFor) return void unbusy();
          onPaused();
          const next = result.status.collectionsWaitingForSync;
          if (next !== "reopen" || filedRef.current !== `${askedFor}\0reopen`)
            settle(askedFor, next, true);
          if (next) return;
          const settings = { label: "Sync settings", run: openSyncSettings };
          reportPaused(SYNC_PAUSED, undefined, undefined, settings, { to: "sync-settings" });
        },
        (error: unknown) => {
          pausingRef.current = false;
          if (!mountedRef.current || workspaceRef.current !== askedFor) return;
          unbusy();
          reportFailure(
            "dohc could not pause sync for this workspace.",
            error,
            () => pauseRef.current(),
            undefined,
            PAUSE,
          );
        },
      );
  }, [file, onPaused, openSyncSettings, reportFailure, reportPaused, settle]);
  pauseRef.current = pause;

  const retry = useCallback(() => {
    if (pausingRef.current) return false;
    const askedFor = workspaceRef.current;
    const reopen = waitingRef.current === "reopen";
    void retryCloudSync(askedFor, "person").then(
      (status) => {
        if (!mountedRef.current || workspaceRef.current !== askedFor) return;
        settle(askedFor, status.collectionsWaitingForSync, Boolean(status.syncPause));
      },
      (error: unknown) => {
        if (!mountedRef.current || workspaceRef.current !== askedFor) return;
        reportFailure(
          reopen
            ? "dohc could not reopen this workspace."
            : "dohc could not retry sync for this workspace.",
          error,
          () => retryRef.current(),
          undefined,
          RETRY,
        );
      },
    );
  }, [reportFailure, retryCloudSync, settle]);
  retryRef.current = retry;

  useEffect(() => {
    // A status still loading says nothing. Only a status with no wait ends
    // one, so a remount does not forget what was shown or dismissed.
    if (waiting === undefined) return;
    if (waiting === null) {
      shownWaits.delete(workspaceId);
      filedRef.current = null;
      clear(paused);
      return;
    }
    if (filedRef.current === `${workspaceId}\0${waiting}`) return;
    const shown = shownWaits.get(workspaceId);
    if (shown?.waiting === waiting && shown.dismissed) return;
    const toast = shown?.waiting !== waiting;
    shownWaits.set(workspaceId, { waiting, dismissed: false });
    file(workspaceId, waiting, toast);
  }, [clear, file, paused, waiting, workspaceId]);

  const noteDismissed = useCallback(() => {
    const shown = shownWaits.get(workspaceRef.current);
    if (shown) shown.dismissed = true;
    filedRef.current = null;
  }, []);

  const lastOpen = useRef(input.openRequest);
  useEffect(() => {
    if (lastOpen.current === input.openRequest) return;
    lastOpen.current = input.openRequest;
    if (waiting && !filedRef.current) {
      shownWaits.set(workspaceId, { waiting, dismissed: false });
      file(workspaceId, waiting, false);
    }
  }, [input.openRequest, file, waiting, workspaceId]);

  return { noteDismissed };
}
