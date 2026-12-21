import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OwnerLiveQuarantine, SyncStatusResult } from "../../ipc/bridgeContract";
import { namedList } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { queueHoldsNote } from "../fileViewHost";
import {
  canRetryRefused,
  canStopRefused,
  canWriteKeptEditsAgain,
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

// How long a step runs before its Notice says it is taking longer than usual.
export const LIVE_STEP_SLOW_MS = 30_000;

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
  // The steps running in this workspace, by name ("retry:" for a Notice's
  // Try again, "retry:<path>" for a page's own), and the pages they act on.
  runningSteps: ReadonlySet<string>;
  busyPages: ReadonlySet<string>;
}

// A step's words for the files it acts on: what it is doing, what it waits on
// while it runs long, and what it did, for a step that tells no result of its own.
type StepWords = {
  doing: (files: string) => string;
  waits?: string;
  did?: (files: string) => string;
};

/**
 * Runs the owner's live-editing steps for a workspace's Notices. Each document
 * or share that fails again is reported with its files, and a report for a
 * workspace no longer shown is dropped. A step that runs long says so in one
 * Notice, which its result replaces.
 */
export function useLiveEditingSteps(input: {
  workspaceId: string;
  syncStatus: SyncStatusResult | null;
  statusReads: StatusReads;
  reportError: Shell["reportShellError"];
  showSuccess: Shell["showSuccessNotice"];
  showWarning: Shell["showWarningNotice"];
  clearNotice: Shell["clearIdentity"];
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
  // The steps running, each with its workspace and the paths of its pages,
  // until the status read after it is answered.
  const [running, setRunning] = useState<
    readonly { workspaceId: string; step: string; paths: readonly string[] }[]
  >([]);
  const slowTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = slowTimers.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, []);
  // Each workspace's live-editing steps and the pages they act on, with the
  // last status read started before each ended. A click is dropped while its
  // step, or another step on one of its pages, runs, and until a status read
  // started after it is answered, so it cannot act on rows a step already
  // changed.
  const liveSteps = useRef(new Map<string, number>());
  const tryLiveAgain = useCallback(
    (step: {
      name: string;
      run: (workspaceId: string) => Promise<LiveTryAgain>;
      none: string;
      again: () => void;
      couldNot?: string;
      rows?: readonly OwnerLiveQuarantine[];
      // What the step acts on when it names no rows.
      files?: string;
      words: StepWords;
    }) => {
      const { name, none, again, couldNot = "dohc could not start live editing for" } = step;
      const rows = step.rows ?? [];
      const holds = [name, ...rows.map((row) => `page:${row.objectId}`)].map(
        (held) => `${workspaceId}\0${held}`,
      );
      const answered = latest.current.statusReads.counts.answered;
      if (
        holds.some((held) => {
          const ended = liveSteps.current.get(held);
          return ended !== undefined && answered <= ended;
        })
      )
        return;
      for (const held of holds) liveSteps.current.set(held, Infinity);
      const shown = { workspaceId, step: name, paths: [...new Set(rows.map((row) => row.path))] };
      setRunning((current) => [...current, shown]);
      const reportHere = () => (latest.current.workspaceId === workspaceId ? latest.current : null);
      const files = (paths: readonly string[]) =>
        paths.length > 0 ? namedList(paths) : (step.files ?? "");
      // One Notice, under the step's name, says it runs long; its result takes that Notice's place.
      const noteId = `live-step:${name}`;
      let noted = false;
      const slow = setTimeout(() => {
        slowTimers.current.delete(slow);
        const here = reportHere();
        if (!here) return;
        noted = true;
        here.showWarning(
          `${step.words.doing(files(shown.paths))} is taking longer than usual. ${step.words.waits ?? "dohc is still waiting for the server"} and will show the result here.`,
          { identity: noteId },
        );
      }, LIVE_STEP_SLOW_MS);
      slowTimers.current.add(slow);
      // The note can still come while the status read after the step waits.
      const settled = () => {
        clearTimeout(slow);
        slowTimers.current.delete(slow);
      };
      void step
        .run(workspaceId)
        .finally(() => {
          const reads = latest.current.statusReads;
          for (const held of holds) liveSteps.current.set(held, reads.counts.started);
          return reads.readAgain();
        })
        .then(
          ({ tried, failed, told = [], done }) => {
            settled();
            const here = reportHere();
            if (!here) return;
            // Its result names only the files the answers confirm. A step that
            // confirms none of its own did what it says only if nothing failed.
            const did = step.words.did;
            const named = [...new Set(done ?? [])];
            if (
              noted &&
              did &&
              tried > 0 &&
              (rows.length || done ? named.length > 0 : failed.length === 0)
            )
              here.showSuccess(
                did(files(named)),
                undefined,
                undefined,
                undefined,
                undefined,
                noteId,
              );
            else if (noted) here.clearNotice(noteId);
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
          (error: unknown) => {
            settled();
            const here = reportHere();
            if (noted) here?.clearNotice(noteId);
            here?.reportError("dohc could not try live editing again.", error, again);
          },
        )
        .finally(() => setRunning((current) => current.filter((entry) => entry !== shown)));
    },
    [workspaceId],
  );
  const retryRefused = useCallback(
    (path?: string) => {
      const rows = refusedRef.current.filter((row) => path === undefined || row.path === path);
      tryLiveAgain({
        name: `retry:${path ?? ""}`,
        run: (id) => retryRefusedEdits(id, rows),
        none:
          path === undefined
            ? "No page in this workspace can try live editing again now."
            : "This page has no edits to retry right now.",
        again: () => retryRefused(path),
        rows: rows.filter(canRetryRefused),
        words: {
          doing: (files) => `Sending your kept edits for ${files} again`,
          did: (files) => `Started sending your kept edits for ${files} again.`,
        },
      });
    },
    [tryLiveAgain],
  );
  const retryAllRefused = useCallback(() => retryRefused(), [retryRefused]);
  const retryRefusedPage = useCallback((path: string) => retryRefused(path), [retryRefused]);
  const stopRefused = useCallback(
    () =>
      tryLiveAgain({
        name: "stop",
        run: (id) => stopRefusedPages(id, refusedRef.current),
        none: "No page in this workspace can stop live editing now.",
        again: () => stopRefused(),
        couldNot: "dohc could not stop live editing for",
        rows: refusedRef.current.filter(canStopRefused),
        words: {
          doing: (files) => `Stopping live editing for ${files}`,
          did: (files) => `Stopped live editing for ${files}.`,
        },
      }),
    [tryLiveAgain],
  );
  const writeUnwritten = useCallback(
    () =>
      tryLiveAgain({
        name: "write",
        run: (id) => writeKeptEditsAgain(id, unwrittenRef.current),
        none: "No page in this workspace has kept edits to write now.",
        again: () => writeUnwritten(),
        couldNot: "dohc could not write the kept edits for",
        rows: unwrittenRef.current.filter(canWriteKeptEditsAgain),
        words: {
          doing: (files) => `Writing your kept edits to ${files}`,
          waits: "dohc is still working on it",
          did: (files) => `Wrote your kept edits to ${files}.`,
        },
      }),
    [tryLiveAgain],
  );
  const copyUnwritten = useCallback(
    () =>
      tryLiveAgain({
        name: "copy",
        run: (id) => saveKeptEditsCopy(id, unwrittenRef.current),
        none: "No page in this workspace has kept edits to save now.",
        again: () => copyUnwritten(),
        couldNot: "dohc could not save a copy of the kept edits for",
        rows: unwrittenRef.current.filter(unwrittenKeptEdits),
        words: {
          // A saved copy tells where it is, so its result needs no other words.
          doing: (files) => `Saving a copy of your kept edits for ${files}`,
          waits: "dohc is still working on it",
        },
      }),
    [tryLiveAgain],
  );
  const resumeLive = useCallback(
    () =>
      tryLiveAgain({
        name: "resume",
        run: resumeLiveEditing,
        none: "No document in this workspace can resume live editing now.",
        again: () => resumeLive(),
        files: "your documents",
        words: {
          doing: (files) => `Resuming live editing for ${files}`,
          did: (files) => `Resumed live editing for ${files}.`,
        },
      }),
    [tryLiveAgain],
  );
  const retryShares = useCallback(
    () =>
      tryLiveAgain({
        name: "shares",
        run: retryLiveShares,
        none: "No share in this workspace is waiting to start live editing.",
        again: () => retryShares(),
        files: "the pages you shared",
        words: {
          doing: (files) => `Starting live editing for ${files}`,
          did: (files) => `Started live editing for ${files}.`,
        },
      }),
    [tryLiveAgain],
  );

  const here = useMemo(
    () => running.filter((entry) => entry.workspaceId === workspaceId),
    [running, workspaceId],
  );
  const runningSteps = useMemo(() => new Set(here.map((entry) => entry.step)), [here]);
  const busyPages = useMemo(() => new Set(here.flatMap((entry) => entry.paths)), [here]);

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
      runningSteps,
      busyPages,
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
      runningSteps,
      busyPages,
    ],
  );
}
