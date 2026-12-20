import { useCallback, useMemo, useRef } from "react";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { namedList } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { queueHoldsNote } from "../fileViewHost";
import {
  canRetryRefused,
  resumeLiveEditing,
  retryLiveShares,
  retryRefusedEdits,
  saveKeptEditsCopy,
  stopRefusedPages,
  unwrittenKeptEdits,
  writeKeptEditsAgain,
  type LiveTryAgain,
} from "./liveTryAgain";
import type { useShellError } from "./useShellError";

type Shell = ReturnType<typeof useShellError>;

/** The sync status reads a live-editing step waits on before it runs again. */
export interface StatusReads {
  // How many reads started, and the newest start that was answered.
  readonly counts: { readonly started: number; readonly answered: number };
  // Reads the status again. Resolves once that read settles or is dropped.
  readAgain: () => Promise<unknown>;
}

/** The steps the owner's live-editing Notices offer, and the pages they act on. */
export interface LiveEditingSteps {
  retryLiveDelivery: () => void;
  resumeLiveEditing: () => void;
  retryLiveShares: () => void;
  retryRefusedEdits: () => void;
  stopRefusedPages: () => void;
  writeKeptEditsAgain: () => void;
  saveKeptEditsCopy: () => void;
  // A page's own Try again, for that page's refused edits only.
  retryRefusedPage: (path: string) => void;
  // Pages whose refused edits can be tried again now.
  retryablePages: readonly string[];
}

/**
 * Runs the owner's live-editing steps for a workspace's Notices. Each document
 * or share that fails again is reported with its files, and a report for a
 * workspace no longer shown is dropped.
 */
export function useLiveEditingSteps(input: {
  workspaceId: string;
  syncStatus: SyncStatusResult | null;
  statusReads: StatusReads;
  reportError: Shell["reportShellError"];
  showSuccess: Shell["showSuccessNotice"];
  showWarning: Shell["showWarningNotice"];
  openFile: (path: string) => void;
}): LiveEditingSteps {
  const { workspaceId } = input;
  const latest = useRef(input);
  latest.current = input;

  const quarantines = input.syncStatus?.ownerLiveQuarantines;
  // The rows as the latest status names them, so a Try again from an error
  // row acts on the current ones.
  const refused = useMemo(() => (quarantines ?? []).filter(queueHoldsNote), [quarantines]);
  const refusedRef = useRef(refused);
  refusedRef.current = refused;
  const unwritten = useMemo(() => (quarantines ?? []).filter(unwrittenKeptEdits), [quarantines]);
  const unwrittenRef = useRef(unwritten);
  unwrittenRef.current = unwritten;
  const retryablePages = useMemo(
    () => refused.filter(canRetryRefused).map((row) => row.path),
    [refused],
  );

  const retryLiveDeliveryRef = useRef<() => void>(() => undefined);
  const retryLiveDelivery = useCallback(() => {
    void bridge()
      .retryOwnerLiveDelivery({ workspaceId })
      .catch((error: unknown) => {
        latest.current.reportError(
          "dohc could not retry live editing for this workspace.",
          error,
          () => retryLiveDeliveryRef.current(),
        );
      });
  }, [workspaceId]);
  retryLiveDeliveryRef.current = retryLiveDelivery;
  // Each workspace's live-editing steps, with the last status read started
  // before each ended. A click is dropped while its step runs and until a
  // status read started after it is answered, so it cannot act on rows the
  // step already changed.
  const liveSteps = useRef(new Map<string, number>());
  const tryLiveAgain = useCallback(
    (
      step: string,
      run: (workspaceId: string) => Promise<LiveTryAgain>,
      none: string,
      again: () => void,
      couldNot = "dohc could not start live editing for",
    ) => {
      const running = `${workspaceId}\0${step}`;
      const ended = liveSteps.current.get(running);
      if (ended !== undefined && latest.current.statusReads.counts.answered <= ended) return;
      liveSteps.current.set(running, Infinity);
      const reportHere = () => (latest.current.workspaceId === workspaceId ? latest.current : null);
      void run(workspaceId)
        .finally(() => {
          const reads = latest.current.statusReads;
          liveSteps.current.set(running, reads.counts.started);
          return reads.readAgain();
        })
        .then(
          ({ tried, failed, told = [] }) => {
            const here = reportHere();
            if (!here) return;
            if (tried === 0) here.showWarning(none);
            for (const said of told)
              if (said.tone === "success")
                here.showSuccess(
                  said.message,
                  undefined,
                  undefined,
                  { label: "Open", run: () => here.openFile(said.open) },
                  { to: "file", path: said.open },
                );
              else here.showWarning(said.message, { paths: said.paths });
            for (const { names, error } of failed)
              here.reportError(`${couldNot} ${namedList(names)}.`, error, again);
          },
          (error: unknown) =>
            reportHere()?.reportError("dohc could not try live editing again.", error, again),
        );
    },
    [workspaceId],
  );
  const retryRefused = useCallback(
    (path?: string) =>
      tryLiveAgain(
        `retry:${path ?? ""}`,
        (id) =>
          retryRefusedEdits(
            id,
            refusedRef.current.filter((row) => path === undefined || row.path === path),
          ),
        path === undefined
          ? "No page in this workspace can try live editing again now."
          : "This page has no edits to retry right now.",
        () => retryRefused(path),
      ),
    [tryLiveAgain],
  );
  const retryAllRefused = useCallback(() => retryRefused(), [retryRefused]);
  const retryRefusedPage = useCallback((path: string) => retryRefused(path), [retryRefused]);
  const stopRefused = useCallback(
    () =>
      tryLiveAgain(
        "stop",
        (id) => stopRefusedPages(id, refusedRef.current),
        "No page in this workspace can stop live editing now.",
        () => stopRefused(),
        "dohc could not stop live editing for",
      ),
    [tryLiveAgain],
  );
  const writeUnwritten = useCallback(
    () =>
      tryLiveAgain(
        "write",
        (id) => writeKeptEditsAgain(id, unwrittenRef.current),
        "No page in this workspace has kept edits to write now.",
        () => writeUnwritten(),
        "dohc could not write the kept edits for",
      ),
    [tryLiveAgain],
  );
  const copyUnwritten = useCallback(
    () =>
      tryLiveAgain(
        "copy",
        (id) => saveKeptEditsCopy(id, unwrittenRef.current),
        "No page in this workspace has kept edits to save now.",
        () => copyUnwritten(),
        "dohc could not save a copy of the kept edits for",
      ),
    [tryLiveAgain],
  );
  const resumeLive = useCallback(
    () =>
      tryLiveAgain(
        "resume",
        resumeLiveEditing,
        "No document in this workspace can resume live editing now.",
        () => resumeLive(),
      ),
    [tryLiveAgain],
  );
  const retryShares = useCallback(
    () =>
      tryLiveAgain(
        "shares",
        retryLiveShares,
        "No share in this workspace is waiting to start live editing.",
        () => retryShares(),
      ),
    [tryLiveAgain],
  );

  return useMemo(
    () => ({
      retryLiveDelivery,
      resumeLiveEditing: resumeLive,
      retryLiveShares: retryShares,
      retryRefusedEdits: retryAllRefused,
      stopRefusedPages: stopRefused,
      writeKeptEditsAgain: writeUnwritten,
      saveKeptEditsCopy: copyUnwritten,
      retryRefusedPage,
      retryablePages,
    }),
    [
      retryLiveDelivery,
      resumeLive,
      retryShares,
      retryAllRefused,
      stopRefused,
      writeUnwritten,
      copyUnwritten,
      retryRefusedPage,
      retryablePages,
    ],
  );
}
